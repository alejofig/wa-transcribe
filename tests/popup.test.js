const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { mockI18n } = require("./helpers.js");

const EXT = path.join(__dirname, "..", "extension");
const KEY = "fake-key-for-tests-0123456789";
const flush = () => new Promise((resolve) => setImmediate(resolve));

// Loads the actual popup with a minimal DOM.
// `request` replaces the answer to the permission prompt.
async function loadPopup({
  contains = false, granted = false, request, health, session = {}, locale, translatable = {},
} = {}) {
  const elements = {};
  const saved = [];
  const requested = [];
  const fetched = [];
  const ready = [];
  const documentElement = { lang: "en" };
  const makeElement = () => {
    const handlers = {};
    return {
      value: "", textContent: "", className: "", disabled: false,
      classList: { toggle() {} },
      setAttribute() {},
      addEventListener: (type, fn) => (handlers[type] = fn),
      fire(type) {
        return handlers[type]({ target: this, preventDefault() {} });
      },
    };
  };
  const $ = (id) => (elements[id] ||= makeElement());
  const context = vm.createContext({
    URL, AbortController, setTimeout, clearTimeout,
    document: {
      documentElement,
      getElementById: $,
      querySelectorAll: (selector) => translatable[selector] || [],
      addEventListener: (type, fn) => type === "DOMContentLoaded" && ready.push(fn),
    },
    fetch: async (url) => {
      fetched.push(url);
      return new Response("{}");
    },
    chrome: {
      i18n: mockI18n(locale),
      storage: {
        local: {
          get: async (defaults) => ({ ...defaults }),
          set: async (values) => void saved.push({ ...values }),
        },
        session: {
          get: async () => ({ ...session }),
          set: async (values) => void Object.assign(session, values),
          remove: async (key) => void delete session[key],
        },
      },
      permissions: {
        contains: async () => contains,
        request: async ({ origins }) => {
          requested.push(...origins);
          return request ? request() : granted;
        },
      },
      runtime: { sendMessage: health || (async () => ({ ok: true, data: { model: "m", mode: "v" } })) },
    },
  });
  for (const f of ["i18n.js", "settings.js", "gemini.js", "popup.js"]) {
    vm.runInContext(fs.readFileSync(path.join(EXT, f), "utf8"), context, { filename: f });
  }
  for (const fn of ready) fn();
  await flush();
  const type = async (id, value) => {
    $(id).value = value;
    await $(id).fire("input");
  };
  return { $, type, saved, requested, fetched, session, documentElement };
}

test("translates the page and its status messages to Chrome's language", async () => {
  const label = { dataset: { i18n: "saveKey" }, textContent: "Save" };
  const field = { dataset: { i18nPlaceholder: "vocabPlaceholder" }, placeholder: "" };
  const p = await loadPopup({
    locale: "es",
    translatable: { "[data-i18n]": [label], "[data-i18n-placeholder]": [field] },
  });
  assert.equal(p.documentElement.lang, "es");
  assert.equal(label.textContent, "Guardar");
  assert.equal(field.placeholder, "Nombres o términos, separados por comas");
  assert.equal(p.$("key-status").textContent, "Falta la clave");
  assert.equal(p.$("api-key").placeholder, "Pega tu clave aquí");
  await p.$("key-form").fire("submit");
  assert.equal(p.$("key-message").textContent, "Pega una clave antes de guardar.");
});

test("typing only saves URLs Chrome already allows", async () => {
  const p = await loadPopup();
  await p.type("local-url", "http://127.0.0.1:9000");
  assert.deepEqual(p.saved, []);
  assert.match(p.$("local-message").textContent, /Click Test/);

  await p.type("local-url", "http://localhost:8775");
  assert.deepEqual(p.saved, [{ localUrl: "http://localhost:8775" }]);
  assert.equal(p.$("local-message").className.trim(), "message");

  const allowed = await loadPopup({ contains: true });
  await allowed.type("local-url", "http://127.0.0.1:9000");
  assert.deepEqual(allowed.saved, [{ localUrl: "http://127.0.0.1:9000" }]);
});

test("Test saves a new port only if permission is granted", async () => {
  for (const granted of [false, true]) {
    const p = await loadPopup({ granted });
    p.$("local-url").value = "http://127.0.0.1:9000";
    await p.$("local-form").fire("submit");
    assert.deepEqual(p.requested, ["http://127.0.0.1/*"]);
    assert.deepEqual(p.saved, granted ? [{ localUrl: "http://127.0.0.1:9000" }] : []);
    assert.match(p.$("local-message").textContent, granted ? /Connected \(m, v\)/ : /permission/);
    assert.deepEqual(p.session, {});
  }
});

test("the URL is kept pending before asking for permission", async () => {
  // The popup dies with the prompt open: request() never answers.
  let pendingAtRequest;
  const session = {};
  const p = await loadPopup({
    session,
    request: () => {
      pendingAtRequest = session.pendingLocalUrl;
      return new Promise(() => {});
    },
  });
  p.$("local-url").value = "http://127.0.0.1:9000";
  p.$("local-form").fire("submit");
  // Without awaiting anything: request() must happen within the click.
  assert.deepEqual(p.requested, ["http://127.0.0.1/*"]);
  assert.equal(pendingAtRequest, "http://127.0.0.1:9000");
  await flush();
  assert.deepEqual(p.saved, []);
  assert.equal(session.pendingLocalUrl, "http://127.0.0.1:9000");
});

test("reopening saves the pending URL if allowed and discards it if not", async () => {
  for (const contains of [true, false]) {
    const p = await loadPopup({ contains, session: { pendingLocalUrl: "http://127.0.0.1:9000" } });
    assert.deepEqual(p.saved, contains ? [{ localUrl: "http://127.0.0.1:9000" }] : []);
    assert.deepEqual(p.session, {});
  }
});

test("the popup loads even if session storage fails", async () => {
  const session = new Proxy({}, { ownKeys() { throw new Error("failure"); } });
  const p = await loadPopup({ session });
  assert.equal(p.$("local-url").value, "http://127.0.0.1:8775");
});

test("Test stays disabled while waiting for a response", async () => {
  let reply;
  const p = await loadPopup({ health: () => new Promise((resolve) => (reply = resolve)) });
  p.$("local-url").value = "http://127.0.0.1:8775";
  const done = p.$("local-form").fire("submit");
  await flush();
  assert.equal(p.$("test-local").disabled, true);
  reply({ ok: false, error: "offline" });
  await done;
  assert.equal(p.$("test-local").disabled, false);
  assert.equal(p.$("local-message").textContent, "offline");
});

test("Test key validates the format before using the network", async () => {
  const p = await loadPopup();
  p.$("api-key").value = "with spaces inside the key";
  await p.$("test-key").fire("click");
  assert.match(p.$("key-message").textContent, /doesn't look like an API key/);
  assert.equal(p.fetched.length, 0);

  p.$("api-key").value = KEY;
  await p.$("test-key").fire("click");
  assert.match(p.$("key-message").textContent, /The key works/);
  assert.equal(p.fetched.length, 1);
});
