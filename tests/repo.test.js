const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const manifest = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));

// Tracked files or files to be tracked. Never includes ignored ones (.env, logs).
const repoFiles = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: ROOT, encoding: "utf8" }
)
  .split("\0")
  .filter((f) => f && fs.existsSync(path.join(ROOT, f)));

test("MV3 manifest with only the permissions it needs", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.action.default_popup, "popup.html");
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.deepEqual(manifest.host_permissions, [
    "https://generativelanguage.googleapis.com/*",
    "http://127.0.0.1:8775/*",
    "http://localhost:8775/*",
  ]);
});

test("all referenced files exist", () => {
  const html = fs.readFileSync(path.join(EXT, "popup.html"), "utf8");
  const worker = fs.readFileSync(path.join(EXT, "background.js"), "utf8");
  const imports = worker.match(/importScripts\(([^)]*)\)/)[1].match(/[\w./-]+\.js/g);
  const refs = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...manifest.content_scripts.flatMap((c) => [...(c.js || []), ...(c.css || [])]),
    ...[...html.matchAll(/(?:src|href)="([^":]+)"/g)].map((m) => m[1]),
    ...imports,
  ];
  for (const ref of refs) assert.ok(fs.existsSync(path.join(EXT, ref)), `missing ${ref}`);
});

test("the popup complies with the MV3 CSP", () => {
  const html = fs.readFileSync(path.join(EXT, "popup.html"), "utf8");
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/i, "inline script");
  assert.doesNotMatch(html, /\son\w+=/i, "inline handler");
  assert.doesNotMatch(html, /<(script|link)[^>]*(src|href)="(https?:)?\/\//i, "remote code");
  for (const f of fs.readdirSync(EXT).filter((f) => f.endsWith(".js"))) {
    const js = fs.readFileSync(path.join(EXT, f), "utf8");
    assert.doesNotMatch(js, /\beval\s*\(|new Function\s*\(/, f);
  }
});

test("the manifest sets a strict CSP for extension pages", () => {
  assert.deepEqual(manifest.content_security_policy, {
    extension_pages: "script-src 'self'; object-src 'none'",
  });
});

test("the extension has no HTML injection or dynamic code sinks", () => {
  const files = fs
    .readdirSync(EXT, { recursive: true })
    .filter((f) => /\.(js|html)$/.test(f));
  assert.ok(files.includes("content.js") && files.includes("popup.html"));
  const sinks = /\b(innerHTML|outerHTML|insertAdjacentHTML|DOMParser)\b|\bdocument\.write|\beval\s*\(|\bnew\s+Function\b/;
  const remote = /<script[^>]*\ssrc\s*=\s*["']?(https?:)?\/\/|\bimportScripts\([^)]*\/\/|\bimport\s*\(?\s*["'](https?:)?\/\//i;
  for (const f of files) {
    const source = fs.readFileSync(path.join(EXT, f), "utf8");
    assert.doesNotMatch(source, sinks, f);
    assert.doesNotMatch(source, remote, f);
  }
});

test("all JS parses", () => {
  for (const f of repoFiles.filter((f) => f.endsWith(".js"))) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, f)], { stdio: "pipe" });
  }
});

test("no secrets, environments or logs are tracked", () => {
  const forbidden = /(^|\/)(\.env|\.venv|venv|__pycache__|node_modules|\.DS_Store)(\/|$)|\.(log|pyc|pem|zip)$/;
  assert.deepEqual(repoFiles.filter((f) => forbidden.test(f)), []);
});

test("no file contains API keys or personal data", () => {
  // The patterns are split so that this file doesn't match itself.
  const patterns = [
    new RegExp("AI" + "za[0-9A-Za-z_-]{20,}"),
    new RegExp("/Us" + "ers/"),
    new RegExp("/ho" + "me/"),
    new RegExp("[A-Z]:\\\\Us" + "ers\\\\", "i"),
    new RegExp("Launch" + "Agents"),
    new RegExp("\\.pl" + "ist\\b"),
    // Private strings that must not be published, separated by commas.
    ...(process.env.WA_PRIVATE_STRINGS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")),
  ];
  const hits = [];
  for (const f of repoFiles) {
    const content = fs.readFileSync(path.join(ROOT, f), "latin1");
    // Reports the file and the pattern, never the text found.
    for (const p of patterns) if (p.test(content)) hits.push(`${f}: ${p.source}`);
  }
  assert.deepEqual(hits, []);
});
