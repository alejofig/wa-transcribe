const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { LOCALES, readMessages, mockI18n } = require("./helpers.js");
const { t, uiLanguage } = require("../extension/i18n.js");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");

const en = readMessages("en");
const locales = fs.readdirSync(LOCALES);
const readme = read(ROOT, "README.md");
const html = read(EXT, "popup.html");
const manifestText = read(EXT, "manifest.json");
const scripts = fs.readdirSync(EXT).filter((f) => f.endsWith(".js"));

const placeholders = (message) => [...new Set(message.match(/\$\w+\$?/g))].sort();
const manifestKeys = [...manifestText.matchAll(/__MSG_(\w+)__/g)].map((m) => m[1]);
const htmlKeys = [...html.matchAll(/data-i18n[\w-]*="([^"]*)"/g)].map((m) => m[1]);

test("English is the default locale and Spanish is included", () => {
  assert.equal(JSON.parse(manifestText).default_locale, "en");
  assert.ok(locales.includes("en") && locales.includes("es"));
});

test("every locale has the same keys and placeholders as English", () => {
  for (const locale of locales) {
    const messages = readMessages(locale);
    assert.deepEqual(Object.keys(messages).sort(), Object.keys(en).sort(), locale);
    for (const [key, entry] of Object.entries(messages)) {
      assert.ok(typeof entry.message === "string" && entry.message.trim(), `${locale}: ${key}`);
      assert.deepEqual(placeholders(entry.message), placeholders(en[key].message), `${locale}: ${key}`);
      assert.deepEqual(entry.placeholders, en[key].placeholders, `${locale}: ${key}`);
    }
  }
});

test("name and description fit Chrome's limits", () => {
  for (const locale of locales) {
    const { extName, extDescription } = readMessages(locale);
    assert.ok(extName.message.length <= 75, locale);
    assert.ok(extDescription.message.length <= 132, locale);
  }
});

test("every key used in the manifest and the popup exists in all locales", () => {
  assert.ok(manifestKeys.length >= 3);
  assert.ok(htmlKeys.length > 0);
  for (const locale of locales) {
    const messages = readMessages(locale);
    for (const key of [...manifestKeys, ...htmlKeys]) {
      assert.ok(Object.hasOwn(messages, key), `${locale}: ${key}`);
    }
  }
});

test("every key used in the scripts exists, and no key is unused", () => {
  const code = scripts.map((f) => read(EXT, f)).join("\n");
  const direct = [...code.matchAll(/\bt\("(\w+)"/g)].map((m) => m[1]);
  const table = [...code.matchAll(/\bTEXT\.(\w+)/g)].map((m) => m[1]);
  assert.ok(direct.length > 0 && table.length > 0);
  for (const key of [...direct, ...table]) assert.ok(Object.hasOwn(en, key), `missing ${key}`);
  for (const key of Object.keys(en)) {
    const used = manifestKeys.includes(key) || htmlKeys.includes(key) || code.includes(`"${key}"`);
    assert.ok(used, `unused ${key}`);
  }
});

test("the content script preloads every string it uses", () => {
  const content = read(EXT, "content.js");
  const preloaded = content.match(/const TEXT = [\s\S]*?\);/)[0];
  for (const [, key] of content.matchAll(/\bTEXT\.(\w+)/g)) {
    assert.ok(preloaded.includes(`"${key}"`), key);
  }
});

test("the static English text in popup.html matches the locale file", () => {
  const texts = [...html.matchAll(/data-i18n="(\w+)"[^>]*>([^<]*)</g)];
  const attributes = [...html.matchAll(/placeholder="([^"]*)" data-i18n-placeholder="(\w+)"/g)];
  assert.equal(texts.length + attributes.length, htmlKeys.length);
  for (const [, key, text] of texts) assert.equal(text.trim(), en[key].message);
  for (const [, text, key] of attributes) assert.equal(text, en[key].message);
});

test("Spanish copy follows the style rules", () => {
  for (const [key, { message }] of Object.entries(readMessages("es"))) {
    assert.doesNotMatch(message, /\u2014/, key);
    assert.doesNotMatch(message, /\breal(es)?\b/i, key);
  }
});

test("the README has no Spanish UI labels", () => {
  for (const [key, { message }] of Object.entries(readMessages("es"))) {
    if (message === en[key].message) continue;
    const label = message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${label}(?![\\p{L}\\p{N}])`, "iu");
    assert.doesNotMatch(readme, pattern, key);
  }
  for (const word of ["Probar", "Guardar", "Transcribir", "Servidor", "Vocabulario", "Literal"]) {
    assert.ok(!readme.includes(word), word);
  }
});

test("the README uses the current English labels", () => {
  for (const key of [
    "saveKey", "testKey", "testServer", "connection", "backendDirect", "backendLocal",
    "apiKeyLabel", "modeLabel", "modeVerbatim", "modeSmart", "serverUrl",
  ]) {
    const label = en[key].message;
    assert.ok(readme.includes(`**${label}**`) || readme.includes(`| ${label} |`), label);
  }
});

test("without chrome.i18n it falls back to English without throwing", () => {
  assert.equal(t("saveKey"), "Save");
  assert.equal(t("vocabLimit", 1000, 1200), "Only the first 1000 of 1200 are used");
  assert.equal(t("doesNotExist"), "doesNotExist");
  assert.equal(uiLanguage(), "en");
});

test("uses Chrome's locale, and survives an invalidated extension context", () => {
  const load = (i18n) => {
    const context = vm.createContext({ chrome: { i18n } });
    vm.runInContext(read(EXT, "i18n.js"), context);
    return context.WaI18n;
  };
  const es = load(mockI18n("es"));
  assert.equal(es.t("saveKey"), "Guardar");
  assert.equal(es.t("vocabLimit", 1000, 1200), "Se usan los primeros 1000 de 1200");
  assert.equal(es.uiLanguage(), "es");

  const fail = () => {
    throw new Error("Extension context invalidated.");
  };
  const orphan = load({ getMessage: fail, getUILanguage: fail });
  assert.equal(orphan.t("saveKey"), "saveKey");
  assert.equal(orphan.uiLanguage(), "en");
});
