// Settings shared by the service worker and the popup.
// Everything lives in chrome.storage.local: nothing is synced or leaves the browser.

(() => {
  const DEFAULT_LOCAL_URL = "http://127.0.0.1:8775";
  const MAX_VOCAB_TERMS = 1000;

  const DEFAULTS = Object.freeze({
    backend: "direct", // "direct" (Gemini API) | "local" (server.py)
    apiKey: "",
    mode: "verbatim", // "verbatim" | "smart"
    customVocab: "",
    localUrl: DEFAULT_LOCAL_URL,
  });

  function parseVocab(raw) {
    return String(raw || "")
      .split(",")
      .map((term) => term.trim())
      .filter(Boolean)
      .slice(0, MAX_VOCAB_TERMS);
  }

  // Only http to this same machine is allowed: local mode must never be able to
  // send audio to another host. Returns the origin, or null if the URL is invalid.
  function normalizeLocalUrl(raw) {
    let url;
    try {
      url = new URL(String(raw || "").trim());
    } catch (_) {
      return null;
    }
    if (url.protocol !== "http:") return null;
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/") return null;
    return url.origin;
  }

  // Port 8775 is already in host_permissions; any other port needs permission.
  function isPreauthorizedUrl(url) {
    return new URL(url).port === "8775";
  }

  // Chrome grants the permission per host, regardless of the port.
  function localPermission(url) {
    return { origins: [`http://${new URL(url).hostname}/*`] };
  }

  // Chrome may close the popup when it shows the permission prompt. So the URL is
  // kept pending (in memory only) and saved by whoever is still alive: the popup,
  // the service worker once permission is granted, or the popup when it reopens.
  function setPendingLocalUrl(url) {
    return chrome.storage.session.set({ pendingLocalUrl: url });
  }

  function clearPendingLocalUrl() {
    return chrome.storage.session.remove("pendingLocalUrl");
  }

  // Saves the pending URL only if Chrome already allows using it.
  async function commitPendingLocalUrl() {
    const { pendingLocalUrl } = await chrome.storage.session.get("pendingLocalUrl");
    const url = normalizeLocalUrl(pendingLocalUrl);
    if (!url || !(await chrome.permissions.contains(localPermission(url)))) return;
    await chrome.storage.local.set({ localUrl: url });
    await clearPendingLocalUrl();
  }

  // Unknown or corrupt values go back to the default.
  function normalize(stored) {
    const s = { ...DEFAULTS, ...(stored || {}) };
    return {
      backend: s.backend === "local" ? "local" : "direct",
      apiKey: String(s.apiKey || "").trim(),
      mode: s.mode === "smart" ? "smart" : "verbatim",
      customVocab: String(s.customVocab || ""),
      localUrl: normalizeLocalUrl(s.localUrl) || DEFAULT_LOCAL_URL,
    };
  }

  async function load() {
    return normalize(await chrome.storage.local.get(DEFAULTS));
  }

  // An API key travels in an HTTP header: printable ASCII only, without spaces.
  function isPlausibleKey(key) {
    return /^[\x21-\x7e]{20,}$/.test(key);
  }

  function maskKey(key) {
    if (!key) return "";
    return key.length < 12 ? "••••••••" : `${key.slice(0, 4)}…${key.slice(-3)}`;
  }

  const api = {
    DEFAULTS,
    DEFAULT_LOCAL_URL,
    MAX_VOCAB_TERMS,
    parseVocab,
    normalizeLocalUrl,
    isPreauthorizedUrl,
    localPermission,
    setPendingLocalUrl,
    clearPendingLocalUrl,
    commitPendingLocalUrl,
    normalize,
    load,
    isPlausibleKey,
    maskKey,
  };
  globalThis.WaSettings = api;
  if (typeof module !== "undefined") module.exports = api;
})();
