// Content script: adds a clean, native-looking transcribe button below every
// WhatsApp Web voice note, aligned with its bubble (left for received, right for
// sent), captures the audio silently and sends it to the service worker, which
// transcribes it with Gemini Transcribe 1.

// Resolved up front: if the extension is reloaded, this script is orphaned and
// chrome.i18n stops working, but it still has to say that the page needs a reload.
const TEXT = Object.fromEntries(
  [
    "transcribe",
    "transcribing",
    "showTranscript",
    "hideTranscript",
    "hide",
    "copy",
    "copied",
    "copyFailed",
    "retry",
    "noSpeech",
    "error",
    "errCapture",
    "errNoPlayButton",
    "errReload",
    "errDisconnected",
    "errTimeout",
    "errTooLarge",
    "errUnknown",
  ].map((key) => [key, WaI18n.t(key)])
);

const BTN_CLASS = "wa-transcribe-btn";
const WRAP_CLASS = "wa-transcribe-wrap";
const decoratedRows = new WeakSet();
const realignCallbacks = new Set();

let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    for (const fn of realignCallbacks) {
      try {
        fn();
      } catch (_) {}
    }
  }, 120);
});

const SVG_NS = "http://www.w3.org/2000/svg";

// Icons as [tag, attributes] shapes on a 16x16 grid, built with buildIcon().
const ICON_WAVE = {
  className: "wa-transcribe-ico",
  shapes: [
    ["path", {
      d: "M2.25 6.5v3M5 4v8M8 2.5v11M11 4.5v7M13.75 6.5v3",
      stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round",
    }],
  ],
};

const ICON_SPINNER = {
  className: "wa-transcribe-ico wa-transcribe-spin",
  shapes: [
    ["circle", {
      cx: "8", cy: "8", r: "5.5",
      stroke: "currentColor", "stroke-opacity": "0.25", "stroke-width": "1.8",
    }],
    ["path", {
      d: "M13.5 8a5.5 5.5 0 0 0-5.5-5.5",
      stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round",
    }],
  ],
};

const ICON_COPY = {
  className: "wa-transcribe-ico-sm",
  shapes: [
    ["rect", {
      x: "5.5", y: "5.5", width: "8", height: "8", rx: "1.6",
      stroke: "currentColor", "stroke-width": "1.4",
    }],
    ["path", {
      d: "M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5",
      stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round",
    }],
  ],
};

const ICON_CHECK = {
  className: "wa-transcribe-ico-sm",
  shapes: [
    ["path", {
      d: "M3.2 8.4l3 3 6.6-6.8",
      stroke: "currentColor", "stroke-width": "1.7",
      "stroke-linecap": "round", "stroke-linejoin": "round",
    }],
  ],
};

const ICON_RETRY = {
  className: "wa-transcribe-ico-sm",
  shapes: [
    ["path", {
      d: "M13 8a5 5 0 1 1-1.35-3.4M13 2.5v2.8h-2.8",
      stroke: "currentColor", "stroke-width": "1.5",
      "stroke-linecap": "round", "stroke-linejoin": "round",
    }],
  ],
};

function svgElement(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  return el;
}

function buildIcon({ className, shapes }) {
  const svg = svgElement("svg", {
    class: className, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true",
  });
  for (const [tag, attrs] of shapes) svg.appendChild(svgElement(tag, attrs));
  return svg;
}

function log(...args) {
  console.log("[wa-transcribe]", ...args);
}

// --- Theme detection (dark vs light) ---------------------------------------

function isDarkMode() {
  if (document.body?.classList.contains("dark")) return true;
  if (document.documentElement?.getAttribute("data-theme") === "dark") return true;
  try {
    const bg = getComputedStyle(document.body).backgroundColor;
    const m = bg.match(/\d+/g);
    if (m && m.length >= 3) {
      const lum = (0.299 * +m[0] + 0.587 * +m[1] + 0.114 * +m[2]) / 255;
      return lum < 0.5;
    }
  } catch (_) {}
  return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches || false;
}

// --- Finding elements ------------------------------------------------------

// The labels below are WhatsApp's own, in English and Spanish. Other languages
// rely on the icon fallback.
function isPlayButton(btn) {
  if (!btn || btn.tagName !== "BUTTON") return false;
  const al = (btn.getAttribute("aria-label") || "").trim();
  if (/^(play|reproducir)\s+(voice message|mensaje de voz|audio)$/i.test(al)) {
    return true;
  }
  // Fallback to WhatsApp's internal icon (only inside an actual message)
  if (btn.querySelector('[data-icon="audio-play"], [data-icon="ptt-play"]')) {
    return Boolean(btn.closest(".message-in, .message-out, div[data-id]"));
  }
  return false;
}

function isPauseButton(btn) {
  if (!btn || btn.tagName !== "BUTTON") return false;
  const al = (btn.getAttribute("aria-label") || "").trim();
  if (/^(pause|pausar)\s+(voice message|mensaje de voz|audio)$/i.test(al)) {
    return true;
  }
  return Boolean(btn.querySelector('[data-icon="audio-pause"], [data-icon="ptt-pause"]'));
}

function findPlayButton(container) {
  return [...container.querySelectorAll("button")].find(isPlayButton) || null;
}

function findPauseButton(container) {
  return [...container.querySelectorAll("button")].find(isPauseButton) || null;
}

function isTransparentColor(color) {
  if (!color || color === "transparent") return true;
  const m = color.match(/rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(?:,\s*([\d.]+)\s*)?\)/);
  if (!m) return false;
  return m[1] !== undefined && parseFloat(m[1]) === 0;
}

// Finds the colored visual bubble that wraps the voice player.
function findVisualBubble(playBtn, stopAt) {
  let candidate = null;
  let cur = playBtn.parentElement;
  while (cur && cur !== stopAt && cur !== document.body) {
    try {
      const st = getComputedStyle(cur);
      const rect = cur.getBoundingClientRect();
      if (
        !isTransparentColor(st.backgroundColor) &&
        rect.width >= 160 &&
        rect.width <= 680 &&
        rect.height >= 40
      ) {
        candidate = cur;
      }
    } catch (_) {}
    cur = cur.parentElement;
  }
  return candidate;
}

function isGreenBubbleColor(color) {
  if (!color) return false;
  const m = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (!m) return false;
  const r = +m[1];
  const g = +m[2];
  return g - r >= 18;
}

function detectIsOutgoing(playBtn, msgRow, host, visualBubble) {
  // 1) WhatsApp's standard class
  if (
    msgRow.classList.contains("message-out") ||
    Boolean(playBtn.closest(".message-out")) ||
    Boolean(msgRow.querySelector(".message-out"))
  ) {
    return true;
  }
  if (
    msgRow.classList.contains("message-in") ||
    Boolean(playBtn.closest(".message-in"))
  ) {
    return false;
  }

  // 2) data-id attribute ("true_..." = sent, "false_..." = received)
  const dataIdEl = playBtn.closest("[data-id]") || msgRow.closest("[data-id]");
  const dataId = dataIdEl?.getAttribute("data-id") || "";
  if (/^true_/i.test(dataId)) return true;
  if (/^false_/i.test(dataId)) return false;

  // 3) Sent/delivered/read check marks (only on the user's own messages)
  const scope = visualBubble || msgRow;
  if (
    scope.querySelector(
      '[data-icon="msg-dblcheck"], [data-icon="msg-check"], [data-icon="msg-time"], [data-icon="dblcheck"], [data-icon="check"]'
    )
  ) {
    return true;
  }

  // 4) Green color of the user's own bubbles (works in light and dark mode)
  if (visualBubble) {
    try {
      if (isGreenBubbleColor(getComputedStyle(visualBubble).backgroundColor)) {
        return true;
      }
    } catch (_) {}
  }

  // 5) Geometric fallback against the chat panel (#main) or the row
  if (visualBubble) {
    try {
      const ref = (host && host.closest("#main")) || document.querySelector("#main") || host;
      if (ref) {
        const r = ref.getBoundingClientRect();
        const b = visualBubble.getBoundingClientRect();
        if (r.width > b.width + 60) {
          return (b.left + b.right) / 2 > (r.left + r.right) / 2;
        }
      }
    } catch (_) {}
  }
  return false;
}

function resolveMessageContext(playBtn) {
  // Prefer .message-in / .message-out over div[data-id] because they carry the
  // actual alignment (left/right) and the bubble's padding.
  const msgRow =
    playBtn.closest(".message-in, .message-out") ||
    playBtn.closest("div[data-id]") ||
    playBtn.parentElement;
  if (!msgRow) return null;

  // Pick a parent container that stacks vertically (not flex-row).
  let host = msgRow;
  try {
    const st = getComputedStyle(msgRow);
    if (st.display.includes("flex") && st.flexDirection.startsWith("row")) {
      const outer = msgRow.closest("div[data-id]") || msgRow.parentElement;
      if (outer) host = outer;
    }
  } catch (_) {}

  const visualBubble = findVisualBubble(playBtn, host) || findVisualBubble(playBtn, msgRow);
  const isOut = detectIsOutgoing(playBtn, msgRow, host, visualBubble);

  return { msgRow, host, visualBubble, isOut };
}

function alignWrapToBubble(wrap, playBtn, msgRow, host, visualBubble) {
  if (!host) return;
  const bubble = visualBubble || findVisualBubble(playBtn, host);
  const isOut = detectIsOutgoing(playBtn, msgRow, host, bubble);

  wrap.classList.toggle("wa-transcribe-out", isOut);
  wrap.classList.toggle("wa-transcribe-in", !isOut);

  if (!bubble) return;
  try {
    const hostRect = host.getBoundingClientRect();
    const bubbleRect = bubble.getBoundingClientRect();
    if (!hostRect.width || !bubbleRect.width) return;

    const hostStyle = getComputedStyle(host);
    const padL = parseFloat(hostStyle.paddingLeft) || 0;
    const padR = parseFloat(hostStyle.paddingRight) || 0;
    const maxOffset = Math.round(hostRect.width * 0.45);

    if (isOut) {
      wrap.style.marginLeft = "auto";
      const contentRight = hostRect.right - padR;
      const offsetRight = Math.round(contentRight - bubbleRect.right);
      if (offsetRight >= 0 && offsetRight <= maxOffset) {
        wrap.style.marginRight = `${offsetRight}px`;
      } else {
        wrap.style.marginRight = "";
      }
    } else {
      wrap.style.marginRight = "";
      const contentLeft = hostRect.left + padL;
      const offsetLeft = Math.round(bubbleRect.left - contentLeft);
      if (offsetLeft >= 0 && offsetLeft <= maxOffset) {
        wrap.style.marginLeft = `${offsetLeft}px`;
      } else {
        wrap.style.marginLeft = "";
      }
    }

    const targetWidth = Math.min(400, Math.max(280, Math.round(bubbleRect.width)));
    wrap.style.maxWidth = `${targetWidth}px`;
  } catch (_) {}
}

// --- Audio capture ----------------------------------------------------------

let lastCapture = null;
window.addEventListener("message", (e) => {
  if (e.source !== window || e.origin !== window.location.origin) return;
  const d = e.data;
  if (d && d.__waTranscribe && d.b64) {
    lastCapture = {
      b64: d.b64,
      mime: d.mime || "audio/ogg",
      size: d.size || 0,
      token: d.token || null,
      t: d.t,
    };
  }
});

function waitForCapture(marker, token, timeoutMs = 9500) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (
        lastCapture &&
        lastCapture.t >= marker &&
        (!lastCapture.token || lastCapture.token === token)
      ) {
        return resolve(lastCapture);
      }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(TEXT.errCapture));
      }
      setTimeout(tick, 60);
    };
    tick();
  });
}

async function captureAudio(msgRow) {
  // If it is playing right now, pause it briefly to restart the capture.
  let playBtn = findPlayButton(msgRow);
  if (!playBtn) {
    const pauseBtn = findPauseButton(msgRow);
    if (pauseBtn) {
      pauseBtn.click();
      await new Promise((r) => setTimeout(r, 120));
      playBtn = findPlayButton(msgRow);
    }
  }
  if (!playBtn) {
    throw new Error(TEXT.errNoPlayButton);
  }

  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const marker = Date.now();
  window.postMessage({ __waTranscribeArm: true, token, timeoutMs: 9500 }, window.location.origin);

  try {
    playBtn.click();
    const cap = await waitForCapture(marker, token, 9500);

    // Make sure playback also stops in WhatsApp's own UI.
    setTimeout(() => {
      const pauseAfter = findPauseButton(msgRow);
      if (pauseAfter) pauseAfter.click();
    }, 90);

    return cap;
  } finally {
    window.postMessage({ __waTranscribeDisarm: true }, window.location.origin);
  }
}

// --- UI utilities -----------------------------------------------------------

function extFromMime(mime) {
  const m = (mime || "").toLowerCase();
  if (m.includes("wav")) return "wav";
  if (m.includes("mp3") || m.includes("mpeg")) return "mp3";
  if (m.includes("m4a") || m.includes("mp4")) return "m4a";
  if (m.includes("webm")) return "webm";
  if (m.includes("flac")) return "flac";
  return "ogg";
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }
}

function setBtnState(btn, icon, label) {
  btn.replaceChildren(buildIcon(icon));
  btn.title = label;
  btn.setAttribute("aria-label", label);
}

// Content of the card's action buttons: optional icon plus a text label.
function setActionContent(btn, icon, label) {
  const span = document.createElement("span");
  span.textContent = label;
  btn.replaceChildren(...(icon ? [buildIcon(icon)] : []), span);
}

// --- Talking to the service worker (port with MV3 keepalive) ----------------

// Replaces Chrome's own English errors. After the extension is reloaded, this
// script is orphaned until the page is reloaded.
function friendlyError(err) {
  const msg = String(err?.message || err);
  if (/Could not establish connection|Extension context invalidated/i.test(msg)) {
    return TEXT.errReload;
  }
  if (/exceeded maximum allowed size/i.test(msg)) return TEXT.errTooLarge;
  return msg;
}

function requestBackground(payload, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let port;
    if (!chrome.runtime?.id) return reject(new Error(TEXT.errReload));
    try {
      port = chrome.runtime.connect({ name: "wa-transcribe" });
    } catch (err) {
      return reject(err);
    }

    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    let settled = false;

    const cleanup = () => {
      clearInterval(pingTimer);
      clearTimeout(hardTimer);
      try {
        port.disconnect();
      } catch (_) {}
    };

    const pingTimer = setInterval(() => {
      try {
        port.postMessage({ action: "ping" });
      } catch (_) {}
    }, 15000);

    const hardTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(TEXT.errTimeout));
    }, timeoutMs);

    port.onMessage.addListener((resp) => {
      if (settled || !resp || resp.id !== id) return;
      settled = true;
      cleanup();
      resolve(resp);
    });

    port.onDisconnect.addListener(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const cause = chrome.runtime.lastError?.message;
      if (cause) log("port closed:", cause);
      reject(new Error(TEXT.errDisconnected));
    });

    // Throws if the message exceeds Chrome's limit (64 MB).
    try {
      port.postMessage({ ...payload, id });
    } catch (err) {
      settled = true;
      cleanup();
      reject(err);
    }
  });
}

async function askBackground(payload, timeoutMs) {
  const resp = await requestBackground(payload, timeoutMs);
  if (!resp?.ok) throw new Error(resp?.error || TEXT.errUnknown);
  return resp.data;
}

async function captureAndTranscribe(msgRow) {
  // Before touching playback: if the key is missing, the note isn't marked as played.
  await askBackground({ action: "preflight" }, 10000);

  const cap = await captureAudio(msgRow);
  log(`audio captured (~${Math.round((cap.size || (cap.b64.length * 3) / 4) / 1024)} KB, ${cap.mime})`);
  return askBackground({
    action: "transcribe",
    b64: cap.b64,
    ext: extFromMime(cap.mime),
    mime: cap.mime,
  });
}

// --- Transcription flow -----------------------------------------------------

function decorate(playBtn) {
  const ctx = resolveMessageContext(playBtn);
  if (!ctx) return;

  const { msgRow, host, visualBubble, isOut } = ctx;
  if (decoratedRows.has(msgRow) || host.querySelector(`.${WRAP_CLASS}`)) return;
  decoratedRows.add(msgRow);

  const dark = isDarkMode();

  const wrap = document.createElement("div");
  wrap.className = [
    WRAP_CLASS,
    isOut ? "wa-transcribe-out" : "wa-transcribe-in",
    dark ? "wa-transcribe-dark" : "wa-transcribe-light",
  ].join(" ");

  // Minimal icon-only button
  const btn = document.createElement("button");
  btn.className = BTN_CLASS;
  btn.type = "button";
  setBtnState(btn, ICON_WAVE, TEXT.transcribe);

  // Result card
  const card = document.createElement("div");
  card.className = "wa-transcribe-card";
  card.style.display = "none";

  const textEl = document.createElement("div");
  textEl.className = "wa-transcribe-text";

  const footer = document.createElement("div");
  footer.className = "wa-transcribe-footer";

  const meta = document.createElement("span");
  meta.className = "wa-transcribe-meta";

  const actions = document.createElement("div");
  actions.className = "wa-transcribe-actions";

  const copyBtn = document.createElement("button");
  copyBtn.className = "wa-transcribe-action";
  copyBtn.type = "button";
  setActionContent(copyBtn, ICON_COPY, TEXT.copy);

  const hideBtn = document.createElement("button");
  hideBtn.className = "wa-transcribe-action";
  hideBtn.type = "button";
  hideBtn.title = TEXT.hideTranscript;
  setActionContent(hideBtn, null, TEXT.hide);

  const retryBtn = document.createElement("button");
  retryBtn.className = "wa-transcribe-action";
  retryBtn.type = "button";
  retryBtn.style.display = "none";
  setActionContent(retryBtn, ICON_RETRY, TEXT.retry);

  actions.appendChild(copyBtn);
  actions.appendChild(retryBtn);
  actions.appendChild(hideBtn);

  footer.appendChild(meta);
  footer.appendChild(actions);

  card.appendChild(textEl);
  card.appendChild(footer);

  wrap.appendChild(btn);
  wrap.appendChild(card);
  host.appendChild(wrap);

  // Align exactly with the actual bubble (re-checked after layout)
  const realign = () => {
    if (!wrap.isConnected) {
      realignCallbacks.delete(realign);
      return;
    }
    alignWrapToBubble(wrap, playBtn, msgRow, host, visualBubble);
  };
  realign();
  requestAnimationFrame(realign);
  setTimeout(realign, 180);
  realignCallbacks.add(realign);

  let cachedTranscript = null;

  async function runTranscription() {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add("is-loading");
    btn.style.display = "inline-flex";
    setBtnState(btn, ICON_SPINNER, TEXT.transcribing);
    card.style.display = "none";

    try {
      const data = await captureAndTranscribe(msgRow);
      const text = (data?.text || "").trim() || TEXT.noSpeech;
      const latency = data?.latency_s ? ` · ${data.latency_s}s` : "";
      cachedTranscript = { text, meta: `Gemini Transcribe 1${latency}` };

      card.dataset.kind = "ok";
      textEl.textContent = cachedTranscript.text;
      meta.textContent = cachedTranscript.meta;
      copyBtn.style.display = "inline-flex";
      retryBtn.style.display = "none";
      hideBtn.style.display = "inline-flex";
      card.style.display = "flex";
      btn.classList.add("is-ready");
      btn.style.display = "none";
    } catch (err) {
      log("error:", err);
      card.dataset.kind = "err";
      textEl.textContent = friendlyError(err);
      meta.textContent = TEXT.error;
      copyBtn.style.display = "none";
      retryBtn.style.display = "inline-flex";
      hideBtn.style.display = "inline-flex";
      card.style.display = "flex";
      btn.style.display = "none";
    } finally {
      btn.disabled = false;
      btn.classList.remove("is-loading");
      setBtnState(btn, ICON_WAVE, cachedTranscript ? TEXT.showTranscript : TEXT.transcribe);
    }
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (cachedTranscript) {
      card.dataset.kind = "ok";
      card.style.display = "flex";
      btn.style.display = "none";
      return;
    }
    runTranscription();
  });

  hideBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    e.preventDefault();
    card.style.display = "none";
    setBtnState(btn, ICON_WAVE, cachedTranscript ? TEXT.showTranscript : TEXT.transcribe);
    btn.style.display = "inline-flex";
  });

  retryBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    e.preventDefault();
    cachedTranscript = null;
    runTranscription();
  });

  copyBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    e.preventDefault();
    const ok = await copyText(textEl.textContent || "");
    if (ok) setActionContent(copyBtn, ICON_CHECK, TEXT.copied);
    else setActionContent(copyBtn, ICON_COPY, TEXT.copyFailed);
    copyBtn.classList.toggle("is-copied", ok);
    setTimeout(() => {
      setActionContent(copyBtn, ICON_COPY, TEXT.copy);
      copyBtn.classList.remove("is-copied");
    }, 1500);
  });
}

function scan(root = document) {
  if (!root || !root.querySelectorAll) return 0;
  const buttons = root.querySelectorAll("button");
  let n = 0;
  buttons.forEach((b) => {
    if (isPlayButton(b)) {
      decorate(b);
      n++;
    }
  });
  return n;
}

const observer = new MutationObserver((mutations) => {
  for (const m of mutations) {
    for (const node of m.addedNodes) {
      if (node.nodeType !== 1) continue;
      if (node.tagName === "BUTTON" && isPlayButton(node)) decorate(node);
      else scan(node);
    }
  }
});

function start() {
  const found = scan();
  observer.observe(document.body, { childList: true, subtree: true });
  log(`active on WhatsApp Web (Gemini Transcribe 1): ${found} voice note(s) found`);
}

if (document.body) start();
else window.addEventListener("DOMContentLoaded", start);
