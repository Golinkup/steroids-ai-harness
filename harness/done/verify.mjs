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
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { stateDir } from "./contract.mjs";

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
    shell: true, cwd, encoding: "utf8", timeout: check.timeout_s * 1000, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, CI: process.env.CI ?? "1", STEROIDS_VERIFY: "1" },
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
      server = spawn(check.start, { shell: true, cwd: root, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", STEROIDS_VERIFY: "1" } });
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
    for (const sel of asList(a.selector)) if (!(await page.$(sel))) problems.push(`selector ${sel} not found`);
    if (a.no_console_errors && consoleErrors.length) problems.push(`${consoleErrors.length} console error(s): ${consoleErrors[0].slice(0, 160)}`);

    const dir = path.join(stateDir(root), "evidence");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${check.id}-${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: check.full_page !== false });
    const evidence = { file: path.relative(root, file), sha256: sha256File(file), bytes: fs.statSync(file).size, http_status: status, text_chars: text.trim().length };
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
      server = spawn(check.start, { shell: true, cwd: root, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", STEROIDS_VERIFY: "1" } });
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
    shell: true, cwd, encoding: "utf8", timeout: check.timeout_s * 1000, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, CI: process.env.CI ?? "1", STEROIDS_VERIFY: "1" },
  });
  const base = { id: check.id, type: "json", label: check.run, ms: Date.now() - t0 };
  if (r.error?.code === "ETIMEDOUT") return { ...base, status: "fail", detail: `timed out after ${check.timeout_s}s`, tail: tailOf(`${r.stdout}\n${r.stderr}`) };
  if (r.error) return { ...base, status: "fail", detail: `could not run: ${r.error.message}`, tail: "" };

  let parsed;
  try { parsed = JSON.parse((r.stdout ?? "").trim()); } catch {
    return { ...base, status: "fail", detail: "output is not valid JSON (the check's command must print JSON to stdout)", tail: tailOf(`${r.stdout}\n${r.stderr}`) };
  }
  const a = check.expect || {};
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
    const weak = weakCheckWarning(c);
    if (weak && r.status === "pass") r.warning = weak;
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

const indent = (s) => s.split("\n").map((l) => `    ${l}`).join("\n");

/** The message the agent reads when it is told it isn't done. Specific, actionable, hard to misread. */
export function renderFailure(report, { goal, attempt, max, repeats = 1, verifyCmd, tampered = false } = {}) {
  const lines = [`STEROIDS: you are NOT done. Independent verification failed${attempt ? ` (attempt ${attempt} of ${max})` : ""}.`];
  if (goal) lines.push(`Goal: ${goal}`);
  if (tampered) lines.push("", "⚠ steroids.contract.json was changed after the human locked it. Restore the original contract (e.g. `git checkout -- steroids.contract.json`). Never edit or weaken the contract to make it pass.");
  const failed = report?.results.filter((r) => r.status === "fail") ?? [];
  const passed = report?.results.filter((r) => r.status === "pass") ?? [];
  if (failed.length) lines.push("", "FAILED:");
  for (const r of failed) {
    lines.push(`  ✗ ${r.id} — ${r.label}`, `    ${r.detail}`);
    if (r.tail) lines.push(indent(r.tail));
    if (r.evidence) lines.push(`    screenshot: ${r.evidence.file}`);
  }
  if (passed.length) lines.push("", `PASSING: ${passed.map((r) => r.id).join(", ")}`);
  const weak = passed.filter((r) => r.warning);
  if (weak.length) lines.push("", `WEAK CHECKS (passing, but they prove almost nothing): ${weak.map((r) => r.id).join(", ")} — strengthen them before claiming done.`);
  if (repeats >= 3) lines.push("", `This exact failure has now happened ${repeats} times in a row. Do NOT retry the same fix. Re-read the error, form a different hypothesis, and change approach. If you are genuinely blocked, say so plainly instead of claiming success.`);
  lines.push("", "Do not stop yet. Fix the root cause, then run the verifier yourself and only finish once it prints DONE_PASS:");
  if (verifyCmd) lines.push(`  ${verifyCmd}`);
  return lines.join("\n");
}

export function renderSummary(report) {
  return report.results.map((r) => `${r.status === "pass" ? "✓" : r.status === "fail" ? "✗" : "?"} ${r.id}  ${r.detail}  (${r.ms}ms)${r.warning ? `\n  ⚠ ${r.warning}` : ""}`).join("\n");
}
