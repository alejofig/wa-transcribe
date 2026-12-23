const test = require("node:test");
const assert = require("node:assert/strict");
const gemini = require("../extension/gemini.js");

// Built in parts so the hygiene test doesn't mistake it for an actual key.
const KEY = "AI" + "za" + "FakeKeyForTests0123456789abcdefghij";
const OGG = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(60)]);
const SETTINGS = { apiKey: KEY, mode: "verbatim", vocab: [] };

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const okBody = {
  steps: [{ content: [{ type: "text", text: "hello", annotations: [{ language_code: "es" }] }] }],
};

// Fake fetch: consumes `replies` in order and records each call.
function mock(...replies) {
  const calls = [];
  const sleeps = [];
  return {
    calls,
    sleeps,
    deps: {
      fetch: async (url, init) => {
        calls.push({ url, init });
        assert.ok(replies.length, `unexpected call to ${url}`);
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        return reply;
      },
      sleep: async (ms) => void sleeps.push(ms),
    },
  };
}

const run = (m, audio = OGG, settings = SETTINGS) =>
  gemini.transcribe({ b64: audio.toString("base64"), ext: "ogg", mime: "audio/ogg" }, settings, m.deps);

test("detects the format from magic bytes, over the hints", () => {
  const cases = [
    ["OggS", "ogg", "audio/ogg"],
    ["RIFF0000WAVE", "wav", "audio/wav"],
    ["ID3", "mp3", "audio/mp3"],
    ["\xff\xfb", "mp3", "audio/mp3"],
    ["fLaC", "flac", "audio/flac"],
    ["\x1a\x45\xdf\xa3", "webm", "audio/webm"],
    ["0000ftypM4A ", "m4a", "audio/m4a"],
  ];
  for (const [magic, ext, mime] of cases) {
    const head = new Uint8Array(16);
    head.set(Buffer.from(magic, "latin1"));
    assert.deepEqual(gemini.detectAudioFormat(head, "xyz", "audio/xyz"), { ext, mime });
  }
});

test("without magic bytes uses the MIME type, then the extension, then ogg", () => {
  const head = new Uint8Array(16);
  const detect = (ext, mime) => gemini.detectAudioFormat(head, ext, mime);
  assert.deepEqual(detect("ogg", "Audio/MPEG; codecs=x"), { ext: "mp3", mime: "audio/mpeg" });
  assert.deepEqual(detect(".MP4", ""), { ext: "mp4", mime: "audio/mp4" });
  assert.deepEqual(detect("odd", "video/mp4"), { ext: "odd", mime: "audio/ogg" });
  assert.deepEqual(detect("", ""), { ext: "ogg", mime: "audio/ogg" });
});

test("sends the same body as server.py, with the key only in the header", async () => {
  const m = mock(json(okBody));
  const result = await run(m, OGG, { apiKey: KEY, mode: "smart", vocab: ["Ana", "Kubernetes"] });

  const [{ url, init }] = m.calls;
  assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["x-goog-api-key"], KEY);
  assert.ok(!init.body.includes(KEY));
  assert.deepEqual(JSON.parse(init.body), {
    model: "gemini-transcribe-1",
    input: [{ type: "audio", data: OGG.toString("base64"), mime_type: "audio/ogg" }],
    generation_config: {
      transcription_config: { mode: { type: "smart" }, custom_vocabulary: ["Ana", "Kubernetes"] },
    },
  });

  assert.equal(typeof result.latency_s, "number");
  delete result.latency_s;
  assert.deepEqual(result, {
    text: "hello",
    language: "es",
    model: "gemini-transcribe-1",
    mode: "smart",
  });
});

test("without vocabulary it does not send custom_vocabulary", () => {
  const payload = gemini.buildInteractionPayload({ data: "x" }, "audio/ogg", { vocab: [] });
  assert.deepEqual(payload.generation_config.transcription_config, { mode: { type: "verbatim" } });
});

test("parses steps, outputs and output_text", () => {
  const { parseInteraction } = gemini;
  assert.deepEqual(
    parseInteraction({
      steps: [
        { content: { type: "text", text: "one" } },
        { content: [{ type: "thought", text: "no" }, { type: "text", text: "two" }] },
        {},
      ],
      outputs: [{ type: "text", text: "ignored" }],
    }),
    { text: "one\ntwo", language: "" }
  );
  assert.equal(parseInteraction({ outputs: [{ type: "text", text: " a " }] }).text, "a");
  assert.equal(parseInteraction({ output_text: " b " }).text, "b");
  assert.deepEqual(parseInteraction({}), { text: "", language: "" });
  assert.deepEqual(parseInteraction(null), { text: "", language: "" });
});

test("returns auto when no language is detected", async () => {
  assert.equal((await run(mock(json({ output_text: "hello" })))).language, "auto");
});

test("retries transient HTTP and network errors with server.py's delays", async () => {
  const m = mock(
    json({}, 429),
    json({}, 503),
    new TypeError("Failed to fetch"),
    json({}, 500),
    json(okBody)
  );
  assert.equal((await run(m)).text, "hello");
  assert.deepEqual(m.sleeps, [400, 900, 1800, 3500]);
});

test("gives up after running out of retries", async () => {
  const m = mock(...Array.from({ length: 5 }, () => json({ error: { message: "overloaded" } }, 503)));
  await assert.rejects(run(m), /Gemini HTTP 503: overloaded/);
  assert.equal(m.calls.length, 5);
});

test("a network error is not confused with the local server's", async () => {
  const m = mock(...Array.from({ length: 5 }, () => new TypeError("Failed to fetch")));
  await assert.rejects(run(m), (err) => {
    assert.match(err.message, /Network error while contacting Gemini/);
    assert.ok(!err.message.includes("Failed to fetch"));
    return true;
  });
});

test("each attempt has a 45 s timeout, including reading the response", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const stalled = (signal) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  const promise = run({
    deps: {
      sleep: async () => {},
      fetch: async (_url, { signal }) => {
        attempts++;
        return { ok: true, json: () => stalled(signal) };
      },
    },
  });
  const settled = assert.rejects(promise, /took too long/);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  await flush();
  t.mock.timers.tick(44999);
  await flush();
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(attempts, 2);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(45000);
    await flush();
  }
  await settled;
  assert.equal(attempts, 5);
});

test("does not retry a 400 and hides the key if the API echoes it", async () => {
  // The key crosses the 300-character cut: it must be hidden before truncating.
  const m = mock(json({ error: { message: `${"x".repeat(290)}${KEY} API key not valid` } }, 400));
  await assert.rejects(run(m), (err) => {
    assert.match(err.message, /^Gemini HTTP 400/);
assert.match(err.message, /Check your API key/);
    assert.ok(!err.message.includes(KEY.slice(0, 8)));
    return true;
  });
  assert.equal(m.calls.length, 1);
});

test("redact also hides keys in other formats", () => {
  assert.equal(gemini.redact("a other.key-123 b", "other.key-123"), "a [API key hidden] b");
});

test("makes no request without a key", async () => {
  const m = mock();
  await assert.rejects(run(m, OGG, { ...SETTINGS, apiKey: "" }), /Your Gemini API key is missing/);
  assert.equal(m.calls.length, 0);
});

test("rejects empty audio", async () => {
  await assert.rejects(run(mock(), Buffer.alloc(0)), /audio is empty/);
});

const API = "https://generativelanguage.googleapis.com";
const BIG = Buffer.concat([OGG, Buffer.alloc(gemini.INLINE_MAX_BYTES)]);
const file = (state) => ({ name: "files/abc-1", uri: `${API}/v1beta/files/abc-1`, state });
const uploadStart = (url = `${API}/upload/session`) =>
  json({}, 200, { "x-goog-upload-url": url });

test("exactly 12 MB goes inline", async () => {
  const m = mock(json(okBody));
  await run(m, BIG.subarray(0, gemini.INLINE_MAX_BYTES));
  assert.equal(m.calls.length, 1);
});

test("over 12 MB: uploads, waits for ACTIVE, transcribes and deletes", async () => {
  const m = mock(
    uploadStart(),
    json({ file: file("PROCESSING") }),
    json(file("ACTIVE")),
    json(okBody),
    json({})
  );
  assert.equal((await run(m, BIG)).text, "hello");

  const [start, upload, poll, interaction, del] = m.calls;
  assert.equal(start.url, `${API}/upload/v1beta/files`);
  assert.equal(start.init.headers["X-Goog-Upload-Header-Content-Length"], String(BIG.length));
  assert.equal(upload.url, `${API}/upload/session`);
  assert.equal(upload.init.headers["X-Goog-Upload-Command"], "upload, finalize");
  assert.ok(BIG.equals(Buffer.from(upload.init.body)));
  assert.equal(poll.url, `${API}/v1beta/files/abc-1`);
  assert.deepEqual(JSON.parse(interaction.init.body).input, [
    { type: "audio", uri: file().uri, mime_type: "audio/ogg" },
  ]);
  assert.equal(del.init.method, "DELETE");
  assert.equal(del.url, poll.url);
});

test("deletes the uploaded file even if the transcription fails", async () => {
  const m = mock(uploadStart(), json({ file: file("ACTIVE") }), json({}, 400), json({}));
  await assert.rejects(run(m, BIG), /Gemini HTTP 400/);
  assert.equal(m.calls.at(-1).init.method, "DELETE");
});

test("does not upload audio to a URL outside Google", async () => {
  const m = mock(uploadStart("https://generativelanguage.googleapis.com.evil.test/x"));
  await assert.rejects(run(m, BIG), /valid upload URL/);
  assert.equal(m.calls.length, 1);
});

test("testApiKey makes a GET without audio and reports an invalid key", async () => {
  const ok = mock(json({ models: [] }));
  await gemini.testApiKey(KEY, ok.deps);
  assert.ok(!ok.calls[0].url.includes(KEY));
  assert.equal(ok.calls[0].init.body, undefined);

  const bad = mock(json({ error: { message: "API key not valid." } }, 400));
  await assert.rejects(gemini.testApiKey(KEY, bad.deps), /Check your API key/);
});

test("a 429 is about quota even if it mentions the API key", async () => {
  const quota = () => json({ error: { message: "Quota exceeded for this API key" } }, 429);
  await assert.rejects(run(mock(...Array.from({ length: 5 }, quota))), (err) => {
    assert.match(err.message, /usage limit/);
    assert.doesNotMatch(err.message, /Check your API key/);
    return true;
  });
});

test("uses the response of the last status poll", async () => {
  const pending = Array.from({ length: gemini.FILE_POLL_MAX - 1 }, () => json(file("PROCESSING")));
  const start = [uploadStart(), json({ file: file("PROCESSING") }), ...pending];

  const ok = mock(...start.map((r) => r.clone()), json(file("ACTIVE")), json(okBody), json({}));
  assert.equal((await run(ok, BIG)).text, "hello");

  const late = mock(...start, json(file("PROCESSING")), json({}));
  await assert.rejects(run(late, BIG), /took too long to process/);
  assert.equal(late.calls.at(-1).init.method, "DELETE");
});

test("an ACTIVE file without a uri is an error", async () => {
  const m = mock(uploadStart(), json({ file: { ...file("ACTIVE"), uri: undefined } }), json({}));
  await assert.rejects(run(m, BIG), /address of the uploaded audio/);
});

test("accepts the upload URL with an explicit port 443", async () => {
  const m = mock(
    uploadStart("https://generativelanguage.googleapis.com:443/upload/session"),
    json({ file: file("ACTIVE") }),
    json(okBody),
    json({})
  );
  assert.equal((await run(m, BIG)).text, "hello");
});

test("canceling while waiting stops the retries", async () => {
  const controller = new AbortController();
  const m = mock(json({}, 503));
  m.deps.signal = controller.signal;
  m.deps.sleep = () => {
    controller.abort();
    return new Promise(() => {});
  };
  await assert.rejects(run(m), /canceled/);
  assert.equal(m.calls.length, 1);
});

test("makes no request if already canceled", async () => {
  const m = mock();
  m.deps.signal = AbortSignal.abort();
  await assert.rejects(run(m), /canceled/);
  assert.equal(m.calls.length, 0);
});

test("canceling after the upload still deletes the file", async () => {
  const controller = new AbortController();
  const m = mock(uploadStart(), json({ file: file("PROCESSING") }), json({}));
  m.deps.signal = controller.signal;
  m.deps.sleep = async () => controller.abort();
  await assert.rejects(run(m, BIG), /canceled/);
  assert.equal(m.calls.length, 3);
  assert.equal(m.calls[2].init.method, "DELETE");
  assert.equal(m.calls[2].init.signal.aborted, false);
});
