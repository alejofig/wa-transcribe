// Service worker: receives audio from web.whatsapp.com and transcribes it with
// Gemini Transcribe 1, using the backend chosen in the popup:
//   - "direct" (default): calls the Gemini API from the browser.
//   - "local": forwards the audio to the optional Python server (server/server.py).
//
// Supports both persistent ports (chrome.runtime.connect) with a keepalive, so
// Chrome MV3 doesn't kill the service worker after 30s on long recordings, and
// plain sendMessage.
//
// Errors are localized here, so content.js and popup.js can show them as they are.

importScripts("i18n.js", "settings.js", "gemini.js");

const { t } = WaI18n;

// Content scripts don't need to read the settings (or the API key).
// Repeated on install and on Chrome startup in case the restriction isn't persisted.
function lockStorage() {
  chrome.storage.local
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    ?.catch(() => {});
}
lockStorage();
chrome.runtime.onInstalled.addListener(lockStorage);
chrome.runtime.onStartup.addListener(lockStorage);

// When asking permission for another local port, Chrome may close the popup before
// it saves the URL. The service worker finishes that save.
chrome.permissions.onAdded.addListener(() => {
  WaSettings.commitPendingLocalUrl().catch(() => {});
});

// --- Local mode -------------------------------------------------------------

const LOCAL_HEALTH_TIMEOUT_MS = 5000;
const LOCAL_TRANSCRIBE_TIMEOUT_MS = 120000; // same as the limit in content.js

// Error codes from server.py that have their own message. Its English text is
// never shown: unknown codes get a generic localized message.
const SERVER_ERRORS = new Map([
  ["missing_key", "errServerMissingKey"],
  ["forbidden", "errServerForbidden"],
  ["empty_audio", "errEmptyAudio"],
  ["gemini_network", "errGeminiNetwork"],
  ["gemini_timeout", "errGeminiTimeout"],
  ["upload_no_uri", "errUploadNoUri"],
  ["upload_failed", "errUploadFailed"],
  ["upload_timeout", "errUploadTimeout"],
]);

function serverErrorMessage(data, status) {
  if (data.code === "gemini_http") {
    return WaGemini.httpErrorMessage(
      data.gemini_status,
      String(data.detail || ""),
      t("hintCheckServerKey")
    );
  }
  const key = SERVER_ERRORS.get(data.code);
  return key ? t(key) : t("errServerGeneric", status);
}

// fetch + reading the response, with a timeout and cancelable through `signal`.
async function requestLocal(server, path, init, { signal, timeoutMs }) {
  if (signal?.aborted) throw new Error(t("errCancelled"));
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener("abort", abort);
  try {
    const resp = await fetch(`${server}${path}`, { ...init, signal: controller.signal });
    return await parseJsonResponse(resp, server);
  } catch (err) {
    if (signal?.aborted) throw new Error(t("errCancelled"));
    if (controller.signal.aborted) {
      throw new Error(t("errServerTimeout", server));
    }
    if (String(err?.message).includes("Failed to fetch")) {
      throw new Error(t("errServerUnreachable", server));
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function parseJsonResponse(resp, server) {
  const ct = (resp.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("application/json")) {
    throw new Error(
      t("errServerInvalidResponse", server, resp.status, ct || t("noContentType"))
    );
  }
  const data = await resp.json().catch((err) => {
    if (err?.name === "AbortError") throw err;
    return null;
  });
  if (!data || typeof data !== "object") {
    throw new Error(t("errServerInvalidJson", resp.status));
  }
  if (!resp.ok) {
    throw new Error(serverErrorMessage(data, resp.status));
  }
  return data;
}

function transcribeLocal({ b64, ext, mime }, server, signal) {
  const headers = {
    "Content-Type": "application/octet-stream",
    "X-Audio-Ext": ext || "ogg",
  };
  if (mime) headers["X-Audio-Mime"] = mime;

  return requestLocal(
    server,
    "/transcribe",
    { method: "POST", headers, body: WaGemini.base64ToBytes(b64) },
    { signal, timeoutMs: LOCAL_TRANSCRIBE_TIMEOUT_MS }
  );
}

function healthLocal(server, signal) {
  return requestLocal(server, "/health", {}, { signal, timeoutMs: LOCAL_HEALTH_TIMEOUT_MS });
}

// --- Backend selection ------------------------------------------------------

async function transcribe(msg, signal) {
  const settings = await WaSettings.load();
  if (settings.backend === "local") return transcribeLocal(msg, settings.localUrl, signal);
  return WaGemini.transcribe(
    msg,
    {
      apiKey: settings.apiKey,
      mode: settings.mode,
      vocab: WaSettings.parseVocab(settings.customVocab),
    },
    { signal }
  );
}

// Checks the settings without using the network. content.js calls it before
// playing the voice note, so it isn't marked as played if the key is missing.
async function preflight() {
  const settings = await WaSettings.load();
  if (settings.backend === "direct" && !settings.apiKey) {
    throw new Error(t("errMissingKey"));
  }
  return { ready: true };
}

async function health(signal) {
  const settings = await WaSettings.load();
  if (settings.backend === "local") return healthLocal(settings.localUrl, signal);
  return {
    status: settings.apiKey ? "ok" : "missing_key",
    service: "wa-transcribe",
    model: WaGemini.MODEL,
    mode: settings.mode,
  };
}

async function handle(msg, signal) {
  switch (msg?.action) {
    case "transcribe":
      return transcribe(msg, signal);
    case "preflight":
      return preflight();
    case "health":
      return health(signal);
    default:
      throw new Error(t("errUnknownAction"));
  }
}

// Only this extension's own pages (popup) and its content script on WhatsApp Web
// may talk to the service worker.
function isTrustedSender(sender) {
  const { id } = chrome.runtime;
  if (!sender || sender.id !== id || typeof sender.url !== "string") return false;
  return (
    sender.url.startsWith(`chrome-extension://${id}/`) ||
    sender.url.startsWith("https://web.whatsapp.com/")
  );
}

// Persistent port with a keepalive (avoids Chrome MV3's 30s timeout)
chrome.runtime.onConnect.addListener((port) => {
  if (!isTrustedSender(port.sender)) {
    port.disconnect();
    return;
  }
  if (port.name !== "wa-transcribe") return;

  // If the tab closes or content.js gives up, whatever is in flight is canceled.
  const controller = new AbortController();
  const { signal } = controller;
  port.onDisconnect.addListener(() => controller.abort());

  port.onMessage.addListener((msg) => {
    if (!msg || msg.action === "ping") return;
    const id = msg.id;
    handle(msg, signal)
      .then((data) => {
        if (!signal.aborted) port.postMessage({ id, ok: true, data });
      })
      .catch((err) => {
        if (!signal.aborted) {
          port.postMessage({ id, ok: false, error: String(err.message || err) });
        }
      })
      // The port may have closed just before replying: there is no one left to tell.
      .catch(() => {});
  });
});

// Support for plain sendMessage
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!isTrustedSender(sender)) return false;
  handle(msg)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
  return true;
});
