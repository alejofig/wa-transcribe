// Direct client for the Gemini API (no server).
//
// This is the JS counterpart of server/server.py: same format detection, same
// request body, same retries and same result. If you change one, check the other.
// The only difference is that there is no ffmpeg fallback here.
//
// The API key is only sent to generativelanguage.googleapis.com, always in the
// x-goog-api-key header, and is removed from every error message.

(() => {
  const { t } = globalThis.WaI18n || require("./i18n.js");

  const API_ORIGIN = "https://generativelanguage.googleapis.com";
  const INTERACTIONS_URL = `${API_ORIGIN}/v1beta/interactions`;
  const UPLOAD_URL = `${API_ORIGIN}/upload/v1beta/files`;
  const MODEL = "gemini-transcribe-1";

  const INLINE_MAX_BYTES = 12 * 1024 * 1024; // larger recordings use the Files API
  const REQUEST_TIMEOUT_MS = 45000;
  const UPLOAD_TIMEOUT_MS = 90000; // uploading >12 MB can take longer than a normal request
  const RETRY_DELAYS_MS = [400, 900, 1800, 3500];
  const RETRIABLE_HTTP_CODES = new Set([429, 500, 502, 503, 504]);
  const FILE_POLL_MS = 1000;
  const FILE_POLL_MAX = 30;

  const EXT_TO_MIME = {
    ogg: "audio/ogg",
    oga: "audio/ogg",
    opus: "audio/ogg",
    mp3: "audio/mp3",
    mpeg: "audio/mp3",
    wav: "audio/wav",
    m4a: "audio/m4a",
    mp4: "audio/mp4",
    aac: "audio/aac",
    webm: "audio/webm",
    flac: "audio/flac",
  };

  // --- Utilities ------------------------------------------------------------

  const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const cancelledError = () => new Error(t("errCancelled"));

  // Waits `ms`, or fails right away if the transcription is canceled.
  function pause(ms, { sleep, signal }) {
    if (!signal) return sleep(ms);
    if (signal.aborted) return Promise.reject(cancelledError());
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(cancelledError());
      signal.addEventListener("abort", onAbort, { once: true });
      sleep(ms)
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  function redact(text, apiKey) {
    const hidden = t("redactedKey");
    let out = String(text ?? "");
    if (apiKey) out = out.split(apiKey).join(hidden);
    return out.replace(/AIza[0-9A-Za-z_-]{10,}/g, hidden);
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function base64Size(b64) {
    const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    return Math.floor((b64.length * 3) / 4) - padding;
  }

  // --- Audio format ---------------------------------------------------------

  // Detects { ext, mime } from magic bytes; falls back to the hints if unknown.
  function detectAudioFormat(head, extHint, mimeHint) {
    const ascii = (from, to) => String.fromCharCode(...head.subarray(from, to));

    if (ascii(0, 4) === "OggS") return { ext: "ogg", mime: "audio/ogg" };
    if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return { ext: "wav", mime: "audio/wav" };
    if (ascii(0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) {
      return { ext: "mp3", mime: "audio/mp3" };
    }
    if (ascii(0, 4) === "fLaC") return { ext: "flac", mime: "audio/flac" };
    if (ascii(0, 4) === "\x1a\x45\xdf\xa3") return { ext: "webm", mime: "audio/webm" };
    if (head.length >= 12 && ascii(4, 8) === "ftyp") return { ext: "m4a", mime: "audio/m4a" };

    const cleanMime = (mimeHint || "").split(";")[0].trim().toLowerCase();
    if (cleanMime.startsWith("audio/")) {
      const ext = cleanMime.slice("audio/".length);
      return { ext: ext === "mpeg" ? "mp3" : ext, mime: cleanMime };
    }

    const cleanExt = (extHint || "ogg").replace(/^\.+/, "").toLowerCase();
    return { ext: cleanExt, mime: EXT_TO_MIME[cleanExt] || "audio/ogg" };
  }

  // --- Request / response ---------------------------------------------------

  // `source` is { data: <base64> } for inline audio or { uri } for the Files API.
  function buildInteractionPayload(source, mimeType, { mode, vocab } = {}) {
    const transcriptionConfig = { mode: { type: mode === "smart" ? "smart" : "verbatim" } };
    if (vocab && vocab.length) transcriptionConfig.custom_vocabulary = vocab;
    return {
      model: MODEL,
      input: [{ type: "audio", ...source, mime_type: mimeType }],
      generation_config: { transcription_config: transcriptionConfig },
    };
  }

  function parseInteraction(body) {
    const texts = [];
    let language = "";

    for (const step of body?.steps || []) {
      const content = step?.content || [];
      for (const out of Array.isArray(content) ? content : [content]) {
        if (out?.type !== "text") continue;
        if (out.text) texts.push(out.text);
        if (!language) {
          language = (out.annotations || []).find((a) => a?.language_code)?.language_code || "";
        }
      }
    }

    if (!texts.length) {
      for (const out of body?.outputs || []) {
        if (out?.type === "text" && out.text) texts.push(out.text);
      }
    }

    const text = texts.join("\n").trim() || String(body?.output_text || "").trim();
    return { text, language };
  }

  // `keyHint` says where to fix the API key, which depends on the backend.
  function httpErrorMessage(status, detail, keyHint, raw = detail) {
    let hint = "";
    if (status === 429) {
      hint = ` ${t("hintQuota")}`;
    } else if (status === 401 || status === 403 || /API_KEY_INVALID|api key/i.test(raw)) {
      hint = ` ${keyHint}`;
    }
    return `Gemini HTTP ${status}: ${detail}${hint}`;
  }

  async function httpError(resp, apiKey) {
    const raw = await resp.text().catch(() => "");
    let detail = raw;
    try {
      detail = JSON.parse(raw).error.message || raw;
    } catch (_) {}
    // Redact before truncating: a cut could leave half a key unrecognizable.
    detail = redact(detail, apiKey).slice(0, 300) || resp.statusText;
    return new Error(httpErrorMessage(resp.status, detail, t("hintCheckKey"), raw));
  }

  // Makes a request and hands the response to `read` within the same timeout.
  // Retries network errors, timeouts and transient HTTP codes, unless canceled
  // through ctx.signal.
  async function request(url, init, ctx, options = {}) {
    const { apiKey, fetch: doFetch, signal } = ctx;
    const {
      read = (resp) => resp.json(),
      timeoutMs = REQUEST_TIMEOUT_MS,
      delays = RETRY_DELAYS_MS,
    } = options;

    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw cancelledError();
      const controller = new AbortController();
      const abort = () => controller.abort();
      const timer = setTimeout(abort, timeoutMs);
      signal?.addEventListener("abort", abort);
      let error;
      let retriable = true;
      try {
        const resp = await doFetch(url, { ...init, signal: controller.signal });
        if (resp.ok) return await read(resp);
        retriable = RETRIABLE_HTTP_CODES.has(resp.status);
        error = await httpError(resp, apiKey);
      } catch (err) {
        if (signal?.aborted) throw cancelledError();
        if (err instanceof SyntaxError) {
          throw new Error(t("errGeminiInvalidJson"));
        }
        // Drops Chrome's original message ("Failed to fetch"), which doesn't help.
        error = new Error(
          t(controller.signal.aborted ? "errGeminiTimeout" : "errGeminiNetwork")
        );
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }

      if (!retriable || attempt >= delays.length) throw error;
      await pause(delays[attempt], ctx);
    }
  }

  function createInteraction(payload, ctx) {
    return request(
      INTERACTIONS_URL,
      {
        method: "POST",
        headers: { "x-goog-api-key": ctx.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      ctx
    );
  }

  // --- Files API (recordings over 12 MB) ------------------------------------

  function isApiUrl(url) {
    try {
      return new URL(url).origin === API_ORIGIN;
    } catch (_) {
      return false;
    }
  }

  const isFileName = (name) => /^files\/[\w-]+$/.test(name || "");

  async function uploadFile(bytes, mimeType, ctx) {
    const uploadUrl = await request(
      UPLOAD_URL,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": ctx.apiKey,
          "Content-Type": "application/json",
          "X-Goog-Upload-Protocol": "resumable",
          "X-Goog-Upload-Command": "start",
          "X-Goog-Upload-Header-Content-Length": String(bytes.length),
          "X-Goog-Upload-Header-Content-Type": mimeType,
        },
        body: JSON.stringify({ file: { display_name: "wa-transcribe" } }),
      },
      ctx,
      { read: async (resp) => resp.headers.get("x-goog-upload-url") || "" }
    );
    if (!isApiUrl(uploadUrl)) {
      throw new Error(t("errUploadUrl"));
    }

    // No retries: repeating a "finalize" would require querying the offset first.
    const { file } = await request(
      uploadUrl,
      {
        method: "POST",
        headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
        body: bytes,
      },
      ctx,
      { timeoutMs: UPLOAD_TIMEOUT_MS, delays: [] }
    );
    if (!isFileName(file?.name)) throw new Error(t("errUploadUnconfirmed"));
    return file;
  }

  async function waitUntilActive(file, ctx) {
    let current = file;
    for (let polls = 0; ; polls++) {
      if (current.state === "ACTIVE") {
        if (!current.uri) throw new Error(t("errUploadNoUri"));
        return current;
      }
      if (current.state === "FAILED") throw new Error(t("errUploadFailed"));
      if (polls >= FILE_POLL_MAX) {
        throw new Error(t("errUploadTimeout"));
      }
      await pause(FILE_POLL_MS, ctx);
      current = await request(
        `${API_ORIGIN}/v1beta/${file.name}`,
        { headers: { "x-goog-api-key": ctx.apiKey } },
        ctx
      );
    }
  }

  async function deleteFile(file, ctx) {
    try {
      await request(
        `${API_ORIGIN}/v1beta/${file.name}`,
        { method: "DELETE", headers: { "x-goog-api-key": ctx.apiKey } },
        ctx,
        { read: async () => null, delays: RETRY_DELAYS_MS.slice(0, 1) }
      );
    } catch (_) {
      // Best effort: Google deletes the files on its own after 48 hours.
    }
  }

  // --- Public API -----------------------------------------------------------

  // Returns { text, language, model, mode, latency_s }, same as server.py.
  // `deps.signal` (AbortSignal) cancels in-flight requests and retries.
  async function transcribe({ b64, ext, mime }, { apiKey, mode, vocab }, deps = {}) {
    if (!apiKey) throw new Error(t("errMissingKey"));
    if (!b64) throw new Error(t("errEmptyAudio"));

    const ctx = {
      apiKey,
      fetch: deps.fetch || ((...args) => fetch(...args)),
      sleep: deps.sleep || defaultSleep,
      signal: deps.signal,
    };
    const started = Date.now();
    const format = detectAudioFormat(base64ToBytes(b64.slice(0, 24)), ext, mime);
    const config = { mode, vocab };

    let body;
    if (base64Size(b64) <= INLINE_MAX_BYTES) {
      body = await createInteraction(
        buildInteractionPayload({ data: b64 }, format.mime, config),
        ctx
      );
    } else {
      const file = await uploadFile(base64ToBytes(b64), format.mime, ctx);
      try {
        const active = await waitUntilActive(file, ctx);
        body = await createInteraction(
          buildInteractionPayload({ uri: active.uri }, format.mime, config),
          ctx
        );
      } finally {
        // Without the signal: the file is deleted even if canceled.
        await deleteFile(file, { ...ctx, signal: undefined });
      }
    }

    const { text, language } = parseInteraction(body);
    return {
      text,
      language: language || "auto",
      model: MODEL,
      mode: mode === "smart" ? "smart" : "verbatim",
      latency_s: Math.round((Date.now() - started) / 10) / 100,
    };
  }

  // Lists a single model: validates the key without sending audio or generating.
  async function testApiKey(apiKey, deps = {}) {
    const ctx = {
      apiKey,
      fetch: deps.fetch || ((...args) => fetch(...args)),
      sleep: deps.sleep || defaultSleep,
    };
    await request(
      `${API_ORIGIN}/v1beta/models?pageSize=1`,
      { headers: { "x-goog-api-key": apiKey } },
      ctx,
      { timeoutMs: 15000, delays: RETRY_DELAYS_MS.slice(0, 1) }
    );
  }

  const api = {
    MODEL,
    INLINE_MAX_BYTES,
    FILE_POLL_MAX,
    RETRY_DELAYS_MS,
    httpErrorMessage,
    base64ToBytes,
    redact,
    detectAudioFormat,
    buildInteractionPayload,
    parseInteraction,
    transcribe,
    testApiKey,
  };
  globalThis.WaGemini = api;
  if (typeof module !== "undefined") module.exports = api;
})();
