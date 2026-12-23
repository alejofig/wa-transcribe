const fs = require("node:fs");
const path = require("node:path");

const LOCALES = path.join(__dirname, "..", "extension", "_locales");

const readMessages = (locale) =>
  JSON.parse(fs.readFileSync(path.join(LOCALES, locale, "messages.json"), "utf8"));

// Stand-in for chrome.i18n with the shipped messages of `locale`.
function mockI18n(locale = "en") {
  const messages = readMessages(locale);
  return {
    getUILanguage: () => locale,
    getMessage: (key, subs = []) =>
      (messages[key]?.message ?? "").replace(/\$([1-9])/g, (_, n) => subs[n - 1] ?? ""),
  };
}

module.exports = { LOCALES, readMessages, mockI18n };
