const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const settings = require("../extension/settings.js");
const { mockI18n } = require("./helpers.js");

const EXT = path.join(__dirname, "..", "extension");
const KEY = "fake-key-for-tests-0123456789";
const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const PAGE = { id: EXT_ID, url: "https://web.whatsapp.com/" };
const POPUP = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup.html` };
const AUDIO = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(60)]).toString("base64");

// Loads the actual service worker with simulated chrome and fetch.
// `reply` is the response JSON, or a function that replaces fetch.
function loadWorker(stored, reply, { session = {}, allowedOrigins = [], locale } = {}) {
  const calls = [];
  const accessLevels = [];
  const listeners = {};
  const context = vm.createContext({
    URL, Response, AbortController, setTimeout, clearTimeout, atob, console,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (typeof reply === "function") return reply(url, init);
      return new Response(JSON.stringify(reply), {
        headers: { "content-type": "application/json" },
      });
    },
    chrome: {
      i18n: mockI18n(locale),
      storage: {
        local: {
          get: async (defaults) => ({ ...defaults, ...stored }),
          set: async (values) => void Object.assign(stored, values),
          setAccessLevel: async ({ accessLevel }) => void accessLevels.push(accessLevel),
        },
        session: {
          get: async () => ({ ...session }),
          remove: async (key) => void delete session[key],
        },
      },
      permissions: {
        contains: async ({ origins }) => origins.every((o) => allowedOrigins.includes(o)),
        onAdded: { addListener: (fn) => (listeners.permissionAdded = fn) },
      },
      runtime: {
        id: EXT_ID,
        onConnect: { addListener: (fn) => (listeners.connect = fn) },
        onMessage: { addListener: (fn) => (listeners.message = fn) },
        onInstalled: { addListener: (fn) => (listeners.installed = fn) },
        onStartup: { addListener: (fn) => (listeners.startup = fn) },
      },
    },
  });
  const load = (name) =>
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  context.importScripts = (...names) => names.forEach(load);
  load("background.js");

  return {
    calls,
    listeners,
    accessLevels,
    viaPort: (msg) =>
      new Promise((resolve) => {
        let onMessage;
        listeners.connect({
          name: "wa-transcribe",
          sender: PAGE,
          onDisconnect: { addListener() {} },
          onMessage: { addListener: (fn) => (onMessage = fn) },
          postMessage: resolve,
        });
        onMessage({ action: "ping" });
        onMessage(msg);
      }),
    viaMessage: (msg) => new Promise((resolve) => listeners.message(msg, POPUP, resolve)),
  };
}

const transcribeMsg = { action: "transcribe", b64: AUDIO, ext: "ogg", mime: "audio/ogg", id: "1" };

test("uses the direct API by default and never the local server", async () => {
  const w = loadWorker({ apiKey: KEY, customVocab: "Ana, ,Luz" }, { output_text: "hello" });
  const resp = await w.viaPort(transcribeMsg);
  assert.equal(resp.id, "1");
  assert.equal(resp.ok, true);
  assert.equal(resp.data.text, "hello");
  assert.equal(w.calls.length, 1);
  assert.equal(new URL(w.calls[0].url).host, "generativelanguage.googleapis.com");
  const { transcription_config } = JSON.parse(w.calls[0].init.body).generation_config;
  assert.deepEqual(transcription_config.custom_vocabulary, ["Ana", "Luz"]);
});

test("new or upgraded install without a key: clear error and no request", async () => {
  const w = loadWorker({}, {});
  for (const resp of [await w.viaPort(transcribeMsg), await w.viaMessage(transcribeMsg)]) {
    assert.equal(resp.ok, false);
    assert.match(resp.error, /Your Gemini API key is missing/);
  }
  assert.equal(w.calls.length, 0);
});

test("local mode: same request as always and without the API key", async () => {
  const w = loadWorker({ backend: "local", apiKey: KEY }, { text: "hello", latency_s: 1 });
  const resp = await w.viaPort(transcribeMsg);
  assert.equal(resp.data.text, "hello");
  const [{ url, init }] = w.calls;
  assert.equal(url, "http://127.0.0.1:8775/transcribe");
  assert.deepEqual({ ...init.headers }, {
    "Content-Type": "application/octet-stream",
    "X-Audio-Ext": "ogg",
    "X-Audio-Mime": "audio/ogg",
  });
  assert.equal(Buffer.from(init.body).toString("base64"), AUDIO);
});

test("health works in both modes", async () => {
  const local = loadWorker({ backend: "local" }, { status: "ok" });
  assert.equal((await local.viaMessage({ action: "health" })).data.status, "ok");
  assert.equal(local.calls[0].url, "http://127.0.0.1:8775/health");

  const direct = loadWorker({}, {});
  assert.equal((await direct.viaMessage({ action: "health" })).data.status, "missing_key");
  assert.equal(direct.calls.length, 0);
});

// fetch that never responds but honors cancellation.
const hang = (_url, { signal }) =>
  new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
const flush = () => new Promise((resolve) => setImmediate(resolve));

for (const backend of ["direct", "local"]) {
  test(`disconnecting the port cancels the request in flight (${backend})`, async () => {
    const w = loadWorker({ backend, apiKey: KEY }, hang);
    const sent = [];
    let onMessage, onDisconnect;
    w.listeners.connect({
      name: "wa-transcribe",
      sender: PAGE,
      onDisconnect: { addListener: (fn) => (onDisconnect = fn) },
      onMessage: { addListener: (fn) => (onMessage = fn) },
      postMessage: (msg) => sent.push(msg),
    });
    onMessage(transcribeMsg);
    await flush();
    assert.equal(w.calls.length, 1);
    assert.equal(w.calls[0].init.signal.aborted, false);
    onDisconnect();
    await flush();
    assert.equal(w.calls[0].init.signal.aborted, true);
    assert.equal(w.calls.length, 1, "no retry");
    assert.deepEqual(sent, []);
  });
}

test("granting permission saves the URL the popup left pending", async () => {
  const stored = { backend: "local" };
  const session = { pendingLocalUrl: "http://127.0.0.1:9000" };
  const w = loadWorker(stored, { status: "ok" }, { session, allowedOrigins: ["http://127.0.0.1/*"] });
  w.listeners.permissionAdded({ origins: ["http://127.0.0.1/*"] });
  await flush();
  assert.equal(stored.localUrl, "http://127.0.0.1:9000");
  assert.deepEqual(session, {});
  await w.viaMessage({ action: "health" });
  assert.equal(w.calls[0].url, "http://127.0.0.1:9000/health");
});

test("does not save a pending URL that is not allowed, invalid or missing", async () => {
  const allowedOrigins = ["http://localhost/*", "http://evil.test/*"];
  for (const pendingLocalUrl of ["http://127.0.0.1:9000", "http://evil.test", undefined]) {
    const stored = {};
    const w = loadWorker(stored, {}, { session: { pendingLocalUrl }, allowedOrigins });
    w.listeners.permissionAdded({ origins: allowedOrigins });
    await flush();
    assert.deepEqual(stored, {});
  }
});

test("a port closed while replying leaves no unhandled errors", async (t) => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const w = loadWorker({ apiKey: KEY }, {});
  let attempts = 0;
  let onMessage;
  w.listeners.connect({
    name: "wa-transcribe",
    sender: PAGE,
    onDisconnect: { addListener() {} },
    onMessage: { addListener: (fn) => (onMessage = fn) },
    postMessage: () => {
      attempts++;
      throw new Error("Attempting to use a disconnected port object");
    },
  });
  onMessage({ action: "preflight", id: "1" });
  await flush();
  await flush();
  assert.ok(attempts > 0);
  assert.deepEqual(unhandled, []);
});

test("local mode: a stopped server gives a clear error", async () => {
  const w = loadWorker({ backend: "local" }, () => Promise.reject(new TypeError("Failed to fetch")));
  const resp = await w.viaPort(transcribeMsg);
  assert.equal(resp.error, "No response from http://127.0.0.1:8775. Is server.py running?");
});

const serverError = (body, status = 500) => () =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  );

test("local mode: server errors are shown in the user's language", async () => {
  const cases = [
    [{ code: "missing_key" }, /no tiene una clave de API/],
    [{ code: "upload_timeout" }, /tardó demasiado en procesar/],
    [{ code: "internal" }, /informó un error \(HTTP 500\)/],
    [{ code: "constructor" }, /informó un error \(HTTP 500\)/],
    [{}, /informó un error \(HTTP 500\)/], // servers older than the codes
    [
      { code: "gemini_http", gemini_status: 403, detail: "denied" },
      /^Gemini HTTP 403: denied Revisa GEMINI_API_KEY en server\/\.env\.$/,
    ],
    [{ code: "gemini_http", gemini_status: 429, detail: "quota" }, /^Gemini HTTP 429: quota Llegaste al límite/],
  ];
  for (const [body, expected] of cases) {
    const w = loadWorker({ backend: "local" }, serverError({ ...body, error: "raw text" }), { locale: "es" });
    const { error } = await w.viaPort(transcribeMsg);
    assert.match(error, expected);
    assert.doesNotMatch(error, /raw text/);
  }
});

test("server.py and background.js use the same error codes", () => {
  const python = fs.readFileSync(path.join(EXT, "..", "server", "server.py"), "utf8");
  const worker = fs.readFileSync(path.join(EXT, "background.js"), "utf8");
  const table = worker.match(/SERVER_ERRORS = new Map\(\[([\s\S]*?)\]\);/)[1];
  const codes = [...table.matchAll(/\["(\w+)", "\w+"\]/g)].map((m) => m[1]);
  assert.ok(codes.length > 0);
  for (const code of [...codes, "gemini_http"]) assert.ok(python.includes(`"${code}"`), code);
});

test("errors follow Chrome's language", async () => {
  const w = loadWorker({}, {}, { locale: "es" });
  assert.match((await w.viaPort(transcribeMsg)).error, /Falta tu clave de API de Gemini/);
});

test("local mode: health gives up after 5 s if the port does not respond", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = loadWorker({ backend: "local" }, hang);
  const promise = w.viaMessage({ action: "health" });
  await flush();
  t.mock.timers.tick(5000);
  const resp = await promise;
  assert.equal(resp.ok, false);
  assert.match(resp.error, /took too long/);
});

test("preflight detects a missing key without using the network", async () => {
  const missing = loadWorker({}, {});
  assert.match((await missing.viaPort({ action: "preflight", id: "1" })).error, /Your Gemini API key is missing/);
  for (const stored of [{ apiKey: KEY }, { backend: "local" }]) {
    const w = loadWorker(stored, {});
    assert.equal((await w.viaPort({ action: "preflight", id: "1" })).ok, true);
    assert.equal(w.calls.length, 0);
  }
});

test("rejects unknown actions", async () => {
  const w = loadWorker({ apiKey: KEY }, {});
  for (const msg of [{ ...transcribeMsg, action: "other" }, { b64: AUDIO }]) {
    assert.equal((await w.viaPort(msg)).ok, false);
    assert.equal((await w.viaMessage(msg)).ok, false);
  }
  assert.equal(w.calls.length, 0);
});

// Connects with `sender` and records what the service worker does with the port.
function connectAs(w, sender) {
  const port = { handlers: 0, disconnected: 0, sent: [] };
  w.listeners.connect({
    name: "wa-transcribe",
    sender,
    onDisconnect: { addListener: () => port.handlers++ },
    onMessage: { addListener: (fn) => (port.handlers++, (port.receive = fn)) },
    postMessage: (msg) => port.sent.push(msg),
    disconnect: () => port.disconnected++,
  });
  return port;
}

for (const [name, sender] of [
  ["the popup", POPUP],
  ["WhatsApp Web", PAGE],
  ["a WhatsApp Web subpath", { id: EXT_ID, url: "https://web.whatsapp.com/send?phone=1" }],
]) {
  test(`accepts messages and ports from ${name}`, async () => {
    const w = loadWorker({ apiKey: KEY }, {});
    const replies = [];
    assert.equal(w.listeners.message({ action: "health" }, sender, (r) => replies.push(r)), true);
    const port = connectAs(w, sender);
    assert.equal(port.disconnected, 0);
    port.receive({ action: "preflight", id: "1" });
    await flush();
    assert.equal(replies[0].data.status, "ok");
    assert.equal(port.sent[0].ok, true);
  });
}

const OTHER_ID = "ponmlkjihgfedcbaponmlkjihgfedcba";
for (const [name, sender] of [
  ["another extension's id", { id: OTHER_ID, url: PAGE.url }],
  ["another extension's page", { id: EXT_ID, url: `chrome-extension://${OTHER_ID}/popup.html` }],
  ["an id that only starts like ours", { id: EXT_ID, url: `chrome-extension://${EXT_ID}x/popup.html` }],
  ["another https origin", { id: EXT_ID, url: "https://evil.test/" }],
  ["a lookalike host", { id: EXT_ID, url: "https://web.whatsapp.com.evil.test/" }],
  ["a host in the userinfo", { id: EXT_ID, url: "https://web.whatsapp.com@evil.test/" }],
  ["http WhatsApp Web", { id: EXT_ID, url: "http://web.whatsapp.com/" }],
  ["a sender without an id", { url: PAGE.url }],
  ["a sender without a url", { id: EXT_ID }],
  ["an empty sender", {}],
  ["no sender", undefined],
]) {
  test(`rejects messages and ports from ${name}`, async () => {
    const w = loadWorker({ apiKey: KEY }, { output_text: "hello" });
    const replies = [];
    assert.equal(w.listeners.message(transcribeMsg, sender, (r) => replies.push(r)), false);
    const port = connectAs(w, sender);
    await flush();
    assert.equal(port.disconnected, 1);
    assert.equal(port.handlers, 0, "no handlers attached");
    assert.deepEqual(port.sent, []);
    assert.deepEqual(replies, []);
    assert.equal(w.calls.length, 0);
  });
}

test("restricts storage on load, on install and on Chrome startup", () => {
  const w = loadWorker({}, {});
  w.listeners.installed();
  w.listeners.startup();
  assert.deepEqual(w.accessLevels, Array(3).fill("TRUSTED_CONTEXTS"));
});

test("the local URL only allows this machine", () => {
  const { normalizeLocalUrl } = settings;
  assert.equal(normalizeLocalUrl(" http://127.0.0.1:8775/ "), "http://127.0.0.1:8775");
  assert.equal(normalizeLocalUrl("http://localhost:9000"), "http://localhost:9000");
  for (const bad of [
    "", "127.0.0.1:8775", "https://127.0.0.1:8775", "http://evil.test",
    "http://127.0.0.1.evil.test", "http://127.0.0.1@evil.test", "http://127.0.0.1:8775/x",
  ]) {
    assert.equal(normalizeLocalUrl(bad), null, bad);
  }
});

test("corrupt settings go back to the defaults", () => {
  assert.deepEqual(settings.normalize(undefined), settings.DEFAULTS);
  assert.deepEqual(
    settings.normalize({ backend: "x", mode: "x", localUrl: "http://evil.test" }),
    settings.DEFAULTS
  );
});

test("vocabulary and key mask", () => {
  assert.equal(settings.parseVocab("a,".repeat(1500)).length, 1000);
  assert.equal(settings.maskKey(KEY), "fake…789");
  assert.ok(!settings.maskKey("short").includes("short"));
  assert.ok(settings.isPlausibleKey(KEY));
  assert.ok(!settings.isPlausibleKey("with spaces inside the key"));
});
