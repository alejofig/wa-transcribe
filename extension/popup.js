// Settings popup. Changes are saved instantly, except the API key, which needs
// "Save". The saved key is only shown in full with "Show".

const { t, uiLanguage } = WaI18n;

const $ = (id) => document.getElementById(id);
const backendRadios = [...document.querySelectorAll('input[name="backend"]')];
const keyInput = $("api-key");
const toggleBtn = $("toggle-key");

let savedKey = "";

// popup.html ships in English; this swaps in the strings for Chrome's language.
function localizePage() {
  document.documentElement.lang = uiLanguage();
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll("[data-i18n-placeholder]")) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
}
document.addEventListener("DOMContentLoaded", localizePage);

const save = (values) => chrome.storage.local.set(values);

function showMessage(el, text, kind = "") {
  el.textContent = text;
  el.className = `message ${kind}`;
}

function renderBackend(backend) {
  for (const radio of backendRadios) radio.checked = radio.value === backend;
  $("direct-section").hidden = backend !== "direct";
  $("local-section").hidden = backend !== "local";
}

function setKeyVisible(visible) {
  keyInput.type = visible ? "text" : "password";
  toggleBtn.textContent = t(visible ? "hide" : "show");
  toggleBtn.setAttribute("aria-pressed", String(visible));
}

// Leaves the field empty and shows the saved key only in masked form.
function renderKey() {
  keyInput.value = "";
  setKeyVisible(false);
  keyInput.placeholder = savedKey ? WaSettings.maskKey(savedKey) : t("keyPlaceholder");
  $("key-status").textContent = t(savedKey ? "keyStatusSaved" : "keyStatusMissing");
  $("key-status").classList.toggle("ok", Boolean(savedKey));
  $("remove-key").disabled = !savedKey;
}

function renderVocabCount() {
  const total = $("vocab").value.split(",").filter((term) => term.trim()).length;
  const max = WaSettings.MAX_VOCAB_TERMS;
  $("vocab-count").textContent =
    total > max ? t("vocabLimit", max, total) : total ? `${total}/${max}` : "";
}

// --- Events -----------------------------------------------------------------

for (const radio of backendRadios) {
  radio.addEventListener("change", () => {
    renderBackend(radio.value);
    save({ backend: radio.value });
  });
}

toggleBtn.addEventListener("click", () => {
  const show = keyInput.type === "password";
  if (show && !keyInput.value) keyInput.value = savedKey;
  else if (!show && keyInput.value === savedKey) keyInput.value = "";
  setKeyVisible(show);
});

$("key-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = keyInput.value.trim();
  if (!key) {
    showMessage($("key-message"), t("keyEmptyError"), "error");
    return;
  }
  if (!WaSettings.isPlausibleKey(key)) {
    showMessage($("key-message"), t("keyFormatError"), "error");
    return;
  }
  await save({ apiKey: key });
  savedKey = key;
  renderKey();
  showMessage($("key-message"), t("keySaved"), "ok");
});

$("remove-key").addEventListener("click", async () => {
  await chrome.storage.local.remove("apiKey");
  savedKey = "";
  renderKey();
  showMessage($("key-message"), t("keyRemoved"));
});

$("test-key").addEventListener("click", async () => {
  const key = keyInput.value.trim() || savedKey;
  if (!key) {
    showMessage($("key-message"), t("noKeyToTest"), "error");
    return;
  }
  if (!WaSettings.isPlausibleKey(key)) {
    showMessage($("key-message"), t("keyFormatError"), "error");
    return;
  }
  const unsaved = key !== savedKey;
  $("test-key").disabled = true;
  showMessage($("key-message"), t("testing"));
  try {
    await WaGemini.testApiKey(key);
    showMessage($("key-message"), t(unsaved ? "keyWorksUnsaved" : "keyWorks"), "ok");
  } catch (err) {
    showMessage($("key-message"), WaGemini.redact(err.message, key), "error");
  } finally {
    $("test-key").disabled = false;
  }
});

$("mode").addEventListener("change", (e) => save({ mode: e.target.value }));

$("vocab").addEventListener("input", (e) => {
  renderVocabCount();
  save({ customVocab: e.target.value });
});

// The URL is only saved if Chrome already allows using it. Otherwise it waits for
// "Test", which is where permission can be requested.
$("local-url").addEventListener("input", async (e) => {
  const url = WaSettings.normalizeLocalUrl(e.target.value);
  if (!url) {
    showMessage($("local-message"), t("localUrlError"), "error");
    return;
  }
  const allowed =
    WaSettings.isPreauthorizedUrl(url) || (await chrome.permissions.contains(WaSettings.localPermission(url)));
  // The text may have changed while Chrome was answering.
  if (WaSettings.normalizeLocalUrl(e.target.value) !== url) return;
  if (allowed) save({ localUrl: url });
  showMessage($("local-message"), allowed ? "" : t("portNeedsTest"));
});

// Asks permission for the host of `url`. No await before request(): Chrome requires
// it to happen within the click. If the prompt closes the popup, nothing after it
// runs and background.js saves the pending URL.
async function requestLocalPermission(url) {
  WaSettings.setPendingLocalUrl(url).catch(() => {});
  const granted = await chrome.permissions.request(WaSettings.localPermission(url));
  if (!granted) {
    await WaSettings.clearPendingLocalUrl();
    throw new Error(t("portPermissionDenied"));
  }
}

$("local-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = WaSettings.normalizeLocalUrl($("local-url").value);
  if (!url) {
    showMessage($("local-message"), t("localUrlError"), "error");
    return;
  }
  $("test-local").disabled = true;
  showMessage($("local-message"), t("testing"));
  try {
    if (!WaSettings.isPreauthorizedUrl(url)) await requestLocalPermission(url);
    await save({ localUrl: url });
    await WaSettings.clearPendingLocalUrl();
    const resp = await chrome.runtime.sendMessage({ action: "health" });
    if (!resp?.ok) throw new Error(resp?.error || t("errUnknown"));
    showMessage($("local-message"), t("connected", resp.data.model, resp.data.mode), "ok");
  } catch (err) {
    showMessage($("local-message"), String(err.message || err), "error");
  } finally {
    $("test-local").disabled = false;
  }
});

// --- Startup ----------------------------------------------------------------

// Settles what a popup closed by the permission prompt left pending: saved if
// permission was granted, discarded otherwise.
async function settlePendingLocalUrl() {
  try {
    await WaSettings.commitPendingLocalUrl();
    await WaSettings.clearPendingLocalUrl();
  } catch (_) {
    // The settings are shown anyway.
  }
}

settlePendingLocalUrl().then(WaSettings.load).then((settings) => {
  savedKey = settings.apiKey;
  renderBackend(settings.backend);
  renderKey();
  $("mode").value = settings.mode;
  $("vocab").value = settings.customVocab;
  $("local-url").value = settings.localUrl;
  renderVocabCount();
});
