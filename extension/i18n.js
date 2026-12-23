// Localized strings for the service worker, the popup and the content script.
// Chrome picks the locale from its own UI language and falls back to English
// (default_locale). Without chrome.i18n (Node), the English file is read directly.

(() => {
  const english =
    typeof module !== "undefined" && typeof require === "function"
      ? require("./_locales/en/messages.json")
      : {};

  // Returns the message for `key`, replacing $1..$9 with `subs`. Never throws.
  function t(key, ...subs) {
    const values = subs.map(String);
    try {
      const message = chrome.i18n.getMessage(key, values);
      if (message) return message;
    } catch (_) {
      // chrome.i18n is missing, or the extension was reloaded.
    }
    const fallback = english[key]?.message ?? key;
    return fallback.replace(/\$([1-9])/g, (_, n) => values[n - 1] ?? "");
  }

  // Chrome's UI language (for example "es-419"), or "en" if unknown.
  function uiLanguage() {
    try {
      return chrome.i18n.getUILanguage() || "en";
    } catch (_) {
      return "en";
    }
  }

  const api = { t, uiLanguage };
  globalThis.WaI18n = api;
  if (typeof module !== "undefined") module.exports = api;
})();
