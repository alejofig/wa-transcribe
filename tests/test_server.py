"""Tests for server/server.py. They don't use the network, dependencies or server/.env."""

import contextlib
import http.client
import io
import json
import os
import sys
import threading
import types
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True

# Mocked modules, so importing server.py never reads the user's .env.
dotenv = types.ModuleType("dotenv")
dotenv.load_dotenv = lambda *args, **kwargs: False
google = types.ModuleType("google")
google.genai = types.ModuleType("google.genai")
sys.modules.update({"dotenv": dotenv, "google": google, "google.genai": google.genai})

KEY = "fake-key-for-tests-0123456789"
os.environ["GEMINI_API_KEY"] = KEY
for name in ("WA_PORT", "WA_GEMINI_MODEL", "WA_CUSTOM_VOCAB"):
    os.environ.pop(name, None)
os.environ["WA_GEMINI_MODE"] = "unknown"

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "server"))
import server  # noqa: E402

EXTENSION = "chrome-extension://" + "abcdefghijklmnop" * 2
SECRET_TEXT = "private text of the note"


class HttpTest(unittest.TestCase):
    def setUp(self):
        self.httpd = server.ReuseThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)

    def request(self, method, path, body=None, origin=None, host=None):
        conn = http.client.HTTPConnection(*self.httpd.server_address, timeout=5)
        self.addCleanup(conn.close)
        headers = {"Origin": origin, "Host": host}
        conn.request(method, path, body, {k: v for k, v in headers.items() if v is not None})
        resp = conn.getresponse()
        return resp, resp.read().decode("utf-8")

    def test_web_pages_are_rejected(self):
        with mock.patch.object(server, "transcribe") as transcribe:
            for origin in (
                "https://evil.test",
                "null",
                "",
                "http://127.0.0.1:8775",
                "chrome-extension://",
                EXTENSION + ".evil.test",
                EXTENSION.upper(),
            ):
                for method, path in (("POST", "/transcribe"), ("GET", "/health"), ("OPTIONS", "/transcribe")):
                    resp, _ = self.request(method, path, b"x" if method == "POST" else None, origin)
                    self.assertEqual(resp.status, 403, (origin, method))
                    self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))
            transcribe.assert_not_called()

    def test_foreign_hosts_are_rejected(self):
        # DNS rebinding: a same-origin GET sends no Origin, but it does send Host.
        with mock.patch.object(server, "transcribe") as transcribe:
            for host in ("evil.test:8775", "127.0.0.1.evil.test", "localhost:8775@evil.test", ""):
                for method, path in (("POST", "/transcribe"), ("GET", "/health"), ("OPTIONS", "/transcribe")):
                    resp, _ = self.request(method, path, b"x" if method == "POST" else None, host=host)
                    self.assertEqual(resp.status, 403, (host, method))
            transcribe.assert_not_called()

    def test_local_hosts_are_allowed(self):
        for host in ("127.0.0.1", "127.0.0.1:8775", "localhost:9000", "LOCALHOST"):
            resp, _ = self.request("GET", "/health", host=host)
            self.assertEqual(resp.status, 200, host)

    def test_extension_and_curl_are_allowed(self):
        for origin in (EXTENSION, None):
            resp, body = self.request("GET", "/health", origin=origin)
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.getheader("Access-Control-Allow-Origin"), origin)
            self.assertEqual(json.loads(body)["mode"], "verbatim")

    def test_log_has_size_and_latency_but_no_transcript(self):
        out, err = io.StringIO(), io.StringIO()
        result = {"text": SECRET_TEXT, "latency_s": 1.25}
        with mock.patch.object(server, "transcribe", return_value=result):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                resp, body = self.request("POST", "/transcribe", b"x" * 321, EXTENSION)
        self.assertEqual(resp.status, 200)
        self.assertEqual(json.loads(body)["text"], SECRET_TEXT)
        self.assertEqual(out.getvalue(), "321 bytes transcribed in 1.25s\n")
        self.assertEqual(err.getvalue(), "")

    def test_key_is_redacted_from_errors_and_log(self):
        err = io.StringIO()
        with mock.patch.object(server, "transcribe", side_effect=RuntimeError(f"failure {KEY}")):
            with contextlib.redirect_stderr(err):
                resp, body = self.request("POST", "/transcribe", b"x")
        self.assertEqual(resp.status, 500)
        self.assertIn("failure", body)
        self.assertEqual(json.loads(body)["code"], "internal")
        self.assertIn("Traceback", err.getvalue())
        self.assertNotIn(KEY, body + err.getvalue())


    def test_errors_carry_a_code_for_the_extension(self):
        def fail(*_args):
            raise server.ServiceError("gemini_http", "Gemini HTTP 429: x", gemini_status=429, detail="x")

        with mock.patch.object(server, "transcribe", side_effect=fail):
            with contextlib.redirect_stderr(io.StringIO()):
                resp, body = self.request("POST", "/transcribe", b"x")
        self.assertEqual(resp.status, 500)
        self.assertEqual(
            json.loads(body),
            {"error": "Gemini HTTP 429: x", "code": "gemini_http", "gemini_status": 429, "detail": "x"},
        )
        _, body = self.request("POST", "/transcribe", b"")
        self.assertEqual(json.loads(body)["code"], "empty_audio")
        _, body = self.request("GET", "/health", origin="https://evil.test")
        self.assertEqual(json.loads(body)["code"], "forbidden")


class UnitTest(unittest.TestCase):
    def test_network_errors_and_timeouts_have_codes(self):
        for error, code in (
            (urllib.error.URLError("refused"), "gemini_network"),
            (urllib.error.URLError(TimeoutError("timed out")), "gemini_timeout"),
            (TimeoutError("timed out"), "gemini_timeout"),
        ):
            with (
                mock.patch.object(server.urllib.request, "urlopen", side_effect=error),
                mock.patch.object(server.time, "sleep"),
                contextlib.redirect_stdout(io.StringIO()),
                self.assertRaises(server.ServiceError) as ctx,
            ):
                server.post_interaction_fast_retry({})
            self.assertEqual(ctx.exception.payload["code"], code)

    def test_key_is_redacted_before_truncating(self):
        # The key crosses the 300-character cut.
        body = io.BytesIO(("x" * 290 + KEY).encode())
        error = urllib.error.HTTPError("https://example.test", 400, "Bad", {}, body)
        with mock.patch.object(server.urllib.request, "urlopen", side_effect=error):
            with self.assertRaises(RuntimeError) as ctx:
                server.post_interaction_fast_retry({})
        self.assertIn("Gemini HTTP 400", str(ctx.exception))
        self.assertNotIn(KEY[:8], str(ctx.exception))

    def test_extension_is_safe_for_paths(self):
        detect = server.detect_audio_format
        self.assertEqual(detect(b"\0" * 16, "../../x", "")[0], "x")
        self.assertEqual(detect(b"\0" * 16, "", "audio/../../a")[0], "a")
        self.assertEqual(detect(b"\0" * 16, "/..", "")[0], "ogg")
        self.assertEqual(detect(b"\0" * 16, ".MP4", ""), ("mp4", "audio/mp4"))

    def upload(self, *states, uri="uri"):
        """Transcribe a large recording with a client that goes through `states`."""
        def info(state):
            return types.SimpleNamespace(
                name="files/abc", uri=uri, state=types.SimpleNamespace(name=state)
            )

        client = mock.Mock()
        client.files.upload.return_value = info(states[0])
        client.files.get.side_effect = [info(s) for s in states[1:]]
        google.genai.Client = mock.Mock(return_value=client)
        with (
            mock.patch.object(server, "INLINE_MAX_BYTES", 1),
            mock.patch.object(server.time, "sleep"),
            mock.patch.object(
                server, "post_interaction_fast_retry", return_value={"output_text": "hello"}
            ) as post,
        ):
            try:
                return server.call_gemini_transcribe(b"xx", "ogg", "audio/ogg")[0], post
            except RuntimeError as err:
                return err, post
            finally:
                client.files.delete.assert_called_once_with(name="files/abc")

    def test_big_uploads_wait_until_active(self):
        pending = ["PROCESSING"] * server.FILE_POLL_MAX
        self.assertEqual(self.upload("ACTIVE")[0], "hello")
        self.assertEqual(self.upload(*pending, "ACTIVE")[0], "hello")
        for states, message in (
            (["PROCESSING", "FAILED"], "could not process"),
            ([*pending, "PROCESSING"], "took too long"),
        ):
            err, post = self.upload(*states)
            self.assertIn(message, str(err))
            post.assert_not_called()

    def test_active_upload_needs_an_uri(self):
        err, post = self.upload("ACTIVE", uri=None)
        self.assertIn("did not return the address", str(err))
        post.assert_not_called()


if __name__ == "__main__":
    unittest.main()
