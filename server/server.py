#!/usr/bin/env python3
"""
Local transcription server for the WhatsApp Web extension.

Receives audio through POST /transcribe and transcribes it with the
Google Gemini Transcribe 1 model (`gemini-transcribe-1`) via the Interactions API.

Uses fast retries (0.4s, 0.9s, 1.8s, 3.5s) on transient 503/429 errors instead of the
SDK's long 30s backoff, so transcriptions take about 1.5-4s.

Error responses are {"error": <English text>, "code": <stable code>}. The extension
shows its own localized message for each code (SERVER_ERRORS in background.js).

Usage:
    python server.py
    WA_PORT=8775 WA_GEMINI_MODE=verbatim python server.py
"""

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from dotenv import load_dotenv
from google import genai

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

PORT = int(os.environ.get("WA_PORT", "8775"))
MODEL = os.environ.get("WA_GEMINI_MODEL", "gemini-transcribe-1").strip() or "gemini-transcribe-1"
MODE = os.environ.get("WA_GEMINI_MODE", "verbatim").strip().lower()
if MODE not in ("verbatim", "smart"):
    MODE = "verbatim"
INLINE_MAX_BYTES = 12 * 1024 * 1024  # 12 MB inline; larger files use the Files API
INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions"
RETRY_DELAYS = (0.4, 0.9, 1.8, 3.5)
RETRIABLE_HTTP_CODES = {429, 500, 502, 503, 504}
FILE_POLL_SECONDS = 1
FILE_POLL_MAX = 30
LOCAL_HOST_RE = re.compile(r"(127\.0\.0\.1|localhost)(:[0-9]+)?", re.IGNORECASE)
EXTENSION_ORIGIN_RE = re.compile(r"chrome-extension://[a-p]{32}")

EXT_TO_MIME = {
    "ogg": "audio/ogg",
    "oga": "audio/ogg",
    "opus": "audio/ogg",
    "mp3": "audio/mp3",
    "mpeg": "audio/mp3",
    "wav": "audio/wav",
    "m4a": "audio/m4a",
    "mp4": "audio/mp4",
    "aac": "audio/aac",
    "webm": "audio/webm",
    "flac": "audio/flac",
}


class ServiceError(RuntimeError):
    """An error with a stable code that the extension can localize."""

    def __init__(self, code: str, message: str, **extra):
        super().__init__(message)
        self.payload = {"code": code, **extra}


def get_api_key() -> str:
    load_dotenv(BASE_DIR / ".env", override=True)
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise ServiceError(
            "missing_key",
            "GEMINI_API_KEY is missing in server/.env (copy server/.env.example and add your key)",
        )
    return api_key


def redact(text: object) -> str:
    """Remove the API key from any text that goes to the log or the response."""
    out = str(text)
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if api_key:
        out = out.replace(api_key, "[API key hidden]")
    return re.sub(r"AIza[0-9A-Za-z_-]{10,}", "[API key hidden]", out)


def safe_ext(ext: str) -> str:
    """The extension comes from headers and ends up in a path: letters and digits only."""
    return re.sub(r"[^a-z0-9]", "", ext.lower()) or "ogg"


def get_custom_vocab() -> list[str]:
    raw = os.environ.get("WA_CUSTOM_VOCAB", "").strip()
    if not raw:
        return []
    return [item.strip() for item in raw.split(",") if item.strip()][:1000]


def detect_audio_format(audio_bytes: bytes, ext_hint: str, mime_hint: str) -> tuple[str, str]:
    """Detect (ext, mime_type) from magic bytes, falling back to the headers."""
    head = audio_bytes[:16]
    if head.startswith(b"OggS"):
        return "ogg", "audio/ogg"
    if head.startswith(b"RIFF") and head[8:12] == b"WAVE":
        return "wav", "audio/wav"
    if head.startswith(b"ID3") or (len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0):
        return "mp3", "audio/mp3"
    if head.startswith(b"fLaC"):
        return "flac", "audio/flac"
    if head.startswith(b"\x1a\x45\xdf\xa3"):
        return "webm", "audio/webm"
    if len(head) >= 12 and head[4:8] == b"ftyp":
        return "m4a", "audio/m4a"

    clean_mime = (mime_hint or "").split(";")[0].strip().lower()
    if clean_mime.startswith("audio/"):
        ext = clean_mime.split("/", 1)[1]
        if ext == "mpeg":
            ext = "mp3"
        return safe_ext(ext), clean_mime

    clean_ext = safe_ext(ext_hint or "ogg")
    return clean_ext, EXT_TO_MIME.get(clean_ext, "audio/ogg")


def convert_to_wav_bytes(audio_bytes: bytes, ext: str) -> bytes:
    """Fallback: convert the audio to 16kHz mono WAV with ffmpeg if the format is rejected."""
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is not available to convert the audio")
    tmpdir = tempfile.mkdtemp(prefix="wa-transcribe-")
    try:
        src = os.path.join(tmpdir, f"audio.{ext or 'ogg'}")
        wav = os.path.join(tmpdir, "audio.wav")
        with open(src, "wb") as fh:
            fh.write(audio_bytes)
        subprocess.run(
            ["ffmpeg", "-y", "-i", src, "-ar", "16000", "-ac", "1", wav],
            check=True,
            capture_output=True,
        )
        return Path(wav).read_bytes()
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def extract_text_and_lang_from_json(body: dict) -> tuple[str, str]:
    texts: list[str] = []
    lang = ""

    # Response structure of /v1beta/interactions (steps or outputs)
    steps = body.get("steps") or []
    for step in steps:
        contents = step.get("content") or []
        if isinstance(contents, dict):
            contents = [contents]
        for out in contents:
            if out.get("type") == "text":
                t = out.get("text")
                if t:
                    texts.append(t)
                if not lang:
                    for ann in out.get("annotations") or []:
                        lc = ann.get("language_code")
                        if lc:
                            lang = lc
                            break

    if not texts:
        for out in body.get("outputs") or []:
            if out.get("type") == "text" and out.get("text"):
                texts.append(out["text"])

    full_text = "\n".join(texts).strip()
    if not full_text:
        full_text = (body.get("output_text") or "").strip()
    return full_text, lang


def post_interaction_fast_retry(payload: dict) -> dict:
    """Call /v1beta/interactions with fast retries on transient 503/429 errors."""
    api_key = get_api_key()
    raw = json.dumps(payload).encode("utf-8")
    last_err: Exception | None = None

    for attempt in range(len(RETRY_DELAYS) + 1):
        req = urllib.request.Request(
            INTERACTIONS_URL,
            data=raw,
            headers={
                "x-goog-api-key": api_key,
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=45) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            detail = ""
            try:
                # Redact before truncating: a cut could leave half a key.
                detail = redact(err.read().decode("utf-8", "ignore"))[:300]
            except Exception:
                pass
            detail = detail or str(err.reason)
            last_err = ServiceError(
                "gemini_http",
                f"Gemini HTTP {err.code}: {detail}",
                gemini_status=err.code,
                detail=detail,
            )
            if err.code in RETRIABLE_HTTP_CODES and attempt < len(RETRY_DELAYS):
                delay = RETRY_DELAYS[attempt]
                print(
                    f"   Gemini returned HTTP {err.code}; retrying in {delay:.1f}s "
                    f"({attempt + 1}/{len(RETRY_DELAYS)})...",
                    flush=True,
                )
                time.sleep(delay)
                continue
            raise last_err from err
        except (urllib.error.URLError, TimeoutError) as err:
            timed_out = isinstance(getattr(err, "reason", err), TimeoutError)
            last_err = ServiceError(
                "gemini_timeout" if timed_out else "gemini_network",
                redact(f"Network error while contacting Gemini: {err}"),
            )
            if attempt < len(RETRY_DELAYS):
                delay = RETRY_DELAYS[attempt]
                print(
                    f"   Network error ({redact(err)}); retrying in {delay:.1f}s...",
                    flush=True,
                )
                time.sleep(delay)
                continue
            raise last_err from err

    raise last_err or RuntimeError("The transcription could not be completed")


def wait_until_active(client, uploaded):
    """Wait for the Files API to finish processing the uploaded audio."""
    current = uploaded
    for polls in range(FILE_POLL_MAX + 1):
        state = getattr(current.state, "name", current.state)
        if state == "ACTIVE":
            if not getattr(current, "uri", None):
                raise ServiceError(
                    "upload_no_uri", "Gemini did not return the address of the uploaded audio"
                )
            return current
        if state == "FAILED":
            raise ServiceError("upload_failed", "Gemini could not process the uploaded audio")
        if polls < FILE_POLL_MAX:
            time.sleep(FILE_POLL_SECONDS)
            current = client.files.get(name=uploaded.name)
    raise ServiceError("upload_timeout", "Gemini took too long to process the uploaded audio")


def call_gemini_transcribe(audio_bytes: bytes, ext: str, mime_type: str) -> tuple[str, str]:
    transcription_config: dict = {"mode": {"type": MODE}}
    vocab = get_custom_vocab()
    if vocab:
        transcription_config["custom_vocabulary"] = vocab

    # Normal voice notes (up to 12 MB) are sent inline as base64 (no extra round trip).
    if len(audio_bytes) <= INLINE_MAX_BYTES:
        b64 = base64.b64encode(audio_bytes).decode("ascii")
        body = post_interaction_fast_retry(
            {
                "model": MODEL,
                "input": [
                    {
                        "type": "audio",
                        "data": b64,
                        "mime_type": mime_type,
                    }
                ],
                "generation_config": {"transcription_config": transcription_config},
            }
        )
        return extract_text_and_lang_from_json(body)

    # Long recordings (over 12 MB, up to 8 hours) are uploaded through the Files API.
    client = genai.Client(api_key=get_api_key(), http_options={"api_version": "v1beta"})
    tmpdir = tempfile.mkdtemp(prefix="wa-transcribe-upload-")
    uploaded = None
    try:
        src = os.path.join(tmpdir, f"audio.{ext or 'ogg'}")
        Path(src).write_bytes(audio_bytes)
        uploaded = client.files.upload(file=src, config={"mime_type": mime_type})
        active = wait_until_active(client, uploaded)
        body = post_interaction_fast_retry(
            {
                "model": MODEL,
                "input": [
                    {
                        "type": "audio",
                        "uri": active.uri,
                        "mime_type": mime_type,
                    }
                ],
                "generation_config": {"transcription_config": transcription_config},
            }
        )
        return extract_text_and_lang_from_json(body)
    finally:
        if uploaded is not None:
            try:
                client.files.delete(name=uploaded.name)
            except Exception:
                pass
        shutil.rmtree(tmpdir, ignore_errors=True)


def transcribe(audio_bytes: bytes, ext_hint: str, mime_hint: str) -> dict:
    t0 = time.perf_counter()
    ext, mime = detect_audio_format(audio_bytes, ext_hint, mime_hint)
    try:
        text, lang = call_gemini_transcribe(audio_bytes, ext, mime)
    except Exception as first_err:
        # Only convert with ffmpeg if it looks like a format error (400), not quota/network/503
        err_str = str(first_err)
        if shutil.which("ffmpeg") and mime != "audio/wav" and "HTTP 400" in err_str:
            print(f"   retrying with ffmpeg->wav after a 400 error: {redact(first_err)}", flush=True)
            wav_bytes = convert_to_wav_bytes(audio_bytes, ext)
            text, lang = call_gemini_transcribe(wav_bytes, "wav", "audio/wav")
        else:
            raise

    elapsed = round(time.perf_counter() - t0, 2)
    return {
        "text": text,
        "language": lang or "auto",
        "model": MODEL,
        "mode": MODE,
        "latency_s": elapsed,
    }


class ReuseThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


class Handler(BaseHTTPRequestHandler):
    def _origin_allowed(self) -> bool:
        """Only Chrome extensions or clients without an Origin (curl), never web pages."""
        origin = self.headers.get("Origin")
        return origin is None or EXTENSION_ORIGIN_RE.fullmatch(origin) is not None

    def _host_allowed(self) -> bool:
        """Prevent DNS rebinding: a foreign domain that resolves to 127.0.0.1."""
        return LOCAL_HOST_RE.fullmatch(self.headers.get("Host", "")) is not None

    def _reject_foreign_request(self) -> bool:
        if self._host_allowed() and self._origin_allowed():
            return False
        self._json(403, {"error": "origin not allowed", "code": "forbidden"})
        return True

    def _cors(self):
        self.send_header("Vary", "Origin")
        origin = self.headers.get("Origin")
        if origin is None or not self._origin_allowed():
            return
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Audio-Ext, X-Audio-Mime")

    def _json(self, status: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        if self._reject_foreign_request():
            return
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        if self._reject_foreign_request():
            return
        if self.path == "/health":
            self._json(
                200,
                {
                    "status": "ok",
                    "service": "wa-transcribe",
                    "model": MODEL,
                    "mode": MODE,
                    "port": PORT,
                },
            )
        else:
            self._json(404, {"error": "not found", "code": "not_found"})

    def do_POST(self):
        if self._reject_foreign_request():
            return
        if self.path != "/transcribe":
            self._json(404, {"error": "not found", "code": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0:
                self._json(400, {"error": "empty audio", "code": "empty_audio"})
                return
            ext = (self.headers.get("X-Audio-Ext", "ogg") or "ogg").lstrip(".")
            mime = self.headers.get("X-Audio-Mime", "") or ""
            audio = self.rfile.read(length)
            result = transcribe(audio, ext, mime)
            # Transcripts are private: only the size and latency are logged.
            print(f"{len(audio)} bytes transcribed in {result['latency_s']}s", flush=True)
            self._json(200, result)
        except Exception as exc:  # noqa: BLE001
            print(redact(traceback.format_exc()), file=sys.stderr, flush=True)
            extra = exc.payload if isinstance(exc, ServiceError) else {"code": "internal"}
            self._json(500, {"error": redact(exc), **extra})

    def log_message(self, *args):  # silences the per-request log
        pass


def main():
    get_api_key()
    server = ReuseThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"wa-transcribe server at http://127.0.0.1:{PORT}", flush=True)
    print(f"Model: {MODEL}  ·  mode: {MODE}", flush=True)
    print("Waiting for audio from the extension... (Ctrl+C to quit)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nBye.")


if __name__ == "__main__":
    main()
