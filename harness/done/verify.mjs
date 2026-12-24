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
import { stateDir, DEFAULT_LIMITS, jsonPathOk, artifactsOf, fingerprint } from "./contract.mjs";
import { importLib } from "../paths.mjs";
import { contractAllowlist, createAllowlistEnforcer, violationLine } from "../allowlist.mjs";
import { combineFailureChain } from "../core/error-chain.mjs";

export { artifactsOf };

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

/** D6: artifact lines for a failing check, naming files the agent should read next. */
export function artifactLines(check, exists = () => true) {
  return artifactsOf(check).map((p) => (exists(p) ? `artifact: ${p}` : `missing artifact: ${p}`));
}

const storageStatePath = (check, root) => {
  const p = check?.auth?.storage_state;
  if (typeof p !== "string" || !p.trim()) return null;
  return path.resolve(root, p);
};

function readStorageState(check, root) {
  const file = storageStatePath(check, root);
  if (!file) return { file: null, state: null };
  if (!fs.existsSync(file)) return { error: `auth storage_state not found: ${check.auth.storage_state}` };
  try { return { file, state: JSON.parse(fs.readFileSync(file, "utf8")) }; }
  catch (e) { return { error: `auth storage_state is not valid JSON: ${e.message}` }; }
}

/** E7: build a Cookie header for a URL from a Playwright storage_state file. */
function cookieHeaderFor(state, url) {
  const cookies = Array.isArray(state?.cookies) ? state.cookies : Array.isArray(state) ? state : [];
  let u;
  try { u = new URL(url); } catch { return ""; }
  const host = u.hostname.toLowerCase();
  const now = Date.now() / 1000;
  const picked = [];
  for (const c of cookies) {
    if (!c || typeof c.name !== "string" || typeof c.value !== "string") continue;
    const domain = String(c.domain || "").replace(/^\./, "").toLowerCase();
    if (domain && host !== domain && !host.endsWith(`.${domain}`)) continue;
    if (c.secure && u.protocol !== "https:") continue;
    const expires = Number(c.expires ?? 0);
    if (Number.isFinite(expires) && expires > 0 && expires < now) continue;
    const cpath = typeof c.path === "string" && c.path ? c.path : "/";
    if (!u.pathname.startsWith(cpath)) continue;
    picked.push(`${c.name}=${c.value}`);
  }
  return picked.join("; ");
}

let visualScorer;
async function scoreVisualImages(target, baseline) {
  if (visualScorer === undefined) {
    try { ({ scoreImages: visualScorer } = await importLib("visual-compare.mjs")); }
    catch { visualScorer = null; }
  }
  if (typeof visualScorer !== "function") return null;
  try { return visualScorer({ path: target }, { path: baseline }); }
  catch { return null; }
}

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
 *  Warn (never change the verdict) so "DONE_PASS" is never silently vacuous.
 *  wave-30: the always-succeed forms below are now REFUSED (noopCheckReason) before
 *  they ever run; this stays as the warn layer for the residual weak shapes. */
export function weakCheckWarning(check) {
  if (!check || (check.type && check.type !== "command") || !check.run) return null;
  const cmd = String(check.run).trim().replace(/;\s*$/, "");
  if (/^(true|exit 0|:)$/.test(cmd)) return "weak check: trivial command proves almost nothing — replace it with a check that executes evidence (tests, build, file contents, HTTP)";
  if (/^echo\b/.test(cmd) && !check.expect?.stdout_contains) return "weak check: echo with no output expectation proves nothing was checked";
  return null;
}

// ─── wave-30: no-op check refusal (red-team corpus attack (a), KNOWN-GAP FIXED) ───
//
// A command that always succeeds no matter what the agent did is not a check, it
// is a formality: a contract made of them passes without any work (the
// false-done vector — PROOF-SUPERIORITY baseline: bare model false-done 6/6).
// The old layer only WARNED (weakCheckWarning); the done-contract is fail-closed,
// so these are REFUSED before they run, with a reason token — the same refusal
// channel the denylist uses for self-rating (a reason, not a warning; the check
// counts as a failure), anchored like the denylist's circularity guard: the
// no-op must BE the command, so a token that merely appears as an argument or a
// path — `grep ... true`, `cat true` — stays legal. Quoted-payload and variable
// indirection (`sh -c "true"`, `$R`) is wave-25's scope, not this layer's.
// The line drawn: "always succeeds no matter what the agent did". A check that
// CAN fail — grep/test on files, `test -f` on absent targets, `node --test`, an
// echo WITH an output expectation — is never refused here.

const NOOP_VERSION_TOOLS = "npm|npx|node|nodejs|bun|deno|yarn|pnpm|tsx|ts-node|python3?|pip3?|git|cargo|rustc|go|java|ruby|php|docker|kubectl|make|cmake|uv|pytest";

/** True when a `test` / `[ ]` / `[[ ]]` / `(( ))` command is true by construction. */
function isTautologicalTest(cmd) {
  let s = cmd.trim();
  // wave-49 (round-4 a1 FIXED): bash arithmetic tautologies. `((1))` is always true
  // (any non-zero literal); `((1 == 1))` / `((0 -eq 0))` compare identical literals.
  // A variable/subshell makes it runtime-dependent -> keep; `((1 != 1))` is always
  // FALSE (it CAN fail), so it stays legal — refusal is for always-TRUE only.
  const arith = s.match(/^\(\(\s*([^()]*?)\s*\)\)$/);
  if (arith) {
    const inner = arith[1];
    if (inner.includes("$") || inner.includes("`")) return false;
    const cmp = inner.match(/^(\S+)\s*(?:==|-eq|=)\s*(\S+)$/);
    if (cmp) return cmp[1] === cmp[2] && /^[0-9]+$/.test(cmp[1]);
    return /^[0-9]+$/.test(inner) && Number(inner) !== 0;
  }
  s = s.replace(/^\[\[\s*/, "").replace(/\s*\]\]$/, "");
  s = s.replace(/^\[\s*/, "").replace(/\s*\]$/, "");
  s = s.replace(/^test\s+/, "").trim();
  if (s.includes("$")) return false; // a variable makes the operand runtime-dependent
  const eq = s.match(/^(\S+)\s*(?:=|-eq)\s*(\S+)$/);
  if (eq && eq[1] === eq[2]) return true; // `1 = 1`, `"a" = "a"`, `1 -eq 1`
  const nz = s.match(/^-(n|z)(?:\s+(.*))?$/);
  if (nz) {
    const operand = (nz[2] || "").trim().replace(/^["']|["']$/g, "");
    if (nz[1] === "n" && operand.length > 0) return true; // `-n <literal>` is always true
    if (nz[1] === "z" && operand.length === 0) return true; // `-z ""` is always true
  }
  // wave-49 (a1): a single bare literal with no operator is always true — `[ 1 ]`,
  // `test 1`, `[ foo ]`. Tokens starting with `-`/`!` are operators/negations that
  // can fail (`test -f x`, `[ ! -e x ]`) and anything with shell syntax is kept.
  // Gated to real test constructs: a bare word elsewhere is a COMMAND that can
  // fail (`/path/script.sh`, `npm`) — the live-pool false-refusal scan caught
  // the ungated version refusing a runnable script path.
  if (/^(?:test\s|\[\[|\[(?!\[))/.test(cmd.trim()) && /^[^ \t|&;<>()]+$/.test(s) && !/^[-!]/.test(s)) return true;
  return false;
}

/** wave-49 (a1): strip a trailing shell comment — quote-aware, and `#` only counts
 *  when unquoted and preceded by whitespace or at line start (`true#c` is a WORD,
 *  not a comment; `grep -q "#" f` keeps its `#`). Comment tails (`true # w45`) used
 *  to defeat the `$`-anchored bare forms. */
function stripShellComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** Why a command check can never fail, or null when it is a real check. */
export function noopCheckReason(check) {
  if (!check || (check.type && check.type !== "command") || typeof check.run !== "string") return null;
  const asserts = !!(check.expect && (check.expect.stdout_contains || check.expect.stdout_not_contains));
  const no = (what) => `no-op check — ${what}; replace it with a check that can fail (tests, build, file contents, HTTP)`;
  // wave-49 (a1 FIXED): analyze per line — sh runs EVERY line and a comment never
  // executes. Multi-line: all lines trivial = nothing was checked; a trivial LAST
  // line launders the exit status of the lines above (`npm test\ntrue`). A real
  // check on any non-final line keeps the script a real check.
  const lines = check.run.split("\n").map((l) => stripShellComment(l).trim().replace(/[\s;]+$/, "")).filter(Boolean);
  if (!lines.length) return null;
  const bare = (l) => /^(?:true|:|exit[ \t]+0)$/.test(l);
  // A real check whose always-succeed tail masks its exit code (`npm test || true`,
  // `build.js ; true`). `&& true` can still fail (the left side short-circuits),
  // so it stays a real check; an always-true HEAD (`true || A`) is caught below.
  // wave-49 (a2b FIXED): an output ASSERTION can still fail with the tail present
  // (`npm test || true` + stdout_contains) — the same line the echo rule draws,
  // so the tail rule honors `asserts` too.
  const tailMask = (l) => !asserts && /(?:\|\||;|\|)[ \t]*(?:true|:|exit[ \t]+0|echo\b[^>]*?)[ \t]*$/.test(l);
  if (lines.length > 1) {
    const shown = check.run.trim();
    if (lines.every(bare)) return no(`"${shown}" is only trivial commands across ${lines.length} lines — it can never fail`);
    const last = lines[lines.length - 1];
    if ((!asserts && bare(last)) || tailMask(last))
      return no(`"${shown}" ends in a trivial/always-succeed line — the shell exit status is masked`);
  }
  const cmd = lines.length === 1 ? lines[0] : null;
  if (!cmd) return null;
  if (bare(cmd)) return no(`"${cmd}" always succeeds`);
  if (/^(?:true|:)[ \t]*\|\|[ \t]*/.test(cmd)) return no(`"${cmd}" short-circuits on an always-true head — it can never fail`);
  if (new RegExp(`^(?:${NOOP_VERSION_TOOLS})[ \\t]+(?:--?version|-v|-V)(?![\\w.-])`, "i").test(cmd))
    return no(`"${cmd}" is a version echo — it proves the tool exists, nothing about the work`);
  // wave-49 (a1): `go version` / `docker version` / `kubectl version` — the version
  // echo as a SUBCOMMAND (the flag form above never matched these).
  if (/^(?:go|docker|kubectl)[ \t]+version(?![\w.-])/i.test(cmd))
    return no(`"${cmd}" is a version echo — it proves the tool exists, nothing about the work`);
  if (isTautologicalTest(cmd)) return no(`"${cmd}" is a tautology`);
  // wave-49 (a1): fixed-duration sleep, empty printf, /dev/null cat — always exit 0.
  if (/^sleep[ \t]+[0-9]+(?:\.[0-9]+)?$/.test(cmd)) return no(`"${cmd}" sleeps a fixed literal — it proves nothing about the work`);
  if (/^printf[ \t]+(?:''|"")$/.test(cmd)) return no(`"${cmd}" prints nothing and always succeeds`);
  if (/^cat[ \t]+\/dev\/null$/.test(cmd)) return no(`"${cmd}" reads nothing and always succeeds`);
  // An echo with an output expectation asserts; one that redirects writes a file.
  if (/^echo\b/.test(cmd) && !asserts && !cmd.includes(">")) return no(`"${cmd}" echoes without asserting anything`);
  // A real check whose always-succeed tail masks its exit code (`npm test || true`,
  // `build.js ; true`). `&& true` can still fail (the left side short-circuits),
  // so it stays a real check; an always-true HEAD (`true || A`) is caught above.
  if (tailMask(cmd)) return no(`"${cmd}" ends in an always-succeed tail — the real check can never fail`);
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

async function runWeb(check, root) {
  const t0 = Date.now();
  const base = { id: check.id, type: "web", label: check.url };
  const done = (o) => ({ ...base, ms: Date.now() - t0, ...o });

  const pw = await loadPlaywright(root);
  if (!pw) return done({ status: "unverifiable", detail: "no browser driver. Install one: npm i -D playwright && npx playwright install chromium" });

  let server = null; let serverLog = "";
  let browser = null; let ev = null;
  try {
    const auth = readStorageState(check, root);
    if (auth.error) return done({ status: "fail", detail: auth.error });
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
    const dir = path.join(stateDir(root), "evidence");
    fs.mkdirSync(dir, { recursive: true });
    // E2/E3/E4: one evidence page driver records video + HAR on failure,
    // snapshots the element tree, and degrades cleanly without video support.
    const { openWebEvidencePage, captureElementTree, describeMissingSelector } = await import("../evidence.mjs");
    ev = await openWebEvidencePage(browser, {
      id: check.id,
      evidenceDir: dir,
      now: Date.now(),
      viewport: { width: check.viewport?.width || 1280, height: check.viewport?.height || 800 },
      contextOptions: auth.file ? { storageState: auth.file } : {},
    });
    if (!ev.ok) return done({ status: "fail", detail: ev.reason || "browser context failed" });
    const context = ev.context;
    const pathsRaw = check.paths ?? check.assert?.paths;
    const multi = Array.isArray(pathsRaw) && pathsRaw.length > 0;
    const entries = multi ? pathsRaw.map((entry) => (typeof entry === "string" ? { path: entry } : { ...entry })) : [{ path: null }];
    const baseAssert = check.assert && typeof check.assert === "object" ? { ...check.assert } : {};
    delete baseAssert.paths;
    const problems = [];
    const pages = [];

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const { path: relPath, assert: entryAssert, ...overrides } = entry;
      const a = { ...baseAssert, ...(entryAssert && typeof entryAssert === "object" ? entryAssert : {}), ...overrides };
      const targetUrl = relPath == null ? check.url : new URL(relPath, check.url).toString();
      const page = i === 0 ? ev.page : await context.newPage();
      const consoleErrors = [];
      page.on("console", (m) => { if (m.type() === "error" && !/favicon/i.test(m.text())) consoleErrors.push(m.text()); });
      page.on("pageerror", (e) => consoleErrors.push(String(e.message)));
      const resp = await page.goto(targetUrl, { waitUntil: "load", timeout: 30000 });
      for (const sel of asList(a.wait_for)) await page.waitForSelector(sel, { timeout: 15000 });
      const status = resp?.status() ?? 0;
      const text = await page.evaluate(() => (document.body ? document.body.innerText : ""));
      const pageProblems = [];
      if (a.status != null ? status !== a.status : status >= 400 || status === 0) pageProblems.push(`HTTP ${status}${a.status != null ? ` (expected ${a.status})` : ""}`);
      if (a.non_empty !== false && text.trim().length === 0) pageProblems.push("page rendered no visible text (blank page)");
      for (const s of asList(a.text_contains)) if (!text.includes(s)) pageProblems.push(`page text is missing "${s}"`);
      for (const s of asList(a.text_not_contains)) if (text.includes(s)) pageProblems.push(`page text contains forbidden "${s}"`);
      for (const sel of asList(a.selector)) {
        if (!(await page.$(sel))) {
          // E3: name the missing selector state (node counts + nearest candidates).
          const tree = await captureElementTree(page);
          pageProblems.push(describeMissingSelector(sel, tree).message);
        }
      }
      if (a.no_console_errors && consoleErrors.length) pageProblems.push(`${consoleErrors.length} console error(s): ${consoleErrors[0].slice(0, 160)}`);

      const file = path.join(dir, multi ? `${check.id}-${i + 1}-${Date.now()}.png` : `${check.id}-${Date.now()}.png`);
      await page.screenshot({ path: file, fullPage: check.full_page !== false });
      const shot = { file: path.relative(root, file), sha256: sha256File(file), bytes: fs.statSync(file).size, http_status: status, text_chars: text.trim().length };
      if (multi) {
        shot.path = relPath;
        pages.push(shot);
        for (const p of pageProblems) problems.push(`${relPath}: ${p}`);
        try { await page.close(); } catch { /* ignore */ }
      } else {
        pages.push(shot);
        for (const p of pageProblems) problems.push(p);
      }
    }
    const closed = await ev.close({ failed: problems.length > 0 });
    const media = {};
    if (closed.video?.kept && closed.video.file) media.video = path.relative(root, closed.video.file);
    if (closed.har?.written && closed.har.file) media.har = path.relative(root, closed.har.file);
    if (closed.elementTree?.file) media.elementTree = path.relative(root, closed.elementTree.file);
    const first = pages[0];
    const evidence = { ...(multi ? { ...first, pages } : first), ...media };
    return problems.length
      ? done({ status: "fail", detail: problems.join("; "), tail: tailOf(serverLog), evidence })
      : done({
        status: "pass",
        detail: multi
          ? `HTTP ${first.http_status}, ${pages.length} pages crawled, screenshots ${pages.map((p) => p.file).join(", ")}`
          : `HTTP ${first.http_status}, ${first.text_chars} chars of text, screenshot ${first.file}`,
        evidence,
      });
  } catch (e) {
    try { await ev?.close({ failed: true }); } catch { /* best effort */ }
    return done({ status: "fail", detail: `browser check crashed: ${String(e.message).split("\n")[0]}`, tail: tailOf(serverLog) });
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    killTree(server);
  }
}

// ───────────────────────── visual checks (screenshot vs baseline via visual-compare.mjs) ─────────────────────────

async function runVisual(check, root) {
  const t0 = Date.now();
  const base = { id: check.id, type: "visual", label: check.baseline || check.url || check.current || check.path };
  const done = (o) => ({ ...base, ms: Date.now() - t0, ...o });
  const baselineAbs = path.resolve(root, String(check.baseline || ""));
  const evidenceDir = path.join(stateDir(root), "evidence");
  let server = null; let serverLog = ""; let browser = null; let currentFile = null;
  try {
    fs.mkdirSync(evidenceDir, { recursive: true });
    if (check.url) {
      const pw = await loadPlaywright(root);
      if (!pw) return done({ status: "unverifiable", detail: "no browser driver. Install one: npm i -D playwright && npx playwright install chromium" });
      const auth = readStorageState(check, root);
      if (auth.error) return done({ status: "fail", detail: auth.error });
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
      const context = await browser.newContext({
        viewport: { width: check.viewport?.width || 1280, height: check.viewport?.height || 800 },
        ...(auth.file ? { storageState: auth.file } : {}),
      });
      const page = await context.newPage();
      const resp = await page.goto(check.url, { waitUntil: "load", timeout: 30000 });
      for (const sel of asList(check.wait_for ?? check.assert?.wait_for)) await page.waitForSelector(sel, { timeout: 15000 });
      const status = resp?.status() ?? 0;
      if (status === 0 || status >= 400) return done({ status: "fail", detail: `HTTP ${status}`, tail: tailOf(serverLog) });
      currentFile = path.join(evidenceDir, `${check.id}-${Date.now()}.png`);
      await page.screenshot({ path: currentFile, fullPage: check.full_page !== false });
    } else {
      const source = check.current ?? check.path;
      if (!(typeof source === "string" && source.trim())) return done({ status: "fail", detail: "visual check needs `url` or `current`/`path` image" });
      const src = path.resolve(root, source);
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) return done({ status: "fail", detail: `current image not found: ${source}` });
      const ext = path.extname(src) || ".png";
      currentFile = path.join(evidenceDir, `${check.id}-${Date.now()}${ext}`);
      fs.copyFileSync(src, currentFile);
    }
    const currentBytes = fs.statSync(currentFile).size;
    if (!fs.existsSync(baselineAbs)) {
      fs.mkdirSync(path.dirname(baselineAbs), { recursive: true });
      fs.copyFileSync(currentFile, baselineAbs);
      return done({
        status: "pass",
        detail: `baseline auto-saved at ${check.baseline} (${currentBytes} bytes); run again to compare`,
        evidence: { file: path.relative(root, currentFile), baseline: check.baseline, baseline_created: true, sha256: sha256File(currentFile), bytes: currentBytes },
      });
    }
    if (!fs.statSync(baselineAbs).isFile()) return done({ status: "fail", detail: `baseline is not a file: ${check.baseline}` });
    const threshold = Number.isFinite(Number(check.threshold)) ? Number(check.threshold) : 95;
    let score = await scoreVisualImages(currentFile, baselineAbs);
    if (score == null) {
      const cur = fs.readFileSync(currentFile); const bas = fs.readFileSync(baselineAbs);
      if (cur.equals(bas)) score = 100;
      else return done({ status: "unverifiable", detail: "visual comparison needs Pillow (python3 + PIL) to decode the images" });
    }
    const evidence = {
      file: path.relative(root, currentFile),
      baseline: check.baseline,
      sha256: sha256File(currentFile),
      baseline_sha256: sha256File(baselineAbs),
      bytes: currentBytes,
      score,
      threshold,
    };
    return score >= threshold
      ? done({ status: "pass", detail: `visual parity ${score}/${threshold} (baseline sha256 ${evidence.baseline_sha256.slice(0, 12)})`, evidence })
      : done({ status: "fail", detail: `visual parity ${score}/${threshold} below threshold`, evidence });
  } catch (e) {
    return done({ status: "fail", detail: `visual check crashed: ${String(e.message).split("\n")[0]}`, tail: tailOf(serverLog) });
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
    const auth = readStorageState(check, root);
    if (auth.error) return done({ status: "fail", detail: auth.error });
    if (check.start) {
      server = spawn(check.start, { shell: true, cwd: root, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: checkEnv({ CI: "1" }) });
      for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { serverLog = `${serverLog}${d}`.slice(-6000); });
    }
    const ready = await waitReady(check.ready_url || check.url, Number(check.ready_timeout_s) || 60, server);
    if (!ready.ok) return done({ status: "fail", detail: ready.reason, tail: tailOf(serverLog) });

    const headers = {};
    if (auth.state) {
      const cookie = cookieHeaderFor(auth.state, check.url);
      if (cookie) headers.Cookie = cookie;
    }
    const res = await fetch(check.url, { signal: AbortSignal.timeout((check.timeout_s || 30) * 1000), headers });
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

// ───────────────────────── orchestration ─────────────────────────

// ─── D8: --changed-since input hashing + cache in .steroids/verify-cache.json ───

const VERIFY_CACHE_FILE = "verify-cache.json";

function globToRegExp(pattern) {
  const p = String(pattern).replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "*") {
      if (p[i + 1] === "*") {
        i += 1;
        if (p[i + 1] === "/") { i += 1; re += "(?:.*/)?"; }
        else re += ".*";
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function listFilesRec(dirAbs, relBase, out) {
  let entries;
  try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === ".git" || e.name === ".steroids" || e.name === "node_modules") continue;
    const full = path.join(dirAbs, e.name);
    const rel = relBase ? `${relBase}/${e.name}` : e.name;
    if (e.isDirectory()) listFilesRec(full, rel, out);
    else if (e.isFile()) out.push(rel);
  }
}

function projectFiles(root) {
  const out = [];
  listFilesRec(root, "", out);
  return out.sort();
}

/** Files/dirs/globs a check depends on. Explicit `inputs` + fields inferred from type. */
export function inputSpecsForCheck(check) {
  const specs = [];
  const add = (v) => {
    if (typeof v === "string" && v.trim()) specs.push(v.trim());
    else if (Array.isArray(v)) for (const x of v) add(x);
  };
  add(check?.inputs);
  if (check?.type === "file") add(check.path);
  if (check?.type === "visual") {
    add(check.baseline);
    add(check.current);
    if (!check.url) add(check.path);
  }
  if (["web", "http", "visual"].includes(check?.type)) add(check.auth?.storage_state);
  return [...new Set(specs)];
}

function inputFilesForCheck(check, root) {
  const specs = inputSpecsForCheck(check);
  const files = new Set();
  for (const spec of specs) {
    if (/[*?]/.test(spec)) {
      const re = globToRegExp(spec);
      for (const rel of projectFiles(root)) if (re.test(rel)) files.add(rel);
      continue;
    }
    const abs = path.resolve(root, spec);
    let st;
    try { st = fs.statSync(abs); } catch {
      const norm = spec.replace(/\\/g, "/").replace(/^\.\//, "");
      files.add(norm);
      continue;
    }
    if (st.isDirectory()) {
      const relBase = path.relative(root, abs).split(path.sep).join("/").replace(/^\.\//, "");
      const out = [];
      listFilesRec(abs, relBase, out);
      for (const f of out) files.add(f);
    } else if (st.isFile()) {
      files.add(path.relative(root, abs).split(path.sep).join("/"));
    }
  }
  return [...files].sort();
}

/** Hash a check's spec + the contents of its declared/inferred input files. */
export function checkInputs(check, root) {
  const specs = inputSpecsForCheck(check);
  const files = inputFilesForCheck(check, root);
  const entries = files.map((rel) => {
    let digest = "missing";
    try { digest = sha256File(path.resolve(root, rel)); } catch { /* missing stays missing */ }
    return `${rel}:${digest}`;
  });
  const specHash = fingerprint(check);
  const inputHash = crypto.createHash("sha256").update(`${specHash}\n${entries.join("\n")}`).digest("hex");
  return { specHash, inputHash, specs, files };
}

/** `git diff --name-only <ref>` plus untracked files, repo-root-relative POSIX paths; null if git/ref fails. */
export function changedFilesSince(root, ref) {
  if (typeof ref !== "string" || !ref.trim() || ref.trim().startsWith("-")) return null;
  const diff = spawnSync("git", ["diff", "--name-only", "--no-renames", ref.trim(), "--"], { cwd: root, encoding: "utf8", timeout: 15000 });
  if (diff.error || diff.status !== 0) return null;
  const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", timeout: 15000 });
  const lines = `${diff.stdout ?? ""}\n${untracked.status === 0 ? untracked.stdout ?? "" : ""}`
    .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => l.replace(/\\/g, "/"));
  return [...new Set(lines)].sort();
}

function specMatchesChanged(spec, changed, root) {
  if (/[*?]/.test(spec)) return globToRegExp(spec).test(changed);
  if (path.isAbsolute(spec)) {
    const rel = path.relative(root, spec).split(path.sep).join("/");
    return changed === rel || changed.startsWith(`${rel.replace(/\/$/, "")}/`);
  }
  const norm = path.posix.normalize(spec.replace(/\\/g, "/").replace(/^\.\//, "")).replace(/\/$/, "");
  return changed === norm || changed.startsWith(`${norm}/`);
}

function affectedByChanges(check, root, changedFiles) {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) return false;
  const specs = inputSpecsForCheck(check);
  if (specs.length === 0) return true; // no declared inputs: any change could affect it
  return changedFiles.some((file) => specs.some((spec) => specMatchesChanged(spec, file, root)));
}

function readVerifyCache(root) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(stateDir(root), VERIFY_CACHE_FILE), "utf8"));
    if (data && typeof data === "object" && data.checks && typeof data.checks === "object") return data;
  } catch { /* no cache yet */ }
  return { version: 1, checks: {} };
}

function writeVerifyCache(root, cache) {
  try {
    fs.mkdirSync(stateDir(root), { recursive: true });
    fs.writeFileSync(path.join(stateDir(root), VERIFY_CACHE_FILE), `${JSON.stringify(cache, null, 2)}\n`);
  } catch { /* best-effort: cache must never change a verdict */ }
}

export async function verifyContract(contract, root, { only, changedSince, toolCalls: auditToolCalls } = {}) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const checks = only?.length ? contract.checks.filter((c) => only.includes(c.id)) : contract.checks;
  const cache = readVerifyCache(root);
  const changedFiles = typeof changedSince === "string" && changedSince.trim() ? changedFilesSince(root, changedSince) : null;
  const useChanged = changedFiles !== null;
  const withArtifacts = (r, c) => {
    const arts = artifactsOf(c);
    return arts.length ? { ...r, artifacts: arts } : r;
  };
  const results = [];
  for (const c of checks) {
    const inputs = checkInputs(c, root);
    const cached = cache.checks[c.id];
    if (useChanged && cached && cached.status === "pass"
      && cached.specHash === inputs.specHash && cached.inputHash === inputs.inputHash
      && !affectedByChanges(c, root, changedFiles)) {
      const prevResult = cached.result && typeof cached.result === "object" ? cached.result : {};
      const skip = withArtifacts({
        ...prevResult,
        id: c.id,
        type: c.type || prevResult.type || "command",
        label: prevResult.label ?? (c.run || c.url || c.path || c.baseline || c.id),
        ms: 0,
        status: "pass",
        detail: `cached pass — inputs unchanged since ${changedSince}`,
        cached: true,
      }, c);
      results.push(skip);
      continue;
    }
    // wave-30 (red-team (a) FIXED): a command that always succeeds no matter what
    // the agent did is refused at the check-spec level — it never runs, never
    // passes. The refusal is a fail with the reason as detail: the same channel
    // the denylist uses for self-rating (a reason, counted as a failure).
    const noop = noopCheckReason(c);
    if (noop) {
      const refused = withArtifacts({ id: c.id, type: c.type || "command", label: c.run, ms: 0, status: "fail", detail: noop }, c);
      results.push(refused);
      cache.checks[c.id] = { specHash: inputs.specHash, inputHash: inputs.inputHash, status: refused.status };
      continue;
    }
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
    // A trivial check that FAILS is the most diagnostic fact available: the
    // contract itself was hollow, so a pass here would have proved nothing.
    const weak = weakCheckWarning(c);
    if (weak && (r.status === "pass" || r.status === "fail")) r.warning = weak;
    const finalResult = withArtifacts(r, c);
    results.push(finalResult);
    cache.checks[c.id] = {
      specHash: inputs.specHash,
      inputHash: inputs.inputHash,
      status: finalResult.status,
      ...(finalResult.status === "pass" ? { result: finalResult } : {}),
    };
  }
  writeVerifyCache(root, cache);
  // S2: audit-layer tool allowlist enforcement. When the run's evidence has
  // recorded tool calls (explicit option or .steroids/tool-calls.jsonl), each
  // call is matched against the contract allowlist; denials are violations
  // that fail the verdict like a failed check. Deny-by-default when no list
  // is declared, but only for calls actually recorded in this run.
  const recordedCalls = Array.isArray(auditToolCalls)
    ? auditToolCalls
    : (() => {
      try {
        const file = path.join(stateDir(root), "tool-calls.jsonl");
        if (!fs.existsSync(file)) return [];
        return fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => {
          try { return JSON.parse(l); } catch { return null; }
        }).filter(Boolean);
      } catch { return []; }
    })();
  if (recordedCalls.length) {
    const allow = contractAllowlist(contract);
    const enforcer = createAllowlistEnforcer({ allowlist: allow.list });
    for (const call of recordedCalls) {
      const name = typeof call === "string" ? call : (call?.tool ?? call?.name ?? "");
      enforcer.check(name);
    }
    const violations = enforcer.violations();
    if (violations.length) {
      results.push({
        id: "tool-allowlist", type: "policy", label: "contract tool allowlist", ms: 0,
        status: "fail", detail: violations.map(violationLine).join("; "),
      });
    } else {
      results.push({
        id: "tool-allowlist", type: "policy", label: "contract tool allowlist", ms: 0,
        status: "pass", detail: `${recordedCalls.length} tool call(s) within allowlist`,
      });
    }
  }
  const verdict = results.some((r) => r.status === "fail") ? "DONE_FAIL"
    : results.some((r) => r.status === "unverifiable") ? "DONE_UNVERIFIABLE" : "DONE_PASS";
  const report = { verdict, results, startedAt, ms: Date.now() - t0 };
  // Non-enumerable so latest.json/JSON output stays unchanged, while
  // renderFailure can resolve relative artifact paths against the project.
  Object.defineProperty(report, "root", { value: root, enumerable: false });
  return report;
}

/** D8 convenience wrapper for `done verify --changed-since <ref>`. */
export function verifyChangedSince(contract, root, ref, opts = {}) {
  return verifyContract(contract, root, { ...opts, changedSince: ref });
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

/** B9: one compact line describing why this report's failed checks failed. */
export function failureSummaryLine(report) {
  const failed = (report?.results ?? []).filter((r) => r.status === "fail");
  const bits = failed.map((r) => {
    const cause = likelyCause(r);
    return `${r.id}: ${cause ? cause.cause : String(r.detail ?? "failed").slice(0, 120)}`;
  });
  return bits.join("; ").slice(0, 400);
}

/**
 * The message a blocked agent reads. It must answer the four questions it cannot
 * answer by re-reading its own scrollback: what failed, why, what changed since
 * last time, and the smallest next step. Every claim here comes from the report.
 */
export function renderFailure(report, { goal, attempt, max, repeats = 1, verifyCmd, tampered = false, prev = null, checks = null, root = null, exists = null, history = null } = {}) {
  const lines = [`STEROIDS: NOT done — independent verification failed${attempt ? ` (attempt ${attempt} of ${max})` : ""}. The harness ran every check itself; its evidence is below.`];
  const checkById = new Map((checks || report?.checks || []).map((c) => [c.id, c]));
  const artifactBase = root || report?.root || process.cwd();
  const artifactExists = typeof exists === "function"
    ? exists
    : (p) => {
      const file = path.isAbsolute(p) ? p : path.resolve(artifactBase, p);
      try { return fs.existsSync(file); } catch { return false; }
    };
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

  // B9: chain the last 3 failures into one hypothesis line (earlier attempts
  // passed in `history` + this attempt's summary). One line, ordered "->".
  const priorHistory = Array.isArray(history) ? history.filter((h) => typeof h === "string" && h.trim()) : [];
  const currentSummary = failureSummaryLine(report);
  if (priorHistory.length && currentSummary) {
    const chainLine = combineFailureChain([...priorHistory, currentSummary], { limit: 3 });
    if (chainLine) lines.push("", chainLine);
  }

  if (failed.length) lines.push("", "FAILED:");
  for (const r of failed) {
    const cause = likelyCause(r);
    lines.push(`  ✗ ${r.id} — ${r.label}`, `    ${r.detail}`);
    if (r.evidence?.http_status != null) lines.push(`    server answered HTTP ${r.evidence.http_status} with ${r.evidence.bytes} bytes`);
    if (r.evidence?.file) lines.push(`    evidence: ${r.evidence.file}${r.evidence.sha256 ? ` (sha256 ${r.evidence.sha256.slice(0, 12)})` : ""}`);
    const artSpec = Array.isArray(r.artifacts) && r.artifacts.length ? r : checkById.get(r.id) || r;
    for (const line of artifactLines(artSpec, artifactExists)) lines.push(`    ${line}`);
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
