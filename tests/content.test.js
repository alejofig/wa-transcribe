const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { mockI18n } = require("./helpers.js");

const EXT = path.join(__dirname, "..", "extension");

// Loads content.js without a <body>, so it only defines its functions.
function loadContent(runtime, locale) {
  const timers = new Set();
  const context = vm.createContext({
    console: { log() {} },
    window: { addEventListener() {} },
    document: { body: null },
    MutationObserver: class {},
chrome: { runtime, i18n: mockI18n(locale) },
    setTimeout: (fn, ms) => (timers.add(fn), fn),
    clearTimeout: (fn) => timers.delete(fn),
    setInterval: (fn, ms) => (timers.add(fn), fn),
    clearInterval: (fn) => timers.delete(fn),
  });
  for (const f of ["i18n.js", "content.js"]) {
    vm.runInContext(fs.readFileSync(path.join(EXT, f), "utf8"), context, { filename: f });
  }
  return { context, timers };
}

test("if postMessage throws, clears the timers and closes the port", async () => {
  let disconnected = 0;
  const { context, timers } = loadContent({
    id: "x",
    connect: () => ({
      onMessage: { addListener() {} },
      onDisconnect: { addListener() {} },
      postMessage() {
        throw new Error("Message exceeded maximum allowed size of 64MiB.");
      },
      disconnect: () => disconnected++,
    }),
  });
  await assert.rejects(context.requestBackground({ action: "transcribe" }), /64MiB/);
  assert.equal(timers.size, 0);
  assert.equal(disconnected, 1);
});

test("after an extension reload it asks to reload WhatsApp Web, not to check server.py", async () => {
  const { context } = loadContent({});
  await assert.rejects(context.requestBackground({}), /Reload WhatsApp Web/);
  for (const msg of [
    "Could not establish connection. Receiving end does not exist.",
    "Extension context invalidated.",
  ]) {
    assert.match(context.friendlyError(new Error(msg)), /Reload WhatsApp Web/);
  }
  assert.equal(context.friendlyError(new Error("other error")), "other error");
});

test("still shows localized text once the extension context is gone", async () => {
  const { context } = loadContent({}, "es");
  context.chrome.i18n = undefined;
  await assert.rejects(context.requestBackground({}), /Recarga WhatsApp Web/);
});

test("Chrome's own errors are replaced with localized ones", async () => {
  let onDisconnect;
  const { context } = loadContent(
    {
      id: "x",
      lastError: { message: "Some internal Chrome error." },
      connect: () => ({
        onMessage: { addListener() {} },
        onDisconnect: { addListener: (fn) => (onDisconnect = fn) },
        postMessage() {},
        disconnect() {},
      }),
    },
    "es"
  );
  const pending = context.requestBackground({});
  onDisconnect();
  await assert.rejects(pending, /Se desconectó la extensión/);
  assert.match(
    context.friendlyError(new Error("Message exceeded maximum allowed size of 64MiB.")),
    /demasiado grande/
  );
});

test("does not play the voice note if not configured", async () => {
  const { context } = loadContent({ id: "x" });
  const events = [];
  let ready = false;
  context.requestBackground = async (payload) => {
    events.push(payload.action);
    if (payload.action === "preflight" && !ready) return { ok: false, error: "Key missing" };
    return { ok: true, data: { text: "hello" } };
  };
  context.captureAudio = async () => {
events.push("capture");
    return { b64: "AAAA", mime: "audio/ogg" };
  };

  await assert.rejects(context.captureAndTranscribe({}), /Key missing/);
  assert.deepEqual(events, ["preflight"]);

  ready = true;
  events.length = 0;
  assert.equal((await context.captureAndTranscribe({})).text, "hello");
  assert.deepEqual(events, ["preflight", "capture", "transcribe"]);
});

const ORIGIN = "https://web.whatsapp.com";

// Runs `file` with a window that records its "message" listener.
function loadListener(file, extra = {}) {
  let listener;
  const window = {
    location: { origin: ORIGIN },
    addEventListener: (type, fn) => type === "message" && (listener = fn),
    ...extra.window,
  };
  const context = vm.createContext({
    console: { log() {} }, window, document: { body: null }, MutationObserver: class {},
    chrome: { runtime: { id: "x" }, i18n: mockI18n() }, setTimeout, clearTimeout,
    ...extra.globals,
  });
  if (file === "content.js") {
    vm.runInContext(fs.readFileSync(path.join(EXT, "i18n.js"), "utf8"), context);
  }
  vm.runInContext(fs.readFileSync(path.join(EXT, file), "utf8"), context, { filename: file });
  return { context, window, listener };
}

const untrustedEvents = (window) => [
  { source: window, origin: "https://evil.test" },
  { source: window, origin: "null" },
  { source: window },
  { source: {}, origin: ORIGIN },
  { source: null, origin: ORIGIN },
];

test("content.js only accepts captures from its own window and origin", () => {
  const { context, window, listener } = loadListener("content.js");
  const captured = () => vm.runInContext("lastCapture", context);
  const data = { __waTranscribe: true, b64: "AAAA", t: 1 };
  for (const e of untrustedEvents(window)) {
    listener({ ...e, data });
    assert.equal(captured(), null);
  }
  listener({ source: window, origin: ORIGIN, data });
  assert.equal(captured().b64, "AAAA");
});

test("inject.js only arms and disarms from its own window and origin", () => {
  // Being armed is visible from outside: play() mutes the element.
  class HTMLMediaElement {}
  HTMLMediaElement.prototype.play = () => {};
  const { window, listener } = loadListener("inject.js", {
    globals: {
      HTMLMediaElement, Blob,
      URL: { createObjectURL() {} },
      fetch: () => new Promise(() => {}),
    },
  });
  const isArmed = () => {
    const el = Object.assign(new HTMLMediaElement(), { src: "blob:x", muted: false });
    el.play();
    return el.muted;
  };
  const arm = { __waTranscribeArm: true, token: "t", timeoutMs: 60000 };
  const disarm = { __waTranscribeDisarm: true };

  for (const e of untrustedEvents(window)) listener({ ...e, data: arm });
  assert.equal(isArmed(), false);
  listener({ source: window, origin: ORIGIN, data: arm });
  assert.equal(isArmed(), true);
  for (const e of untrustedEvents(window)) listener({ ...e, data: disarm });
  assert.equal(isArmed(), true);
  listener({ source: window, origin: ORIGIN, data: disarm });
  assert.equal(isArmed(), false);
});

test("button content is built as elements and labels stay plain text", () => {
  const make = (tag, ns) => ({
    tag, ns, attrs: {}, children: [],
    setAttribute(name, value) { this.attrs[name] = value; },
    appendChild(child) { this.children.push(child); },
    replaceChildren(...nodes) { this.children = nodes; },
  });
  const { context } = loadContent({ id: "x" });
  context.document.createElement = (tag) => make(tag);
  context.document.createElementNS = (ns, tag) => make(tag, ns);
  const run = (code) => vm.runInContext(code, context);

  const btn = (context.btn = make("button"));
  run('setBtnState(btn, ICON_WAVE, "Wave"); setBtnState(btn, ICON_SPINNER, "Busy")');
  assert.equal(btn.title, "Busy");
  assert.equal(btn.attrs["aria-label"], "Busy");
  assert.equal(btn.children.length, 1, "the previous icon is replaced");
  const [svg] = btn.children;
  assert.deepEqual(svg.attrs, {
    class: "wa-transcribe-ico wa-transcribe-spin",
    viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true",
  });
  assert.deepEqual(svg.children.map((c) => c.tag), ["circle", "path"]);
  for (const el of [svg, ...svg.children]) assert.equal(el.ns, "http://www.w3.org/2000/svg");

  run('setActionContent(btn, ICON_COPY, "<b>Copy</b>")');
  assert.deepEqual(btn.children.map((c) => c.tag), ["svg", "span"]);
  assert.equal(btn.children[0].attrs.class, "wa-transcribe-ico-sm");
  assert.equal(btn.children[1].textContent, "<b>Copy</b>");

  run('setActionContent(btn, null, "Hide")');
  assert.deepEqual(btn.children.map((c) => c.tag), ["span"]);
});

test("messages to the page have an explicit targetOrigin", () => {
  for (const f of ["content.js", "inject.js"]) {
    const js = fs.readFileSync(path.join(EXT, f), "utf8");
    assert.doesNotMatch(js, /["']\*["']\s*\)/, f);
  }
});
