#!/usr/bin/env node
// vm-lessons.mjs — VM port of the Harness² takeaways for /opt/steroids/harness.
//
// Same semantics as ~/.steroids/harness/{lessons,probe}.mjs, but self-contained:
// only node:* imports, no path under /home/TWIG, so it runs on the Oracle VM
// as-is. The gate (vm-gate.mjs) stays the authority on pass/fail; nothing here
// decides "done", it only mines what already failed and compares two checks.
//
//   node vm-lessons.mjs lessons [--json] [--days 30]
//   node vm-lessons.mjs probe --a "<cmd>" --b "<cmd>" [--name id] [--cwd dir] [--timeout ms]
//
// probe exits 0 on a decisive winner and 3 on an honest tie.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

export const MAX_LESSONS = 3;
export const DEFAULT_WINDOW_DAYS = 30;
/** One failed run is an anecdote, not a lesson; three is a pattern. */
export const MIN_TASK_RUNS = 3;
// The ledger also records eval-suite cases (hundreds of rows, deliberately
// failing). Counting them buries the one real signal under fixtures.
export const FIXTURE_TASK = /^(harness-eval|eval-|deepeval-|rate-|fixture|smoke)/i;

export const HARNESS_DIR = process.env.HARNESS_DIR || "/opt/steroids/harness";
export const LEDGER_FILE = process.env.LEDGER_FILE || path.join(HARNESS_DIR, ".harness-completion.jsonl");
export const RATINGS_FILE = process.env.RATINGS_FILE || path.join(HARNESS_DIR, "ratings.jsonl");
export const PROBE_FILE = process.env.PROBE_FILE || path.join(HARNESS_DIR, "probes.jsonl");

// ---------------------------------------------------------------------------
// M4: gate-cache integrity. vm-loop-status.json is a cached "done" claim, so
// a plain JSON write lets anyone forge a green row. Sign the payload with
// HMAC-SHA256 using a local key (env HARNESS_GATE_SECRET or a generated
// 0600 key file) and verify on read; tampering or stripping the signature
// makes the cache untrusted instead of a pass. Canonical key order means a
// whitespace/key-order rewrite does not break the signature.
// ---------------------------------------------------------------------------

export const GATE_CACHE_SIG_FIELD = "sig";
const GATE_CACHE_SIG_RE = /^[0-9a-f]{64}$/;

function gateKeyFile(override) {
  return override
    || process.env.HARNESS_GATE_KEY
    || path.join(process.env.HOME || "/home/TWIG", ".steroids/harness/state/gate-cache.key");
}

function canonicalizeGateCache(value) {
  if (Array.isArray(value)) return value.map(canonicalizeGateCache);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (key === "sig" || key === "hmac" || key === "signature") continue;
      out[key] = canonicalizeGateCache(value[key]);
    }
    return out;
  }
  return value;
}

/** Stable JSON payload covered by the HMAC (signature fields excluded). */
export function gateCachePayload(cache) {
  const base = cache && typeof cache === "object" && !Array.isArray(cache) ? cache : {};
  return JSON.stringify(canonicalizeGateCache(base));
}

function resolveGateSecret({ secret, keyFile, create = false } = {}) {
  if (secret !== undefined && secret !== null && String(secret)) return Buffer.from(String(secret));
  if (process.env.HARNESS_GATE_SECRET) return Buffer.from(process.env.HARNESS_GATE_SECRET);
  const file = gateKeyFile(keyFile);
  try {
    const raw = readFileSync(file, "utf8").trim();
    if (raw) return Buffer.from(raw);
  } catch (error) {
    if (error?.code !== "ENOENT" || !create) return null;
  }
  if (!create) return null;
  const key = randomBytes(32).toString("hex");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return Buffer.from(key);
}

function signatureOf(cache) {
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) return null;
  const raw = cache[GATE_CACHE_SIG_FIELD] ?? cache.hmac ?? cache.signature;
  if (typeof raw !== "string" || !raw.trim()) return null;
  return raw.trim().replace(/^sha256=/i, "").toLowerCase();
}

/** Return a signed copy of a gate cache row (`sig: "sha256=<hex>"`). */
export function signGateCache(cache, options = {}) {
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) {
    throw new Error("gate cache must be an object");
  }
  const key = resolveGateSecret({ ...options, create: true });
  if (!key) throw new Error("gate cache signing key unavailable");
  const clean = { ...cache };
  delete clean[GATE_CACHE_SIG_FIELD];
  delete clean.hmac;
  delete clean.signature;
  const digest = createHmac("sha256", key).update(gateCachePayload(clean)).digest("hex");
  return { ...clean, [GATE_CACHE_SIG_FIELD]: `sha256=${digest}` };
}

/**
 * Verify a signed gate cache row. Returns { ok, signed, reason }; absent,
 * malformed or mismatched signatures are false, never an exception.
 */
export function verifyGateCache(cache, options = {}) {
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) {
    return { ok: false, signed: false, reason: "invalid cache object" };
  }
  const provided = signatureOf(cache);
  if (!provided) return { ok: false, signed: false, reason: "unsigned" };
  if (!GATE_CACHE_SIG_RE.test(provided)) return { ok: false, signed: true, reason: "malformed signature" };
  const key = resolveGateSecret({ ...options, create: false });
  if (!key) return { ok: false, signed: true, reason: "signing key unavailable" };
  const clean = { ...cache };
  delete clean[GATE_CACHE_SIG_FIELD];
  delete clean.hmac;
  delete clean.signature;
  const expected = createHmac("sha256", key).update(gateCachePayload(clean)).digest("hex");
  let ok = false;
  try {
    ok = timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(expected, "hex"));
  } catch {
    ok = false;
  }
  return ok
    ? { ok: true, signed: true, reason: "ok" }
    : { ok: false, signed: true, reason: "signature mismatch" };
}

/** Write a signed gate cache atomically enough for the diagnostic reader. */
export function writeSignedGateCache(file, cache, options = {}) {
  if (!file) throw new Error("gate cache path required");
  mkdirSync(path.dirname(file), { recursive: true });
  const signed = signGateCache(cache, options);
  writeFileSync(file, `${JSON.stringify(signed, null, 2)}\n`);
  return signed;
}

/** Parse a jsonl ledger, skipping blank, malformed and non-object lines. */
export function readJsonl(file) {
  if (!file || !existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      // Arrays parse as objects but are not ledger rows; keep them out.
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row);
    } catch {
      /* one bad line must not hide the rest of the ledger */
    }
  }
  return rows;
}

const inWindow = (ts, days) => {
  const t = Date.parse(String(ts ?? ""));
  if (!Number.isFinite(t)) return true; // undated rows are not silently dropped
  return Date.now() - t <= Math.max(1, Number(days) || DEFAULT_WINDOW_DAYS) * 86400000;
};

const day = (ts) => (typeof ts === "string" && ts ? ts.slice(0, 10) : "undated");

/** Per-suite pass/fail from an optional ratings ledger. */
export function mineSuites(ratings = [], { days = DEFAULT_WINDOW_DAYS } = {}) {
  const bySuite = new Map();
  for (const row of ratings) {
    if (!Array.isArray(row?.suites) || !inWindow(row.ts, days)) continue;
    for (const suite of row.suites) {
      const name = suite?.suite;
      if (typeof name !== "string" || !name) continue;
      const pass = Number(suite.pass) || 0;
      const fail = Number(suite.fail) || 0;
      if (pass + fail === 0) continue;
      const prev = bySuite.get(name) ?? { name, runs: 0, fails: 0, pass: 0, last: "" };
      prev.runs += 1;
      prev.pass += pass;
      prev.fails += fail;
      if (String(row.ts ?? "") > prev.last) prev.last = String(row.ts ?? "");
      bySuite.set(name, prev);
    }
  }
  return [...bySuite.values()]
    .map((s) => ({ ...s, failRate: s.fails / Math.max(1, s.pass + s.fails) }))
    .sort((a, b) => b.failRate - a.failRate || b.fails - a.fails);
}

/** Per-task completion history; only tasks that actually went below gate. */
export function mineTasks(ledger = [], { days = DEFAULT_WINDOW_DAYS, exclude = FIXTURE_TASK } = {}) {
  const byTask = new Map();
  for (const row of ledger) {
    const id = typeof row?.taskId === "string" ? row.taskId : null;
    if (!id || exclude.test(id) || !Number.isFinite(Number(row?.score))) continue;
    if (!inWindow(row.ts, days)) continue;
    const prev = byTask.get(id) ?? { id, runs: 0, fails: 0, best: 0, last: "" };
    prev.runs += 1;
    const score = Number(row.score);
    if (score > prev.best) prev.best = score;
    if (row.complete === false || row.decision === "continue") prev.fails += 1;
    if (String(row.ts ?? "") > prev.last) prev.last = String(row.ts ?? "");
    byTask.set(id, prev);
  }
  return [...byTask.values()]
    .filter((t) => t.fails > 0)
    .map((t) => ({ ...t, failRate: t.fails / Math.max(1, t.runs) }))
    .sort((a, b) => b.fails - a.fails || b.failRate - a.failRate);
}

const short = (cmd, max = 60) => {
  const flat = String(cmd ?? "").replace(/[\r\n]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Mine every ledger into at most `max` one-line lessons, strongest evidence first. */
export function buildLessons({ ratings = [], ledger = [], probes = [], max = MAX_LESSONS, days = DEFAULT_WINDOW_DAYS } = {}) {
  const candidates = [];

  for (const claim of probes) {
    if (!claim?.winner || claim.winner === "tie") continue;
    const a = Number(claim.a?.score);
    const b = Number(claim.b?.score);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) continue;
    const win = claim.winner === "a" ? claim.a : claim.b;
    const lose = claim.winner === "a" ? claim.b : claim.a;
    candidates.push({
      kind: "probe",
      weight: 1.05,
      evidence: { runs: 2, fails: 1, last: claim.ts },
      text: `PROBE ${claim.name ?? "unnamed"}: \`${short(win.cmd)}\` beat \`${short(lose.cmd)}\` (${a} vs ${b}) — reuse the winner.`,
    });
  }

  for (const suite of mineSuites(ratings, { days })) {
    candidates.push({
      kind: "suite",
      weight: suite.failRate,
      evidence: suite,
      text: `SUITE ${suite.name}: failed in ${suite.fails} check(s) across ${suite.runs} rating run(s), last ${day(suite.last)} — fix this before claiming done.`,
    });
  }

  for (const task of mineTasks(ledger, { days }).filter((t) => t.runs >= MIN_TASK_RUNS)) {
    candidates.push({
      kind: "task",
      // Raw failure count, not rate: 183 failures of 437 is the strongest
      // evidence a ledger can hold, while 1-of-1 would otherwise outrank it.
      weight: task.fails,
      evidence: task,
      text: `TASK ${task.id}: ${task.fails} below-gate run(s) of ${task.runs}, best ${task.best}/100 — rerun the gate instead of reporting from memory.`,
    });
  }

  return candidates
    .sort((a, b) => b.weight - a.weight)
    .slice(0, Math.max(0, Number(max) || MAX_LESSONS))
    .map(({ kind, text, evidence }) => ({ kind, text, evidence }));
}

/** Inject-ready block, or null when the ledgers have nothing to say. */
export function renderLessons(lessons) {
  if (!Array.isArray(lessons) || lessons.length === 0) return null;
  return [
    "VM HARNESS LESSONS (mined from the VM ledgers — counts, not vibes):",
    ...lessons.map((l) => `- ${l.text}`),
    "Full history: node /opt/steroids/harness/vm-lessons.mjs lessons",
  ].join("\n");
}

/** Read every default ledger and return { lessons, text } for the gate status. */
export function lessonsFor({ days = DEFAULT_WINDOW_DAYS, files = {} } = {}) {
  const lessons = buildLessons({
    ratings: readJsonl(files.ratings ?? RATINGS_FILE),
    ledger: readJsonl(files.ledger ?? LEDGER_FILE),
    probes: readJsonl(files.probes ?? PROBE_FILE),
    days,
  });
  return { lessons, text: renderLessons(lessons) };
}

// ---------------------------------------------------------------------------
// Contrastive probing: run two candidate checks on the same task, keep the one
// whose evidence is better. TAP is scored by its minimum case, like vm-gate.
// ---------------------------------------------------------------------------

const TAP_LINE = { ok: /^ok\s+\d+\s*-\s*(.+)$/, bad: /^not ok\s+\d+\s*-\s*(.+)$/ };

export function parseTap(output = "") {
  const cases = [];
  for (const line of String(output).split(/\r?\n/)) {
    const ok = TAP_LINE.ok.exec(line);
    const bad = TAP_LINE.bad.exec(line);
    if (ok) cases.push({ name: ok[1].trim(), pass: true });
    else if (bad) cases.push({ name: bad[1].trim(), pass: false });
  }
  return cases;
}

/** Minimum over cases: one failing case cannot hide behind passing ones. */
export function scoreSuite(cases = []) {
  if (!cases.length) return null;
  return Math.min(...cases.map((c) => (c.pass ? 100 : 0)));
}

/** Run one command, score what it actually reported. */
export function evaluateRun({ cmd, cwd, timeoutMs = 600000 } = {}) {
  const started = Date.now();
  const res = spawnSync("bash", ["-lc", String(cmd ?? "")], {
    cwd,
    encoding: "utf8",
    timeout: Math.max(1000, Number(timeoutMs) || 600000),
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env },
  });
  const cases = parseTap(`${res.stdout ?? ""}${res.stderr ?? ""}`);
  const suiteScore = scoreSuite(cases);
  const passed = cases.filter((c) => c.pass).length;
  const exit = Number.isInteger(res.status) ? res.status : 1;
  return {
    cmd: String(cmd ?? ""),
    exit,
    ms: Date.now() - started,
    tap: cases.length,
    passed,
    failed: cases.length - passed,
    score: suiteScore === null ? (exit === 0 ? 100 : 0) : suiteScore,
    timedOut: res.error?.code === "ETIMEDOUT",
  };
}

/** Better TAP score, then passed count, then exit status; equal is a tie. */
export function pickWinner(a, b) {
  const keyA = [a.score, a.passed, a.exit === 0 ? 1 : 0];
  const keyB = [b.score, b.passed, b.exit === 0 ? 1 : 0];
  for (let i = 0; i < keyA.length; i += 1) {
    if (keyA[i] > keyB[i]) return { winner: "a", reason: ["score", "passed checks", "exit status"][i] };
    if (keyB[i] > keyA[i]) return { winner: "b", reason: ["score", "passed checks", "exit status"][i] };
  }
  return { winner: "tie", reason: "identical score, passed count and exit status" };
}

/** Run both commands sequentially (no contention), then decide. */
export function probePair({ a, b, cwd, timeoutMs, name } = {}) {
  const first = evaluateRun({ cmd: a, cwd, timeoutMs });
  const second = evaluateRun({ cmd: b, cwd, timeoutMs });
  const verdict = pickWinner(first, second);
  return {
    ts: new Date().toISOString(),
    name: name ?? "unnamed",
    winner: verdict.winner,
    reason: verdict.reason,
    a: first,
    b: second,
  };
}

/** Append the probe to the ledger. Probes are evidence, so they are never rewritten. */
export function recordProbe(record, file = PROBE_FILE) {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`);
  return file;
}

/** One-line verdict for a shell, plus the winning command on its own line. */
export function describeProbe(record) {
  const win = record.winner === "a" ? record.a : record.winner === "b" ? record.b : null;
  const line = (label, run) =>
    `  ${label}: score=${run.score} passed=${run.passed}/${run.tap} exit=${run.exit} ${run.ms}ms${run.timedOut ? " TIMEOUT" : ""}`;
  const headline = record.winner === "tie"
    ? `PROBE ${record.name}: TIE — ${record.reason}`
    : `PROBE ${record.name}: ${record.winner.toUpperCase()} wins by ${record.reason}`;
  return [
    headline,
    line("a", record.a),
    line("b", record.b),
    win ? `KEEP: ${win.cmd}` : "KEEP: neither — same evidence",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}

async function main() {
  const command = process.argv[2] ?? "lessons";
  if (command === "lessons") {
    const { lessons, text } = lessonsFor({ days: Number(arg("days")) || undefined });
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(lessons, null, 2));
      return;
    }
    console.log(text ?? "no lessons yet: the ledgers record no failed checks");
    console.log(`sources: ${[RATINGS_FILE, LEDGER_FILE, PROBE_FILE].join(", ")}`);
    return;
  }
  if (command === "probe") {
    const a = arg("a");
    const b = arg("b");
    if (!a || !b) {
      console.error('usage: vm-lessons.mjs probe --a "<cmd>" --b "<cmd>" [--name <id>] [--cwd <dir>] [--timeout <ms>]');
      process.exit(64);
    }
    const record = probePair({
      a,
      b,
      name: arg("name"),
      cwd: arg("cwd"),
      timeoutMs: Number(arg("timeout")) || undefined,
    });
    const file = recordProbe(record);
    console.log(describeProbe(record));
    console.log(`recorded: ${file}`);
    process.exit(record.winner === "tie" ? 3 : 0);
  }
  console.error("usage: vm-lessons.mjs <lessons|probe>");
  process.exit(64);
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  main().catch((e) => {
    console.error(`vm-lessons: ${e.message}`);
    process.exit(1);
  });
}
