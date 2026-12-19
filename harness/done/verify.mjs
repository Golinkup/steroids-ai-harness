// verify.mjs — executes a contract and returns an evidence-backed verdict.
//
// The harness runs every check itself. An agent saying "tests pass" counts for nothing;
// an exit code, a response status, a screenshot the harness took, and its sha256 do.
//
// Verdicts (one token each, so scripts and agents can branch on them):
//   DONE_PASS          every check passed
//   DONE_FAIL          at least one check failed — the agent can fix this, so it must keep working
//   DONE_UNVERIFIABLE  nothing failed, but something could not be checked (e.g. no browser installed).
//                      A human is needed; blocking the agent would not help, so it is never a pass.

import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { stateDir, DEFAULT_LIMITS, jsonPathOk } from "./contract.mjs";
import { importLib } from "../paths.mjs";
import { captureSnapshot, diagnoseSelector } from "../browser-agent.mjs";

const TAIL_LINES = 40;
const TAIL_CHARS = 3500;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g"); // strip colour codes from captured output
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function tailOf(text) {
  const clean = String(text ?? "").replace(ANSI, "").replace(/\r/g, "");
  const t = clean.split("\n").slice(-TAIL_LINES).join("\n").trim();
  return t.length > TAIL_CHARS ? `…${t.slice(-TAIL_CHARS)}` : t;
}
const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const sha256File = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

/** Env for every check spawn. Claude Code hooks run with a PATH that may lack
 *  ~/.local/bin (login shells add it; hook subprocesses often don't), so a
 *  bare `claude --version` died 127 in the Stop hook while passing in a
 *  terminal. Prepend the user bin dir when it exists — same result in both
 *  worlds, and /usr/local/bin is root-owned so no system symlink can fix it. */
export function checkEnv(extra = {}) {
  const sep = path.delimiter;
  const parts = (process.env.PATH || "").split(sep).filter(Boolean);
  const localBin = path.join(os.homedir(), ".local", "bin");
  if (fs.existsSync(localBin) && !parts.includes(localBin)) parts.unshift(localBin);
  return { ...process.env, PATH: parts.join(sep), CI: process.env.CI ?? "1", STEROIDS_VERIFY: "1", ...extra };
}

/** normalize() guarantees a finite timeout_s, but verifyContract is exported and
 *  called directly (evals, one-off scripts) where it can be missing: NaN would
 *  crash spawnSync (ERR_OUT_OF_RANGE) and take the whole verify down with no
 *  verdict at all. Degrade to the contract default instead — a runaway check
 *  still fails loudly; the verifier itself never dies. */
function timeoutMs(check) {
  const s = Number(check.timeout_s);
  const sec = Number.isFinite(s) && s > 0 ? s : DEFAULT_LIMITS.timeout_s;
  return Math.max(1, Math.round(sec * 1000));
}

/** A check that passes without executing evidence weakens every guarantee built on it.
 *  Warn (never change the verdict) so "DONE_PASS" is never silently vacuous. */
export function weakCheckWarning(check) {
  if (!check || (check.type && check.type !== "command") || !check.run) return null;
  const cmd = String(check.run).trim().replace(/;\s*$/, "");
  if (/^(true|exit 0|:)$/.test(cmd)) return "weak check: trivial command proves almost nothing — replace it with a check that executes evidence (tests, build, file contents, HTTP)";
  if (/^echo\b/.test(cmd) && !check.expect?.stdout_contains) return "weak check: echo with no output expectation proves nothing was checked";
  return null;
}

// ───────────────────────── command checks ─────────────────────────

function runCommand(check, root) {
  const t0 = Date.now();
  const cwd = check.cwd ? path.resolve(root, check.cwd) : root;
  const r = spawnSync(check.run, {
    shell: true, cwd, encoding: "utf8", timeout: timeoutMs(check), maxBuffer: 32 * 1024 * 1024,
    env: checkEnv(),
  });
  const ms = Date.now() - t0;
  const base = { id: check.id, type: "command", label: check.run, ms };
  if (r.error?.code === "ETIMEDOUT") return { ...base, status: "fail", detail: `timed out after ${check.timeout_s}s`, tail: tailOf(`${r.stdout}\n${r.stderr}`) };
  if (r.error) return { ...base, status: "fail", detail: `could not run: ${r.error.message}`, tail: "" };

  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const expectExit = check.expect?.exit ?? 0;
  const problems = [];
  if (r.status !== expectExit) problems.push(`exited ${r.status ?? `by signal ${r.signal}`} (expected ${expectExit})`);
  for (const s of asList(check.expect?.stdout_contains)) if (!out.includes(s)) problems.push(`output is missing "${s}"`);
  for (const s of asList(check.expect?.stdout_not_contains)) if (out.includes(s)) problems.push(`output contains forbidden "${s}"`);
  return problems.length
    ? { ...base, status: "fail", detail: problems.join("; "), tail: tailOf(out) }
    : { ...base, status: "pass", detail: `exited ${r.status}` };
}

// ───────────────────────── file checks ─────────────────────────

function runFile(check, root) {
  const t0 = Date.now();
  const file = path.resolve(root, check.path);
  const base = { id: check.id, type: "file", label: check.path, ms: 0 };
  if (!fs.existsSync(file)) return { ...base, status: "fail", detail: `${check.path} does not exist` };
  const stat = fs.statSync(file);
  const problems = [];
  if (check.min_bytes && stat.size < check.min_bytes) problems.push(`only ${stat.size} bytes (need ≥ ${check.min_bytes})`);
  if (check.contains && stat.isFile() && !fs.readFileSync(file, "utf8").includes(check.contains)) problems.push(`does not contain "${check.contains}"`);
  const res = { ...base, ms: Date.now() - t0 };
  return problems.length ? { ...res, status: "fail", detail: problems.join("; ") } : { ...res, status: "pass", detail: `${stat.size} bytes` };
}

// ───────────────────────── web checks (real browser + screenshot) ─────────────────────────

async function loadPlaywright(root) {
  if (process.env.STEROIDS_DISABLE_BROWSER) return null; // force web checks to DONE_UNVERIFIABLE (CI without a browser)
  const bases = [path.join(root, "noop.js"), fileURLToPath(import.meta.url)];
  for (const name of ["playwright", "playwright-core"]) {
    for (const b of bases) { try { return createRequire(b)(name); } catch { /* try next */ } }
    try { return await import(name); } catch { /* try next */ }
  }
  return null;
}

async function waitReady(url, seconds, child) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (child && child.exitCode !== null) return { ok: false, reason: `the start command exited early (code ${child.exitCode})` };
    try { const r = await fetch(url, { signal: AbortSignal.timeout(2000) }); if (r.status < 500) return { ok: true }; } catch { /* not up yet */ }
    await sleep(400);
  }
  return { ok: false, reason: `${url} was not reachable after ${seconds}s` };
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try { process.platform === "win32" ? child.kill() : process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
}

// E3: element-tree snapshot for web checks. Broader than the interactive-only
// set: a failing `selector` assert can name any element (#id, .class, tag), so
// the snapshot keeps everything with an id/class plus the interactive roles.
const SNAPSHOT_SCRIPT = `
const rows = [...document.querySelectorAll('button,input,select,textarea,a,[role="button"],[role="link"],[id],[class]')]
  .slice(0, 400)
  .map((el) => ({
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('role') || '',
    label: (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || el.tagName).trim().replace(/\\s+/g, ' ').slice(0, 80),
    id: el.id || '',
    classes: [...el.classList].slice(0, 8),
    visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
  }));
return { url: location.href, title: document.title, elements: rows };`;

async function capturePageSnapshot(page) {
  return captureSnapshot(await page.evaluate(SNAPSHOT_SCRIPT));
}

async function runWeb(check, root) {
  const t0 = Date.now();
  const base = { id: check.id, type: "web", label: check.url };
  const done = (o) => ({ ...base, ms: Date.now() - t0, ...o });

  const pw = await loadPlaywright(root);
  if (!pw) return done({ status: "unverifiable", detail: "no browser driver. Install one: npm i -D playwright && npx playwright install chromium" });

  let server = null; let serverLog = "";
  let browser = null;
  try {
    if (check.start) {
      server = spawn(check.start, { shell: true, cwd: root, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: checkEnv({ CI: "1" }) });
      for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { serverLog = `${serverLog}${d}`.slice(-6000); });
    }
    const ready = await waitReady(check.ready_url || check.url, Number(check.ready_timeout_s) || 60, server);
    if (!ready.ok) return done({ status: "fail", detail: ready.reason, tail: tailOf(serverLog) });

    try {
      browser = await pw.chromium.launch({ args: process.getuid?.() === 0 ? ["--no-sandbox"] : [] });
    } catch (e) {
      return done({ status: "unverifiable", detail: `browser failed to launch (${String(e.message).split("\n")[0]}). Try: npx playwright install chromium` });
    }
    const a = check.assert || {};
    const page = await browser.newPage({ viewport: { width: check.viewport?.width || 1280, height: check.viewport?.height || 800 } });
    const consoleErrors = [];
    page.on("console", (m) => { if (m.type() === "error" && !/favicon/i.test(m.text())) consoleErrors.push(m.text()); });
    page.on("pageerror", (e) => consoleErrors.push(String(e.message)));

    const resp = await page.goto(check.url, { waitUntil: "load", timeout: 30000 });
    for (const sel of asList(a.wait_for)) await page.waitForSelector(sel, { timeout: 15000 });
    const status = resp?.status() ?? 0;
    const text = await page.evaluate(() => (document.body ? document.body.innerText : ""));

    const problems = [];
    if (a.status != null ? status !== a.status : status >= 400 || status === 0) problems.push(`HTTP ${status}${a.status != null ? ` (expected ${a.status})` : ""}`);
    if (a.non_empty !== false && text.trim().length === 0) problems.push("page rendered no visible text (blank page)");
    for (const s of asList(a.text_contains)) if (!text.includes(s)) problems.push(`page text is missing "${s}"`);
    for (const s of asList(a.text_not_contains)) if (text.includes(s)) problems.push(`page text contains forbidden "${s}"`);
    // E3: a missing selector names its exact state — capture the element tree
    // once and diagnose against it instead of a bare "not found".
    let snapshot = null;
    for (const sel of asList(a.selector)) {
      if (await page.$(sel)) continue;
      if (!snapshot) snapshot = await capturePageSnapshot(page).catch(() => null);
      problems.push(snapshot ? diagnoseSelector(snapshot, sel) : `selector ${sel} not found`);
    }
    if (a.no_console_errors && consoleErrors.length) problems.push(`${consoleErrors.length} console error(s): ${consoleErrors[0].slice(0, 160)}`);

    const dir = path.join(stateDir(root), "evidence");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${check.id}-${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: check.full_page !== false });
    const evidence = { file: path.relative(root, file), sha256: sha256File(file), bytes: fs.statSync(file).size, http_status: status, text_chars: text.trim().length };
    if (problems.length && snapshot) {
      try {
        const snapFile = path.join(dir, `${check.id}-${Date.now()}-elements.json`);
        fs.writeFileSync(snapFile, JSON.stringify(snapshot, null, 2) + "\n");
        evidence.element_snapshot = path.relative(root, snapFile);
      } catch { /* evidence is best effort */ }
    }
    return problems.length
      ? done({ status: "fail", detail: problems.join("; "), tail: tailOf(serverLog), evidence })
      : done({ status: "pass", detail: `HTTP ${status}, ${evidence.text_chars} chars of text, screenshot ${evidence.file}`, evidence });
  } catch (e) {
    return done({ status: "fail", detail: `browser check crashed: ${String(e.message).split("\n")[0]}`, tail: tailOf(serverLog) });
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    killTree(server);
  }
}

// ───────────────────────── http checks (status / body / headers, no browser) ─────────────────────────

async function runHttp(check, root) {
  const t0 = Date.now();
  const base = { id: check.id, type: "http", label: check.url };
  const done = (o) => ({ ...base, ms: Date.now() - t0, ...o });

  let server = null; let serverLog = "";
  try {
    if (check.start) {
      server = spawn(check.start, { shell: true, cwd: root, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: checkEnv({ CI: "1" }) });
      for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { serverLog = `${serverLog}${d}`.slice(-6000); });
    }
    const ready = await waitReady(check.ready_url || check.url, Number(check.ready_timeout_s) || 60, server);
    if (!ready.ok) return done({ status: "fail", detail: ready.reason, tail: tailOf(serverLog) });

    const res = await fetch(check.url, { signal: AbortSignal.timeout((check.timeout_s || 30) * 1000) });
    const body = await res.text();
    const a = check.assert || {};
    const problems = [];
    if (a.status != null ? res.status !== a.status : res.status >= 400 || res.status === 0) problems.push(`HTTP ${res.status}${a.status != null ? ` (expected ${a.status})` : ""}`);
    for (const s of asList(a.body_contains)) if (!body.includes(s)) problems.push(`body is missing "${s}"`);
    for (const s of asList(a.body_not_contains)) if (body.includes(s)) problems.push(`body contains forbidden "${s}"`);
    if (a.body_non_empty !== false && body.trim().length === 0) problems.push("response body is empty");
    for (const [h, want] of Object.entries(a.header_equals || {})) {
      const got = res.headers.get(h);
      if (!got || !got.toLowerCase().includes(String(want).toLowerCase())) problems.push(`header ${h} is "${got ?? "absent"}" (expected to include "${want}")`);
    }
    const evidence = { http_status: res.status, bytes: body.length, url: check.url };
    return problems.length
      ? done({ status: "fail", detail: problems.join("; "), evidence })
      : done({ status: "pass", detail: `HTTP ${res.status}, ${body.length} bytes`, evidence });
  } catch (e) {
    return done({ status: "fail", detail: `http check failed: ${String(e.message).split("\n")[0]}`, tail: tailOf(serverLog) });
  } finally {
    killTree(server);
  }
}

// ───────────────────────── json checks (path assertions on a command's JSON output) ─────────────────────────

/** "results[0].status", "summary.passed" — dot path with [n] array indexes; undefined when missing. */
function jsonGet(obj, dotPath) {
  let v = obj;
  for (const key of String(dotPath).split(".")) {
    const m = key.match(/^([^\][]*)((?:\[\d+\])*)$/);
    if (m?.[1]) {
      if (v == null || typeof v !== "object") return undefined;
      v = v[m[1]];
    }
    for (const idx of (m?.[2] ?? "").matchAll(/\[(\d+)\]/g)) {
      if (!Array.isArray(v)) return undefined;
      v = v[Number(idx[1])];
    }
  }
  return v;
}

function deepEq(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEq(x, b[i]));
  }
  if (a && b && typeof a === "object") {
    const ka = Object.keys(a).sort(); const kb = Object.keys(b).sort();
    if (ka.join() !== kb.join()) return false;
    return ka.every((k) => deepEq(a[k], b[k]));
  }
  return false;
}

function runJson(check, root) {
  const t0 = Date.now();
  const cwd = check.cwd ? path.resolve(root, check.cwd) : root;
  const r = spawnSync(check.run, {
    shell: true, cwd, encoding: "utf8", timeout: timeoutMs(check), maxBuffer: 32 * 1024 * 1024,
    env: checkEnv(),
  });
  const base = { id: check.id, type: "json", label: check.run, ms: Date.now() - t0 };
  if (r.error?.code === "ETIMEDOUT") return { ...base, status: "fail", detail: `timed out after ${check.timeout_s}s`, tail: tailOf(`${r.stdout}\n${r.stderr}`) };
  if (r.error) return { ...base, status: "fail", detail: `could not run: ${r.error.message}`, tail: "" };

  let parsed;
  try { parsed = JSON.parse((r.stdout ?? "").trim()); } catch {
    return { ...base, status: "fail", detail: "output is not valid JSON (the check's command must print JSON to stdout)", tail: tailOf(`${r.stdout}\n${r.stderr}`) };
  }
  const a = check.expect || {};
  // Fail closed on shape: a json check with no path proves nothing, and a path
  // jsonGet cannot parse would silently assert against the wrong node (an
  // unparseable segment is skipped) — a typo must fail, never pass by accident.
  if (!a.path) return { ...base, status: "fail", detail: "json check requires expect.path (a dot path into the JSON output, e.g. \"summary.passed\")" };
  if (!jsonPathOk(a.path)) return { ...base, status: "fail", detail: `expect.path "${a.path}" is malformed — each segment must be a name or name[0] (e.g. "results[0].id")` };
  const shown = (v) => { const s = JSON.stringify(v); return s === undefined ? String(v) : s.length > 120 ? `${s.slice(0, 117)}…` : s; };
  const value = jsonGet(parsed, a.path);
  const problems = [];
  if ("exists" in a && (a.exists ? value === undefined : value !== undefined)) problems.push(`path "${a.path}" ${a.exists ? "is missing" : "exists but must not"}`);
  if ("equals" in a && !deepEq(value, a.equals)) problems.push(`path "${a.path}" is ${shown(value)} (expected ${shown(a.equals)})`);
  if ("contains" in a) {
    const hit = typeof value === "string" ? value.includes(String(a.contains))
      : Array.isArray(value) ? value.some((x) => deepEq(x, a.contains)) : false;
    if (!hit) problems.push(`path "${a.path}" does not contain ${shown(a.contains)}`);
  }
  const num = Number(value);
  if ("gt" in a && !(num > a.gt)) problems.push(`path "${a.path}" is ${shown(value)} (expected > ${a.gt})`);
  if ("gte" in a && !(num >= a.gte)) problems.push(`path "${a.path}" is ${shown(value)} (expected ≥ ${a.gte})`);
  if ("lt" in a && !(num < a.lt)) problems.push(`path "${a.path}" is ${shown(value)} (expected < ${a.lt})`);
  if ("lte" in a && !(num <= a.lte)) problems.push(`path "${a.path}" is ${shown(value)} (expected ≤ ${a.lte})`);
  return problems.length
    ? { ...base, status: "fail", detail: problems.join("; "), tail: tailOf(r.stdout) }
    : { ...base, status: "pass", detail: `"${a.path}" = ${shown(value)}` };
}

// ───────────────────────── visual checks (parity against a baseline image) ─────────────────────────

/** E5: type "visual" — compare `current` against `baseline`, pass when the
 *  parity score is >= threshold. Scoring reuses visual-compare.mjs: the
 *  node-native PNG decoder first (no subprocess), python/Pillow as fallback.
 *  `update_baseline: true` accepts the current frame as the new baseline —
 *  the verdict for THIS run still compares against the old one. */
async function runVisual(check, root) {
  const t0 = Date.now();
  const base = { id: check.id, type: "visual", label: `${check.current} ≈ ${check.baseline}` };
  const done = (o) => ({ ...base, ms: Date.now() - t0, ...o });
  const baselineFile = path.resolve(root, check.baseline);
  const currentFile = path.resolve(root, check.current);
  if (!fs.existsSync(currentFile)) return done({ status: "fail", detail: `current frame not found: ${check.current} — produce the frame this check compares` });
  if (!fs.existsSync(baselineFile)) return done({ status: "fail", detail: `baseline image not found: ${check.baseline} — commit a baseline, or set update_baseline to accept the current frame` });

  let libs = null;
  try { libs = await importLib("visual-compare.mjs"); } catch { /* reported below */ }
  if (!libs) return done({ status: "unverifiable", detail: "visual-compare.mjs not found — set HARNESS_LIB to the directory that holds it" });
  const { scorePairNative, scoreImages, pngSize } = libs;
  const tolerance = Number(check.tolerance ?? 12);
  const threshold = Number(check.threshold ?? 95);

  let score = scorePairNative(currentFile, baselineFile, { tolerance });
  if (score === null) score = scoreImages({ path: currentFile }, { path: baselineFile }, { tolerance });
  if (score === null) return done({ status: "fail", detail: `cannot decode ${check.current} or ${check.baseline} as PNG (node decoder and Pillow both failed)` });

  // A frame whose size no longer matches the baseline is a layout regression
  // even when the shared top-left area is identical — cap it below a normal gate
  // (same rule as visual-compare's degraded score).
  const da = pngSize(currentFile); const db = pngSize(baselineFile);
  const sizeDiff = Boolean(da && db && (da.width !== db.width || da.height !== db.height));
  if (sizeDiff) score = Math.min(score, 50);

  const evidence = { similarity: score, threshold, tolerance, baseline: check.baseline, current: check.current };
  if (check.update_baseline === true) {
    try {
      fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
      fs.copyFileSync(currentFile, baselineFile);
      evidence.baseline_updated = true;
    } catch { /* best-effort: the verdict stands either way */ }
  }
  const note = sizeDiff ? ` — size differs (${da.width}x${da.height} vs ${db.width}x${db.height})` : "";
  const updated = evidence.baseline_updated ? " — baseline updated from the current frame" : "";
  return score >= threshold
    ? done({ status: "pass", detail: `parity ${score}% meets threshold ${threshold}%${updated}`, evidence })
    : done({ status: "fail", detail: `parity ${score}% is below threshold ${threshold}%${note}${updated}`, evidence });
}

// ───────────────────────── orchestration ─────────────────────────

export async function verifyContract(contract, root, { only } = {}) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const checks = only?.length ? contract.checks.filter((c) => only.includes(c.id)) : contract.checks;
  const results = [];
  for (const c of checks) {
    const runOnce = () => c.type === "command" ? runCommand(c, root)
      : c.type === "file" ? runFile(c, root)
      : c.type === "http" ? runHttp(c, root)
      : c.type === "json" ? runJson(c, root)
      : c.type === "visual" ? runVisual(c, root)
      : runWeb(c, root);
    // D5: flaky-network retries. `retry: 2` = up to 2 extra attempts on FAIL
    // only (never on pass/unverifiable), backoff retry_delay_ms doubling.
    // Attempts are recorded on the result — a pass on attempt 3 says so.
    const maxRetries = Math.min(5, Math.max(0, Math.trunc(Number(c.retry) || 0)));
    let r = await runOnce();
    let attempts = 1;
    while (r.status === "fail" && attempts <= maxRetries) {
      await sleep(Math.min(5000, (Number(c.retry_delay_ms) || 200) * 2 ** (attempts - 1)));
      r = await runOnce();
      attempts += 1;
    }
    if (attempts > 1) {
      r.retries = attempts - 1;
      r.detail = `${r.detail} (attempt ${attempts} of ${maxRetries + 1})`;
    }
    // D6: a check may name the files an agent must read when it fails.
    // Existence is resolved here (root is known) so the persisted report —
    // latest.json, the ledger — stays truthful about what was on disk.
    const arts = (Array.isArray(c.artifacts) ? c.artifacts : c.artifacts != null ? [c.artifacts] : [])
      .filter((p) => typeof p === "string" && p.trim());
    if (arts.length) {
      r.artifacts = arts.map((p) => ({ path: p.trim(), exists: fs.existsSync(path.resolve(root, p.trim())) }));
    }
    // A trivial check that FAILS is the most diagnostic fact available: the
    // contract itself was hollow, so a pass here would have proved nothing.
    const weak = weakCheckWarning(c);
    if (weak && (r.status === "pass" || r.status === "fail")) r.warning = weak;
    results.push(r);
  }
  const verdict = results.some((r) => r.status === "fail") ? "DONE_FAIL"
    : results.some((r) => r.status === "unverifiable") ? "DONE_UNVERIFIABLE" : "DONE_PASS";
  return { verdict, results, startedAt, ms: Date.now() - t0 };
}

export function appendLedger(root, entry) {
  try {
    fs.mkdirSync(stateDir(root), { recursive: true });
    fs.appendFileSync(path.join(stateDir(root), "ledger.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  } catch { /* the ledger is best-effort and must never change a verdict */ }
}

export function saveLatest(root, report, extra = {}) {
  try {
    const dir = path.join(stateDir(root), "evidence");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "latest.json"), `${JSON.stringify({ ...extra, ...report }, null, 2)}\n`);
  } catch { /* best-effort */ }
}

/** Same failure again and again? Normalise numbers/timings so "took 3.2s" vs "3.4s" still matches. */
export function failureSignature(report) {
  const failing = report.results.filter((r) => r.status === "fail");
  const norm = failing.map((r) => `${r.id}|${r.detail}|${(r.tail || "").replace(/\d+(\.\d+)?/g, "#").slice(-300)}`).join("\n");
  return crypto.createHash("sha1").update(norm).digest("hex").slice(0, 12);
}

// ───────────────────────── diagnosis: deterministic, no model, no network ─────────────────────────
//
// A blocked agent needs the DECISIVE lines, not 40 lines of tail it has to re-read
// every attempt. Nothing here calls a model or the router: the harness runs on
// every Stop hook, so it must be fast and never depend on a service being up.

/** A line that says why the run failed, rather than what it was doing. */
const SIGNAL = /^\s*(?:>\s*)?(?:not ok \d|\w*Error\b|\w*Exception\b|AssertionError|FAIL(?:ED|URE)?\b|failing\b|SyntaxError|TypeError|ReferenceError|RangeError|error\[|panic:|fatal:|Error:|Cannot find module|Cannot read properties|is not defined|is not a function|command not found|No such file or directory|no matching manifest)/im;
/** A stack frame: `at fn (/abs/path/file.ts:12:34)`, `at file.ts:12:34`, `file.ts:12:34`. */
const FRAME = /^\s*(?:at\s+)?(?:(?:[\w$.<>[\]"']+)\s*\()?([^\s()]+\.(?:mjs|js|jsx|ts|tsx|cjs|py|rs|go|java|rb)):(\d+)(?::(\d+))\)?/;

/**
 * The ≤3 lines that actually decide the failure: the first error/assert, the line
 * right after it (the message body), and the first stack frame that names a file.
 * Empty when the output has no recognizable error — the caller then shows the tail.
 */
export function decisiveLines(text, limit = 3) {
  const lines = String(text ?? "").split(/\r?\n/);
  const firstSignal = lines.findIndex((l) => SIGNAL.test(l));
  const firstFrame = lines.findIndex((l) => FRAME.test(l));
  const picks = [...new Set([
    firstSignal,
    firstSignal >= 0 ? firstSignal + 1 : -1,
    firstFrame,
  ].filter((i) => typeof i === "number" && i >= 0 && i < lines.length))];
  return picks
    .slice(0, Math.max(1, Number(limit) || 3))
    .map((i) => (lines[i] || "").trim())
    .filter(Boolean);
}

/** First `file:line` in the output — where a model should look first. */
export function firstFrameSite(text) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(FRAME);
    if (m) return `${m[1]}:${m[2]}${m[3] ? `:${m[3]}` : ""}`;
  }
  const m = String(text ?? "").match(/([^\s()]+\.(?:mjs|js|jsx|ts|tsx|cjs|py|rs|go|java|rb)):(\d+)(?::(\d+))?/);
  return m ? `${m[1]}:${m[2]}${m[3] ? `:${m[3]}` : ""}` : null;
}

// Ordered: the first pattern that matches is the hypothesis. Confidence is the
// rule's strength, not a guess about the codebase — the message says so.
const CAUSE_RULES = [
  { re: /parity \d+% is below threshold/i, cause: "the current frame drifted from the visual baseline beyond the allowed tolerance", confidence: 0.8, next: "diff the current frame against the baseline; if the change is intended, re-baseline (update_baseline), otherwise fix whatever the render does differently" },
  { re: /timed out after/i, cause: "the check ran out of its time budget before finishing", confidence: 0.85, next: "raise this check's timeout_s, or make the command faster (cache, parallelism, narrower scope)" },
  { re: /could not run:|MODULE_NOT_FOUND|Cannot find module|command not found/i, cause: "a dependency or binary the check needs is not installed", confidence: 0.85, next: "run the project's install/build step first (npm ci / uv sync / cargo build), then re-verify" },
  { re: /the start command exited early/i, cause: "the server the check was told to start died during startup", confidence: 0.8, next: "run the start command yourself and read its startup error before touching the check" },
  { re: /was not reachable|ECONNREFUSED|EADDRINUSE/i, cause: "nothing was listening on the checked URL — the app never came up", confidence: 0.75, next: "start the app yourself and confirm the port answers before blaming the check" },
  { re: /not valid JSON/i, cause: "the check command did not print JSON to stdout", confidence: 0.9, next: "make the command print only JSON, or use a plain `run` check instead of type \"json\"" },
  { re: /HTTP 5\d\d/i, cause: "the server answered with a 5xx — the app crashed or errored on that request", confidence: 0.8, next: "read the server log in the tail, reproduce the request by hand, fix the handler" },
  { re: /HTTP 4\d\d/i, cause: "the server answered with a 4xx — wrong route, method, auth or payload", confidence: 0.7, next: "check the route, method and credentials against what the handler expects" },
  { re: /browser failed to launch|no browser driver/i, cause: "no browser driver is available for the web check", confidence: 0.95, next: "install one (npm i -D playwright && npx playwright install chromium), or set STEROIDS_DISABLE_BROWSER so this reports UNVERIFIABLE honestly" },
  { re: /blank page|no visible text/i, cause: "the page rendered but produced no visible text — a render error or an empty root", confidence: 0.65, next: "open the page yourself, read the browser console, check the root element actually mounts" },
  { re: /selector .* not found|page text is missing|body is missing/i, cause: "the rendered output does not contain the content the check asserts", confidence: 0.6, next: "diff what the page actually renders against the expected string; check for a build-time, routing or i18n difference" },
  { re: /does not exist|No such file or directory|ENOENT/i, cause: "the artifact the check reads was never produced", confidence: 0.8, next: "run the step that produces it and confirm where it writes, before re-verifying" },
  { re: /does not contain|output is missing|expect\.path/i, cause: "the check ran but its output did not match the declared expectation", confidence: 0.55, next: "compare expected vs actual in the detail above; the expectation may be wrong — if so, say so and ask the human instead of editing the contract" },
  { re: /exited \d+|by signal/i, cause: "the command failed with a non-zero exit", confidence: 0.45, next: "read the decisive line above and the file it names" },
];

/**
 * A hypothesis for one failing check, from its own detail + output.
 * Deterministic and offline: a Stop hook runs on every attempt and must never
 * depend on a router or an API being up. Returns null when nothing matches.
 */
export function likelyCause(result) {
  if (!result) return null;
  const source = `${result.detail ?? ""}\n${result.tail ?? ""}`;
  for (const rule of CAUSE_RULES) {
    if (!rule.re.test(source)) continue;
    const site = firstFrameSite(result.tail);
    return {
      cause: rule.cause,
      confidence: rule.confidence,
      next: site && /file|selector|dependency|module|server|render|route/i.test(rule.next)
        ? `${rule.next} — start at ${site}`
        : rule.next,
      site,
    };
  }
  return null;
}

const indent = (s) => s.split("\n").map((l) => `    ${l}`).join("\n");

/**
 * The message a blocked agent reads. It must answer the four questions it cannot
 * answer by re-reading its own scrollback: what failed, why, what changed since
 * last time, and the smallest next step. Every claim here comes from the report.
 */
export function renderFailure(report, { goal, attempt, max, repeats = 1, verifyCmd, tampered = false, prev = null } = {}) {
  const lines = [`STEROIDS: NOT done — independent verification failed${attempt ? ` (attempt ${attempt} of ${max})` : ""}. The harness ran every check itself; its evidence is below.`];
  if (goal) lines.push(`Goal: ${goal}`);
  if (tampered) lines.push("", "⚠ steroids.contract.json was changed after the human locked it. Restore the original contract (e.g. `git checkout -- steroids.contract.json`). Never edit or weaken the contract to make it pass.");
  // Explicit stage ladder: an agent must pass through the stages in order —
  // diagnose before touching anything, fix root cause only, change approach
  // when repeating, and nothing after the last block is a pass.
  const stage = !attempt ? null
    : attempt >= max ? "STAGE 4/4 LAST BLOCK — fix the root cause and re-verify now; after this the stop escalates to NOT_VERIFIED (visible, never DONE_PASS)."
    : repeats >= 3 || attempt >= max - 2 ? "STAGE 3/4 CHANGE APPROACH — repetition detected; new hypothesis required, do not retry the same fix."
    : attempt === 1 ? "STAGE 1/4 DIAGNOSE — read the decisive lines below before changing anything."
    : "STAGE 2/4 FIX + RE-VERIFY — change the root cause only, then run the verifier again.";
  if (stage) lines.push("", stage);
  const failed = report?.results.filter((r) => r.status === "fail") ?? [];
  const passed = report?.results.filter((r) => r.status === "pass") ?? [];
  const unchecked = report?.results.filter((r) => r.status === "unverifiable") ?? [];

  // What changed since the previous attempt. Without this a blocked agent cannot
  // tell "my fix worked but broke something else" from "nothing moved at all".
  if (prev && (prev.failing?.length || prev.checks)) {
    const was = new Set(prev.failing || []);
    const now = new Set(failed.map((r) => r.id));
    const fixed = [...was].filter((id) => !now.has(id));
    const broken = failed.filter((r) => !was.has(r.id) && prev.checks?.[r.id] === "pass").map((r) => r.id);
    const still = failed.filter((r) => was.has(r.id)).map((r) => r.id);
    const parts = [
      fixed.length ? `fixed: ${fixed.join(", ")}` : "",
      broken.length ? `newly broken: ${broken.join(", ")}` : "",
      still.length ? `still failing: ${still.join(", ")}` : "",
    ].filter(Boolean);
    if (parts.length) lines.push("", `Since the previous attempt: ${parts.join(" · ")}.`);
  }

  if (failed.length) lines.push("", "FAILED:");
  for (const r of failed) {
    const cause = likelyCause(r);
    lines.push(`  ✗ ${r.id} — ${r.label}`, `    ${r.detail}`);
    if (r.evidence?.http_status != null) lines.push(`    server answered HTTP ${r.evidence.http_status} with ${r.evidence.bytes} bytes`);
    if (r.evidence?.file) lines.push(`    evidence: ${r.evidence.file}${r.evidence.sha256 ? ` (sha256 ${r.evidence.sha256.slice(0, 12)})` : ""}`);
    if (r.type === "visual" && r.evidence?.current) lines.push(`    compare: ${r.evidence.current} vs baseline ${r.evidence.baseline} — parity ${r.evidence.similarity}% (threshold ${r.evidence.threshold}%, tolerance ${r.evidence.tolerance}/255)${r.evidence.baseline_updated ? " — baseline updated from the current frame" : ""}`);
    // D6: the files this check names for the agent to read next.
    const arts = r.artifacts ?? [];
    if (arts.length) {
      const shown = (a) => (typeof a === "string" ? a : a.path);
      const present = arts.filter((a) => typeof a === "string" || a.exists !== false).map(shown);
      const missing = arts.filter((a) => typeof a !== "string" && a.exists === false).map(shown);
      if (present.length) lines.push(`    artifacts to read next: ${present.join(", ")}`);
      if (missing.length) lines.push(`    missing artifacts: ${missing.join(", ")}`);
    }
    if (r.retries) lines.push(`    tried ${r.retries + 1} time(s) — still failing`);
    if (r.warning) lines.push(`    ⚠ ${r.warning} — and it still failed`);
    const decisive = decisiveLines(r.tail);
    if (decisive.length) {
      for (const l of decisive) lines.push(`    > ${l}`);
      if (String(r.tail ?? "").split("\n").length > decisive.length) lines.push(`    (further output: run the check yourself)`);
    } else if (r.tail) lines.push(indent(r.tail));
    if (cause) lines.push(`    likely cause (${Math.round(cause.confidence * 100)}%): ${cause.cause}`, `    next step: ${cause.next}`);
  }
  if (passed.length) lines.push("", `PASSING: ${passed.map((r) => r.id).join(", ")}`);
  if (unchecked.length) lines.push("", `UNVERIFIED (not a pass): ${unchecked.map((r) => `${r.id} — ${r.detail}`).join("; ")}`);
  const weak = passed.filter((r) => r.warning);
  if (weak.length) lines.push("", `WEAK CHECKS (passing, but they prove almost nothing): ${weak.map((r) => r.id).join(", ")} — strengthen them before claiming done.`);
  if (repeats >= 3) lines.push("", `This exact failure has now happened ${repeats} times in a row. Do NOT retry the same fix. Re-read the error, form a different hypothesis, and change approach. If you are genuinely blocked, say so plainly instead of claiming success.`);
  lines.push("", "Fix the root cause, then run the verifier yourself and only finish once it prints DONE_PASS:");
  if (verifyCmd) lines.push(`  ${verifyCmd}`);
  return lines.join("\n");
}

export function renderSummary(report) {
  return report.results.map((r) => `${r.status === "pass" ? "✓" : r.status === "fail" ? "✗" : "?"} ${r.id}  ${r.detail}  (${r.ms}ms)${r.warning ? `\n  ⚠ ${r.warning}` : ""}`).join("\n");
}
