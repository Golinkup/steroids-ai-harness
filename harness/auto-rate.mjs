import { NODE } from '../node-bin.mjs';
// auto-rate.mjs — the harness rates the task itself when the session settles.
//
// Until now nothing rated the work automatically: the loop nudged on whatever
// score was already in the ledger, so after the first rating every nudge was
// blind. This module closes that gap. It runs the task's own checks, writes the
// results as TAP, and rates that TAP through laya-rate's --suite-file path, so
// the score comes from executed checks rather than from a claim.
//
// Check formats accepted in `task.checks`:
//   "cmd: node --test evals/foo.test.mjs"   string shorthand
//   { name: "parity", cmd: "node harness-parity.mjs", timeoutMs: 60000 }
//   "screens look right"                    prose: waiting on a human
//
// Three rules keep the rating honest:
//   - A prose check is not a failed check. It cannot be executed, so it goes to
//     `waitingOnHuman` instead of zeroing the suite and running the loop to the
//     round cap. (Prose used to drag the suite minimum to 0 forever.) If the
//     machine checks pass while prose is unacknowledged the result is
//     `pendingHuman`: score kept, `complete` false.
//   - `run.mjs gate` / `laya-rate` cannot be a check. Either is circular: `gate`
//     is open only once the score is already >= 90, and laya-rate is the rater.
//     Such entries are rejected, not executed.
//   - Commands that touch the secret paths the enforcement plugin blocks are
//     refused before they run (same list, `denylist.mjs`), and checks execute in
//     the task's own working directory when it declares one.
//
// A task's goal/checks/workdir are fingerprinted when the queue item is approved;
// `readPin` compares against that sidecar, not only the task file.
//
// A task with no runnable checks is not rated at all (rated: false). Rating it
// 0 would be a lie in the other direction, and the loop's message then says to
// add machine checks or wait for the human.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { importLib, resolveLib } from "./paths.mjs";
import { blockedCommandReason } from "./denylist.mjs";

// ../.. consumers: evals/ and the rater script live beside the harness on a host,
// beside harness/ here. Resolved, not imported, so both layouts work.
const { HOME, TASK_DIR, taskFingerprint, taskPolicy, LEDGER_FILE } =
  await importLib("evals/harness-score.mjs");

const run = promisify(execFile);
// The rater script lives next to this harness, not under $HOME: tests point
// HOME at a scratch dir for state, but the code path must not move with it.
const RATE = resolveLib("laya-rate.mjs");
const TAP_DIR = "/tmp/opencode";
const DEFAULT_TIMEOUT_MS = 120000;
const LOCK_STALE_MS = 10 * 60 * 1000;



/** Normalise one `checks` entry into something the rater can execute. */
export function checkSpec(entry, index = 0) {
  const label = `check ${index + 1}`;
  if (entry && typeof entry === "object" && entry.cmd) {
    return {
      name: String(entry.name || label),
      cmd: String(entry.cmd),
      timeoutMs: Number(entry.timeoutMs) || DEFAULT_TIMEOUT_MS,
      runnable: true,
    };
  }
  const text = String(entry ?? "").trim();
  const shorthand = /^(?:cmd|run):\s*([\s\S]+)$/i.exec(text);
  if (shorthand) {
    return { name: `${label}: ${shorthand[1].slice(0, 60)}`, cmd: shorthand[1], timeoutMs: DEFAULT_TIMEOUT_MS, runnable: true };
  }
  return {
    name: text || label,
    cmd: null,
    runnable: false,
    why: 'prose check — waiting on a human; rewrite it as "cmd: <shell command>"',
  };
}

/** Why a runnable-looking check must not run, or null if it may. */
export function refuseReason(spec) {
  if (!spec?.cmd) return null;
  return blockedCommandReason(spec.cmd);
}

/**
 * Does this task have a screenshot/web surface? The rater offers the
 * screenshot-evidence decision (laya-rate criteria A/C) only when it does:
 * offering it to a text-only task made the router tell docs/UI goals to
 * "capture screenshot evidence" (wave-10, day4-9 ledger rows, 2511 total).
 * Signals, in order of authority: the approved requireEvidence policy flag,
 * then a screenshot/web token in any check (string or {cmd,name}). A plain
 * curl/http check is a text check — its evidence is stdout — so bare URLs do
 * NOT count; requireEvidence is the explicit opt-in for anything visual.
 */
const SHOT_SURFACE = /screenshot|harness-shot|playwright|puppeteer|capture\s+evidence/i;
export function wantsScreenshotEvidence(task = {}) {
  if (taskPolicy(task).requireEvidence) return true;
  const checks = Array.isArray(task?.checks) ? task.checks : [];
  return checks.some((c) => SHOT_SURFACE.test(typeof c === "string" ? c : String(c?.cmd || c?.name || "")));
}

/** The queue's approved fingerprint, if this task has a pin sidecar. */
export function readPin(task, file = null) {
  const f = file || (task?.taskFile ? `${task.taskFile}.pin` : null);
  if (!f) return null;
  try {
    const pin = JSON.parse(fs.readFileSync(f, "utf8"));
    return pin?.fingerprint ? pin : null;
  } catch { return null; }
}

/** A task the queue owns cannot be trusted without an approved sidecar. */
export function queueOwned(task) {
  if (String(task?.sessionID || '').startsWith('ses_queue_')) return true;
  try {
    const q = JSON.parse(fs.readFileSync(path.join(HOME, '.local/state/steroids-247/queue.json'), 'utf8'));
    return (q.items || []).some((i) => i.id === task?.id && i.status !== 'done');
  } catch { return false; }
}

/**
 * Recompute the approval fingerprint from the task and compare it to the queue
 * sidecar. Shared with `run.mjs gate` so the rater and the gate refuse the same
 * edits: a task file whose threshold / parity / evidence flags changed after
 * approval fails both, not just one of them.
 */
export function pinStatus(task, pinPath = null) {
  // Derive the sidecar from the file the loader actually read (session id),
  // not from `task.taskFile`, which is a value inside the untrusted task JSON.
  const derived = pinPath
    || (task?.sessionID ? path.join(TASK_DIR, `${task.sessionID}.json.pin`) : null)
    || (task?.taskFile ? `${task.taskFile}.pin` : null);
  const pin = readPin(task, derived);
  if (!pin?.fingerprint) {
    // A queue-owned task with no sidecar is an approval that never happened.
    return {
      pinned: false, ok: !queueOwned(task), pin: null,
      reason: queueOwned(task) ? 'approved pin sidecar is missing' : null,
    };
  }
  const actual = taskFingerprint(task?.goal, task?.checks || [], {
    workdir: task?.workdir, ...taskPolicy(task),
  });
  if (pin.fingerprint !== actual) {
    return {
      pinned: true, ok: false, pin,
      reason: `task fingerprint mismatch (approved ${String(pin.fingerprint).slice(0, 12)}, now ${actual.slice(0, 12)}) — goal/checks/workdir/pass-fail policy changed after approval`,
    };
  }
  // The sidecar records the approved policy as well as the hash. A mismatch
  // here means one of the two files was hand-edited; fail closed either way.
  const approvedPolicy = taskPolicy(pin);
  const currentPolicy = taskPolicy(task);
  for (const key of ['threshold', 'parityThreshold', 'requireEvidence', 'requireParity']) {
    if (approvedPolicy[key] !== currentPolicy[key]) {
      return { pinned: true, ok: false, pin, reason: `task policy mismatch: ${key} differs from the approved pin` };
    }
  }
  return { pinned: true, ok: true, pin, actual };
}

const oneLine = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").slice(0, 200);

export async function execute(spec, cwd, sessionID = null, taskId = null, envOverride = null) { // wave-23 (#2): exported for ensemble arbitration — same executor, no behavior change
  // A nested `node --test` inherits Node's internal test-runner context from
  // the outer runner. In that mode Node skips the requested file and exits 0,
  // which would turn a failing check into a false pass. It is runner state,
  // not task configuration, so do not pass it to the check.
  // wave-37 (E2): envOverride lets the ensemble run a check with the
  // ATTEMPT-LOCAL env (isolated HOME); null = today's process.env, byte-equal.
  const env = { ...(envOverride || process.env) };
  delete env.NODE_TEST_CONTEXT;
  // `cmd:` checks such as evidence/compare need to know which task they belong
  // to. Without this they fall back to the global task and write records the
  // pinned task's gate can never see.
  env.HARNESS_SESSION = sessionID || "";
  env.HARNESS_TASK = taskId || "";
  try {
    await run("/bin/bash", ["-lc", spec.cmd], {
      cwd,
      timeout: spec.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    return { name: spec.name, pass: true, output: "" };
  } catch (err) {
    // Keep the informative tail, not the first 200 chars (which are usually
    // Node boilerplate). Assertions and "not ok" lines carry the real reason.
    const both = `${err?.stderr || ""}\n${err?.stdout || ""}`.trim();
    const lines = (both || String(err?.message || "failed")).split(/\r?\n/);
    const useful = lines.filter((l) => /not ok|\berror\b|expected|actual|assert|fail/i.test(l));
    const output = err?.killed
      ? `timed out after ${spec.timeoutMs}ms`
      : (useful.length ? useful : lines).slice(-12).join("\n").slice(-600).trim();
    return {
      name: spec.name, pass: false, output,
      exitCode: err?.code ?? null, signal: err?.signal ?? null,
    };
  }
}

function toTap(results) {
  const lines = [];
  results.forEach((r, i) => {
    lines.push(`${r.pass ? "ok" : "not ok"} ${i + 1} - ${oneLine(r.name)}`);
  });
  lines.push(`1..${results.length}`);
  lines.push(`# pass ${results.filter((r) => r.pass).length}`);
  lines.push(`# fail ${results.filter((r) => !r.pass).length}`);
  return lines.join("\n") + "\n";
}

// Two settles for the same task (idle timer plus session watcher, or two
// harness processes) must not execute side-effecting checks twice or interleave
// writes to the same TAP file. O_EXCL lock, stale-pid/mtime recovery.
function acquireTaskLock(id) {
  fs.mkdirSync(TAP_DIR, { recursive: true });
  const lock = path.join(TAP_DIR, `auto-${String(id).replace(/[^\w.-]+/g, "_")}.lock`);
  const release = () => { try { fs.unlinkSync(lock); } catch { /* already gone */ } };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lock, "wx");
      try { fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`); } finally { fs.closeSync(fd); }
      return { ok: true, release };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let stale = false;
      try {
        const owner = Number(String(fs.readFileSync(lock, "utf8")).split(/\s+/)[0]);
        let alive = false;
        if (owner) { try { process.kill(owner, 0); alive = true; } catch { alive = false; } }
        stale = !alive || Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
      } catch { stale = true; }
      if (!stale) return { ok: false, reason: "another rating of this task is already running" };
      try { fs.unlinkSync(lock); } catch { /* raced */ }
    }
  }
  return { ok: false, reason: "could not acquire the per-task rating lock" };
}

/**
 * Run a task's checks and rate them. Returns:
 *   { rated: false, reason, unchecked?, waitingOnHuman? }   nothing machine-checkable
 *   { rated: false, reason, error: true }                   rater could not run
 *   { rated: true, score, complete, passed, total, failures[], failureKey, results[], tap }
 */
export async function rateTask(task, { sessionID = null, taskId = null } = {}) {
  const id = taskId || task?.id;
  if (!id) return { rated: false, reason: "task has no id" };
  const entries = Array.isArray(task?.checks) ? task.checks : [];
  // A task with no checks at all is not this module's to rate: the global
  // autonomous-loop task is rated by autoloop. Callers fall back to the ledger
  // score instead of treating "unchecked" as a failure round.
  if (!entries.length) return { rated: false, unchecked: true, reason: "task has no checks" };

  // What is being tested must be what the queue pinned, or a later edit to the
  // goal/checks/workdir silently redefines "done" after the work already
  // happened. The pin sidecar is written by the queue at approval time, so the
  // comparison is not against a value the task file itself supplies.
  const actual = taskFingerprint(task.goal, entries, {
    workdir: task.workdir, ...taskPolicy(task),
  });
  const pinCheck = pinStatus(task);
  const pin = pinCheck.pin;
  if (!pinCheck.ok) {
    return { rated: false, error: true, reason: pinCheck.reason || 'approved pin is missing' };
  }
  if (task.fingerprint && task.fingerprint !== actual) {
    return {
      rated: false,
      error: true,
      reason: `task fingerprint mismatch (pinned ${String(task.fingerprint).slice(0, 12)}, now ${actual.slice(0, 12)}) — goal/checks changed after pin`,
    };
  }
  if (pin && task.fingerprint && pin.fingerprint !== task.fingerprint) {
    return {
      rated: false,
      error: true,
      reason: "task fingerprint mismatch — task file does not match the approved pin",
    };
  }

  const specs = entries.map(checkSpec);
  const waitingOnHuman = specs.filter((s) => !s.runnable).map((s) => s.name);
  const rejected = [];
  const runnable = [];
  for (const spec of specs) {
    if (!spec.runnable) continue;
    const why = refuseReason(spec);
    if (why) rejected.push({ name: spec.name, why });
    else runnable.push(spec);
  }

  // A refused check is not a skipped check. It counts as a failure with its
  // reason, so a blocked/circular entry beside `cmd: true` cannot score 100.
  const rejectedResults = rejected.map((r) => ({ name: r.name, pass: false, output: r.why, rejected: true }));
  const base = { waitingOnHuman, rejected, rejectedResults };
  if (!runnable.length) {
    return {
      ...base,
      rated: false,
      // All-rejected is a human/config problem: surface it as a human wait so
      // the loop notifies once instead of burning rounds on an empty suite.
      waitingOnHuman: [...waitingOnHuman, ...rejected.map((r) => `${r.name} (${r.why})`)],
      passed: 0, total: rejectedResults.length,
      failures: rejectedResults.map((r) => `${r.name} — ${r.output}`),
      failureKey: crypto.createHash("sha256")
        .update(rejectedResults.map((r) => `${r.name}::${r.output}`).sort().join("\n"))
        .digest("hex").slice(0, 16),
      reason: rejected.length
        ? `no runnable checks — all rejected: ${rejected.map((r) => `${r.name} (${r.why})`).join("; ")}`
        : "no runnable checks — every check is prose; waiting on a human to add 'cmd: <shell>' checks",
    };
  }

  const lock = acquireTaskLock(id);
  if (!lock.ok) return { ...base, rated: false, error: true, reason: lock.reason };

  try {
    return await rateLocked(task, {
      id, sessionID, runnable, base, rejected, rejectedResults, fingerprint: actual,
      cwd: task?.workdir ? path.resolve(HOME, String(task.workdir)) : HOME,
    });
  } finally {
    lock.release();
  }
}

async function rateLocked(task, { id, sessionID, runnable, base, rejected, rejectedResults, fingerprint, cwd }) {
  const results = [];
  for (const spec of runnable) results.push(await execute(spec, cwd, sessionID, id));
  results.push(...(rejectedResults || []));

  const tap = toTap(results);
  fs.mkdirSync(TAP_DIR, { recursive: true });
  const tapPath = path.join(TAP_DIR, `auto-${String(id).replace(/[^\w.-]+/g, "_")}.tap`);
  const tmp = `${tapPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, tap);
  fs.renameSync(tmp, tapPath); // atomic: a concurrent reader never sees half a TAP

  const args = [
    RATE, "--task", id, "--suite-file", tapPath, "--json",
    "--auto-rate", "--task-fingerprint", fingerprint, "--check-count", String(results.length),
  ];
  // Text-only task: do not offer the rater the screenshot decision (see
  // wantsScreenshotEvidence). An explicit evidence policy keeps it.
  if (!wantsScreenshotEvidence(task)) args.push("--no-screenshot");
  if (sessionID) args.push("--session", sessionID);

  const passed = results.filter((r) => r.pass).length;
  const failures = results.filter((r) => !r.pass)
    .map((r) => (r.output ? `${r.name} — ${r.output}` : r.name));
  // Plateau detection needs a stable identity for the *same* failing check:
  // durations, PIDs and timestamps in test output must not change the key.
  const stable = (s) => String(s ?? "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 300);
  const failureKey = crypto.createHash("sha256")
    .update(results.filter((r) => !r.pass)
      .map((r) => `${r.name}:${r.exitCode ?? r.signal ?? "-"}:${stable(r.output)}`).sort().join("\n"))
    .digest("hex").slice(0, 16);
  const partial = { passed, total: results.length, failures, failureKey, results, tap: tapPath, ...base };

  let raw = null;
  try {
    const { stdout } = await run(NODE, args, { cwd: HOME, timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
    raw = stdout;
  } catch (err) {
    // laya-rate exits 2 when the score is below the gate — that is a rating,
    // not a failure. Only a run with no parsable row counts as failed.
    raw = err?.stdout || "";
    if (!String(raw).trim()) {
      return {
        ...partial,
        rated: false,
        error: true,
        reason: `laya-rate could not run: ${oneLine(err?.stderr || err?.message)}`,
      };
    }
  }
  try {
    const parsed = JSON.parse(String(raw).trim());
    const score = Number(parsed.score) || 0;
    // "Passed, pending human": the machine checks passed but a prose step is
    // still unacknowledged. The score stands; completeness does not — the queue
    // keeps the item open and the gate stays closed until a human acks it.
    // A human's ack is recorded on the task; once it is there, prose is no
    // longer pending. Without this, ack -> re-pin -> rate would re-open the
    // gate on "human" forever and the mixed task could never complete.
    const pendingHuman = score >= taskPolicy(task).threshold && task?.proseAcknowledged !== true
      ? (base.waitingOnHuman || []) : [];
    return {
      ...partial,
      rated: true,
      score,
      pendingHuman,
      complete: parsed.complete === true && pendingHuman.length === 0,
    };
  } catch {
    return { ...partial, rated: false, error: true, reason: "laya-rate produced no parsable rating" };
  }
}
