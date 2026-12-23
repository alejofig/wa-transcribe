// Runs in the page's MAIN world.
//
// Captures the actual audio of WhatsApp Web voice notes in a resilient way:
//   1) Hook on URL.createObjectURL → indexes audio blobs by their blob: URL
//      (detecting both MIME and OggS/ID3/RIFF/ftyp/WebM/fLaC magic bytes).
//   2) Hook on HTMLMediaElement.prototype.play() → uses the indexed blob or, if
//      it was created in a Web Worker, falls back to fetch(blobUrl).
//   3) Hook on BaseAudioContext.prototype.decodeAudioData() → fallback in case
//      WhatsApp decodes through the Web Audio API.
//   4) Silent armed mode: if our transcribe button triggered the playback, the
//      audio is muted, then paused automatically once captured.

(() => {
  if (window.__waTranscribeHooksInstalled) return;
  window.__waTranscribeHooksInstalled = true;

  const MAX_CACHE = 200;
  // url -> Promise<{ b64, mime, size } | null>
  const audioBlobs = new Map();

  let armedUntil = 0;
  let armedToken = null;

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== window.location.origin) return;
    const d = e.data;
    if (d && d.__waTranscribeArm) {
      armedUntil = Date.now() + (d.timeoutMs || 9000);
      armedToken = d.token || null;
    } else if (d && d.__waTranscribeDisarm) {
      armedUntil = 0;
      armedToken = null;
    }
  });

  function isArmed() {
    return Date.now() <= armedUntil;
  }

  function bytesToBase64(bytes) {
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  function sniffAudioMime(bytes, hintType = "") {
    if (bytes.length < 12) return null;
    // OGG (WhatsApp PTT: OggS)
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
      return "audio/ogg";
    }
    // WAV (RIFF....WAVE)
    if (
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
    ) {
      return "audio/wav";
    }
    // MP3 (ID3 or frame sync)
    if (
      (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
      (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
    ) {
      return "audio/mp3";
    }
    // FLAC (fLaC)
    if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
      return "audio/flac";
    }
    // WebM / Matroska
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return "audio/webm";
    }
    // MP4 / M4A (....ftyp)
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      return "audio/m4a";
    }
    if (hintType && /audio|ogg|opus|mpeg|mp4|webm|wav|aac/i.test(hintType)) {
      return hintType.split(";")[0].trim();
    }
    return null;
  }

  function maybeAudioBlob(blob) {
    if (!(blob instanceof Blob)) return false;
    if (blob.size < 256 || blob.size > 100 * 1024 * 1024) return false;
    const t = (blob.type || "").toLowerCase();
    // Accept audio/* and also empty/generic types (validated with magic bytes)
    return (
      !t ||
      t === "application/octet-stream" ||
      /audio|ogg|opus|mpeg|mp4|webm|wav|aac/i.test(t)
    );
  }

  function cacheSet(url, promise) {
    if (audioBlobs.size >= MAX_CACHE) {
      const oldest = audioBlobs.keys().next().value;
      if (oldest) audioBlobs.delete(oldest);
    }
    audioBlobs.set(url, promise);
  }

  function postCapture(payload, src) {
    if (!payload || !payload.b64) return;
    window.postMessage(
      {
        __waTranscribe: true,
        b64: payload.b64,
        mime: payload.mime,
        size: payload.size,
        src,
        token: armedToken,
        t: Date.now(),
      },
      window.location.origin
    );
  }

  // 1) Hook URL.createObjectURL
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = function (obj) {
    const url = origCreate.call(this, obj);
    try {
      if (maybeAudioBlob(obj)) {
        const hintType = obj.type || "";
        cacheSet(
          url,
          obj
            .arrayBuffer()
            .then((buf) => {
              const bytes = new Uint8Array(buf);
              const mime = sniffAudioMime(bytes, hintType);
              if (!mime) return null;
              return { b64: bytesToBase64(bytes), mime, size: bytes.length };
            })
            .catch(() => null)
        );
      }
    } catch (_) {}
    return url;
  };

  async function resolveBlobFromUrl(src) {
    if (audioBlobs.has(src)) {
      const hit = await audioBlobs.get(src);
      if (hit) return hit;
    }
    if (typeof src === "string" && src.startsWith("blob:")) {
      try {
        const resp = await fetch(src);
        const ct = resp.headers.get("content-type") || "";
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const mime = sniffAudioMime(bytes, ct);
        if (mime) {
          const payload = { b64: bytesToBase64(bytes), mime, size: bytes.length };
          cacheSet(src, Promise.resolve(payload));
          return payload;
        }
      } catch (_) {}
    }
    return null;
  }

  // 2) Hook HTMLMediaElement.prototype.play
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const el = this;
    const armed = isArmed();
    let prevMuted = false;

    try {
      const src =
        el.currentSrc ||
        el.src ||
        (el.querySelector && el.querySelector("source") && el.querySelector("source").src) ||
        "";

      if (src) {
        if (armed) {
          prevMuted = el.muted;
          el.muted = true;
        }
        resolveBlobFromUrl(src)
          .then((payload) => {
            if (payload) {
              postCapture(payload, src);
              if (armed) {
                try {
                  el.pause();
                  el.currentTime = 0;
                  el.muted = prevMuted;
                } catch (_) {}
              }
            } else if (armed) {
              el.muted = prevMuted;
            }
          })
          .catch(() => {
            if (armed) el.muted = prevMuted;
          });
      }
    } catch (_) {}

    return origPlay.apply(this, arguments);
  };

  // 3) Fallback: BaseAudioContext.prototype.decodeAudioData
  const AudioCtxBase = window.BaseAudioContext || window.AudioContext || window.webkitAudioContext;
  if (AudioCtxBase && AudioCtxBase.prototype && AudioCtxBase.prototype.decodeAudioData) {
    const origDecode = AudioCtxBase.prototype.decodeAudioData;
    AudioCtxBase.prototype.decodeAudioData = function (audioData) {
      try {
        if (isArmed() && audioData instanceof ArrayBuffer && audioData.byteLength > 2048) {
          // Clone before decodeAudioData detaches the ArrayBuffer
          const copy = new Uint8Array(audioData.slice(0));
          const mime = sniffAudioMime(copy, "");
          if (mime) {
            postCapture(
              { b64: bytesToBase64(copy), mime, size: copy.length },
              "decodeAudioData"
            );
          }
        }
      } catch (_) {}
      return origDecode.apply(this, arguments);
    };
  }

  console.log("[wa-transcribe] hooks installed (createObjectURL + play + decodeAudioData)");
})();
