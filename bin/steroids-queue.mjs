#!/usr/bin/env node
import { NODE } from '../node-bin.mjs';
// steroids-queue.mjs — one task at a time, to 10/10, then the next.
// Replaces blind 10-minute re-prompting with a FIFO work queue that survives
// OpenCode restarts (it is a systemd service, not a chat-side timer).
//
//   node ~/bin/steroids-queue.mjs add "fix X" [--checks a b ...] [--session <id>]
//   node ~/bin/steroids-queue.mjs approve <id>   # pins the checks (TTY human, or --auto: harness)
//   node ~/bin/steroids-queue.mjs repin <id>     # a HUMAN re-pins goal/checks on an approved task
//   node ~/bin/steroids-queue.mjs ack <id>       # a HUMAN confirms the prose steps
//   node ~/bin/steroids-queue.mjs list
//   node ~/bin/steroids-queue.mjs tick [--id queue-N]  # one pass; --id claims that pending item (busy if another is active)
//   node ~/bin/steroids-queue.mjs serve    # systemd entrypoint
//
// `add` only proposes. Approval pins `sha256(goal + checks + workdir +
// policy)`. Owner directive (2026-12-13): the harness itself approves —
// `tick`/`serve` auto-approve every proposed item (and auto-repin stalled
// ones, capped), so the queue drains without a human TTY. Opt out with
// STEROIDS_QUEUE_AUTO_APPROVE=0, which restores the human-only path.
// Pin also writes+locks steroids.contract.json from the item's runnable
// checks (unless one exists) so Claude's Stop hook enforces them; opt out
// with STEROIDS_QUEUE_DONE_INIT=0.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { activeState, taskFileFor, writeTask, taskFingerprint, taskPolicy, readLedger } from "../evals/harness-score.mjs";

const HOME = process.env.HOME || "/home/TWIG";
// This file runs from both ~/bin/steroids-queue.mjs (harness at ~/.steroids/harness/)
// and straight from a clone (harness at <repo>/harness/), so auto-rate.mjs is resolved
// at runtime instead of statically imported.
const HERE = path.dirname(new URL(import.meta.url).pathname);
const HARNESS_DIR = [
  process.env.HARNESS_DIR,
  path.join(HERE, "..", "harness"),
  path.join(HOME, ".steroids/harness"),
].find((dir) => dir && fs.existsSync(path.join(dir, "auto-rate.mjs")));
if (!HARNESS_DIR) {
  console.error("steroids-queue.mjs: cannot find harness/auto-rate.mjs — set HARNESS_DIR");
  process.exit(66);
}
const { checkSpec } = await import(pathToFileURL(path.join(HARNESS_DIR, "auto-rate.mjs")).href);
const STATE = path.join(HOME, ".local/state/steroids-247");
const QUEUE = path.join(STATE, "queue.json");
const HISTORY = path.join(STATE, "queue-history.jsonl");
const LEDGER = path.join(HOME, ".harness-completion.jsonl");
const SIM_DIR = path.join(HOME, ".local/state/sim-ledger");
const TARGET = 100; // our 10/10: all checks pass, score 100
const RUN = path.join(HARNESS_DIR, "run.mjs");
// Must match the flag name `run.mjs gate` reads (flag('require-task')): the tick
// finishes an item only when the harness gate agrees, never on a score alone.
const REQUIRE_TASK_FLAG = "require-task";
// A claim with no fresh ledger row is a stuck worker: it holds the single
// active slot forever and blocks the FIFO. Recover it after a TTL.
const CLAIM_TTL_MS = Number(process.env.FREEQUEUE_CLAIM_TTL_MS) || 30 * 60 * 1000;
// Harness self-approval (owner directive): tick/serve approve + pin proposed
// items themselves and auto-repin stalled ones up to a cap, then claim FIFO.
// STEROIDS_QUEUE_AUTO_APPROVE=0 restores the human-TTY-only path.
const AUTO_APPROVE = process.env.STEROIDS_QUEUE_AUTO_APPROVE !== "0";
const MAX_AUTO_REPINS = 3;
const DEFAULT_CHECKS = [
  "plan and scope", "research existing code", "implement smallest change",
  "run tests", "lint/format", "typecheck", "review diff",
  "capture evidence", "gate 100/100", "report outcome",
];
fs.mkdirSync(STATE, { recursive: true });

const LOCK = path.join(STATE, "queue.lock");
const lockSleep = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { /* no SAB: spin anyway */ }
};
const pidAlive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

// read-modify-write used to race: two `add` calls could both take the same
// nextId and one write would vanish. O_EXCL lockfile + stale-lock recovery.
function withLock(fn, { tries = 300, waitMs = 20, staleMs = 10000 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const fd = fs.openSync(LOCK, "wx");
      try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      try { return fn(); } finally { try { fs.unlinkSync(LOCK); } catch { /* already gone */ } }
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(LOCK);
        const owner = Number(fs.readFileSync(LOCK, "utf8"));
        if ((owner && !pidAlive(owner)) || Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(LOCK);
          continue;
        }
      } catch { /* lock vanished between open and stat: retry */ }
      lockSleep(waitMs);
    }
  }
  throw new Error(`queue lock busy after ${tries} tries: ${LOCK}`);
}

const readQueue = () => {
  try { return JSON.parse(fs.readFileSync(QUEUE, "utf8")); }
  catch { return { nextId: 1, items: [] }; }
};

// Exact-match dedupe let "fix the login bug" and "Fix the login bug." both in.
const goalTokens = (s) => [...new Set(String(s || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean))];
function goalSimilar(a, b) {
  const A = goalTokens(a);
  const B = goalTokens(b);
  if (!A.length || !B.length) return false;
  if (A.join(" ") === B.join(" ")) return true;
  const inBoth = A.filter((t) => B.includes(t)).length;
  const either = new Set([...A, ...B]).size;
  return inBoth / either >= 0.7;
}
const writeQueue = (q) => {
  const tmp = `${QUEUE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(q, null, 2)}\n`);
  fs.renameSync(tmp, QUEUE);
};
const log = (row) => fs.appendFileSync(HISTORY, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// approve/ack are deliberate human acts. An agent's shell tool is not a TTY;
// requiring one turns an accidental self-approval into a deliberate workaround.
// This is a speed bump, not an OS boundary (same uid can still bypass it), and
// the escape hatch exists only for the hermetic test harness.
function requireHumanTTY(command) {
  if (process.stdin.isTTY && process.stdout.isTTY) return;
  if (process.env.FREEQUEUE_ALLOW_NONTTY === "1") return;
  console.error(`${command} requires an interactive TTY (stdin and stdout). This is a speed bump, not a permission boundary; tests set FREEQUEUE_ALLOW_NONTTY=1.`);
  process.exit(1);
}

function pickSession() {
  try {
    const out = spawnSync(NODE, [path.join(HOME, ".steroids/harness/run.mjs"), "sessions"],
      { encoding: "utf8", timeout: 10000 }).stdout || "";
    const line = out.split(/\r?\n/).find((l) => l.startsWith("ses_"));
    if (line) return line.trim().split(/\s+/)[0];
  } catch { /* fall through */ }
  // No live tab found. A shared fallback id would make two queued tasks share
  // one HARNESS-TASKS file (and therefore one always-green gate), so the id is
  // unique per item and the caller passes it in.
  return null;
}

// What the last attempts already missed, so a queued run does not start blind.
function recentSimFailures(limit = 5) {
  try {
    const db = JSON.parse(fs.readFileSync(path.join(SIM_DIR, "ledger.json"), "utf8"));
    const out = [];
    for (const p of db.problems || []) {
      for (const a of p.attempts || []) {
        const missed = [...(a.observed?.missed || []), ...(a.observed?.regressed || [])];
        if (!missed.length) continue;
        out.push({ at: a.observed_at || a.at, text: `${p.id}/${a.id} ${p.name} — missed ${missed.join(", ")}` });
      }
    }
    out.sort((x, y) => String(y.at).localeCompare(String(x.at)));
    return out.slice(0, limit).map((x) => x.text);
  } catch { return []; }
}

// Open problems at a glance, so whoever reads the queue sees what keeps recurring.
function openProblems(limit = 3) {
  try {
    const db = JSON.parse(fs.readFileSync(path.join(SIM_DIR, "ledger.json"), "utf8"));
    return (db.problems || [])
      .filter((p) => p.status !== "fixed" && p.status !== "dormant")
      .slice(0, limit).map((p) => `${p.id} ${p.name}`);
  } catch { return []; }
}

function pin(item) {
  const file = taskFileFor(item.sessionID);
  // The approved fingerprint comes from the queue item (set by `approve`), not
  // from a value recomputed here, and is mirrored into a sidecar the rater reads
  // so a rewrite of the task file alone cannot redefine what is tested.
  const fingerprint = item.fingerprint;
  const policy = taskPolicy(item);
  writeTask({
    id: item.id, goal: item.goal, sessionID: item.sessionID,
    threshold: policy.threshold, status: "active", taskFile: file,
    checks: item.checks, fingerprint, workdir: item.workdir,
    // Opt-in: requiring a screenshot per queued code task deadlocks the queue.
    requireEvidence: policy.requireEvidence,
    requireParity: policy.requireParity,
    parityThreshold: policy.parityThreshold,
    // A human ack must survive re-pinning, or a mixed task reopens on "human".
    proseAcknowledged: item.proseAcknowledged === true,
    lastRun: new Date().toISOString(),
    memory: recentSimFailures(),
  }, file);
  fs.writeFileSync(`${file}.pin`, `${JSON.stringify({
    taskId: item.id, sessionID: item.sessionID, fingerprint, ...policy,
    approvedAt: item.approvedAt ?? null, pinnedAt: new Date().toISOString(),
  }, null, 2)}\n`);
  // Provisional 0 makes the live completion-loop pick the task up immediately.
  spawnSync(NODE, [path.join(HOME, "laya-rate.mjs"), "--task", item.id,
    "--session", item.sessionID, "--passed", "0", "--total", String(item.checks.length), "--json"],
    { stdio: "ignore", timeout: 30000 });
  // Done contract: write+lock steroids.contract.json from this item's
  // runnable checks so Claude's Stop hook cannot be talked past. Never
  // overwrite an existing contract — a stale locked one is a human call
  // (`done reset`/`unlock`). Best-effort: the pin above already landed.
  if (process.env.STEROIDS_QUEUE_DONE_INIT !== "0" && item.workdir) {
    try {
      if (fs.statSync(item.workdir).isDirectory()
          && !fs.existsSync(path.join(item.workdir, "steroids.contract.json"))) {
        spawnSync(NODE, [path.join(HARNESS_DIR, "run.mjs"), "done", "init",
          "--from-queue", item.id, "--lock"],
          { cwd: item.workdir, stdio: "ignore", timeout: 30000,
            env: { ...process.env, CLAUDE_PROJECT_DIR: item.workdir } });
      }
    } catch { /* no workdir / spawn failed: pin stands without a contract */ }
    // Global Stop hook (one install covers every workdir; no-op without a
    // contract). Best-effort + idempotent in `done install --global`.
    try {
      spawnSync(NODE, [path.join(HARNESS_DIR, "run.mjs"), "done", "install", "--global"],
        { stdio: "ignore", timeout: 30000 });
    } catch { /* hook install is best-effort */ }
  }
}

// The one place approval happens: pin sha256(goal + checks + workdir +
// policy) and move the item to pending. Used by the TTY `approve` command
// (by="human"), `approve --auto` (by="harness-auto"), and tick's drain.
function approveItem(it, by) {
  it.fingerprint = taskFingerprint(it.goal, it.checks, {
    workdir: it.workdir, ...taskPolicy(it),
  });
  it.approvedAt = new Date().toISOString();
  it.approvedBy = by;
  it.status = "pending";
}

// Relative-path checks (e.g. `cmd: node --test evals/x.mjs`) with no workdir
// run in $HOME and can never pass; claiming them burns 30-min leases in an
// auto-repin treadmill (queue-3 class). Park for a human repin (--workdir)
// instead of guessing a repo root. Absolute, ~, $ and URL tokens don't count.
function hasRelativePathCmd(it) {
  if (it.workdir) return false;
  return (it.checks || []).some((c) => {
    const sp = checkSpec(c);
    if (!sp.runnable || !sp.cmd) return false;
    return sp.cmd.split(/\s+/).some((tok) =>
      !tok.includes("://") && (/^(?:\.\.?\/|[\w][\w.-]*\/)/.test(tok) || /^[\w][\w.-]*\.[a-zA-Z]{1,10}$/.test(tok)));
  });
}

function tick(wantId = null) {
  // Claiming is a read-modify-write: two `tick` calls from the service and a
  // manual run could both claim the same item. Do it under the lock.
  const stalled = [];
  const autoApproved = [];
  const autoRepinned = [];
  const claim = withLock(() => {
    const q = readQueue();
    const now = Date.now();
    const rows = readLedger(LEDGER);
    // Lease recovery first. A queued tab (`ses_queue_<id>`) has no live session
    // to settle it; without a lease it stays `active` forever and jams the
    // queue. A fresh ledger row means somebody is still rating it.
    let recovered = false;
    for (const it of q.items) {
      if (it.status !== "active") continue;
      const claimed = Date.parse(it.claimedAt || it.startedAt || it.createdAt || '') || 0;
      let last = claimed;
      for (const r of rows) {
        if (r.taskId !== it.id) continue;
        if (r.sessionID && it.sessionID && r.sessionID !== it.sessionID) continue;
        const ts = Date.parse(r.ts || '') || 0;
        if (ts > last) last = ts;
      }
      if (now - last > CLAIM_TTL_MS) {
        it.status = "stalled";
        it.stalledAt = new Date().toISOString();
        it.stallReason = `no ledger row within ${Math.round(CLAIM_TTL_MS / 60000)} min of claim`;
        stalled.push(it.id);
        recovered = true;
      }
    }
    // Persistent drain: the harness approves/pins itself. Every proposed
    // item becomes pending with a fresh fingerprint; stalled items are
    // auto-repinned (same inputs, fresh claim) up to MAX_AUTO_REPINS so a
    // dead worker cannot jam the FIFO forever.
    let drained = false;
    if (AUTO_APPROVE) {
      for (const it of q.items) {
        if (it.status === "proposed") {
          approveItem(it, "harness-auto");
          autoApproved.push(it.id);
          drained = true;
        } else if (it.status === "stalled" && (it.autoRepins || 0) < MAX_AUTO_REPINS && !hasRelativePathCmd(it)) {
          approveItem(it, "harness-auto-repin");
          it.autoRepins = (it.autoRepins || 0) + 1;
          autoRepinned.push(it.id);
          drained = true;
        }
      }
    }
    const active = q.items.find((i) => i.status === "active");
    if (active) {
      if (recovered || drained) writeQueue(q);
      // Claim-by-id: another item owns the single slot — say so, never steal.
      return wantId && active.id !== wantId
        ? { busy: true, activeId: active.id }
        : { item: { ...active }, fresh: false };
    }
    const next = wantId
      ? q.items.find((i) => i.id === wantId && i.status === "pending")
      : q.items.find((i) => i.status === "pending");
    if (!next) {
      if (recovered || drained) writeQueue(q);
      return wantId ? { missing: true, id: wantId } : (recovered ? { recoveredOnly: true } : null);
    }
    next.status = "active";
    next.sessionID ||= pickSession() || `ses_queue_${next.id}`;
    next.startedAt = new Date().toISOString();
    next.claimedAt = next.startedAt;
    writeQueue(q);
    return { item: { ...next }, fresh: true };
  });
  for (const id of stalled) log({ event: "stalled", id, reason: "claim lease expired" });
  for (const id of autoApproved) log({ event: "approved", id, by: "harness-auto" });
  for (const id of autoRepinned) log({ event: "repinned", id, by: "harness-auto-repin" });
  if (!claim) return { status: "idle", summary: "queue empty" };
  if (claim.busy) return { status: "busy", activeId: claim.activeId };
  if (claim.missing) return { status: "not-pending", id: claim.id };
  if (claim.recoveredOnly) return { status: "recovered", ids: stalled };

  const item = claim.item;
  if (claim.fresh) {
    pin(item);
    log({ event: "claimed", id: item.id, sessionID: item.sessionID, checks: item.checks.length });
    // A task with nothing executable — or only relative-path checks and no
    // workdir to resolve them against — is human work: park it so the FIFO
    // moves on instead of blocking every later item behind an unratable one.
    const runnableCount = item.checks.filter((c) => checkSpec(c).runnable).length;
    const unresolvable = runnableCount > 0 && hasRelativePathCmd(item);
    if (runnableCount === 0 || unresolvable) {
      withLock(() => {
        const q = readQueue();
        const it = q.items.find((i) => i.id === item.id);
        if (!it) return;
        it.status = "waiting";
        it.waitingOn = item.checks;
        it.waitingSince = new Date().toISOString();
        writeQueue(q);
      });
      log({ event: "waiting-human", id: item.id, reason: unresolvable ? "relative-path checks with no workdir" : "no runnable checks" });
      return { status: "waiting-human", id: item.id, pending: item.checks };
    }
    return { status: "claimed", id: item.id };
  }

  const state = activeState(item.sessionID);
  const score = state.latest?.score ?? 0;
  if (state.active && score >= TARGET && state.latest?.complete) {
    const file = taskFileFor(item.sessionID);
    // A passing score with unacknowledged prose is "passed, pending human":
    // keep the task open, release the FIFO slot, and wait for `ack`.
    let task = null;
    try { task = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* no task file */ }
    const pending = Array.isArray(task?.pendingHuman) ? task.pendingHuman : [];
    if (task?.id === item.id && pending.length && task.proseAcknowledged !== true) {
      const parked = withLock(() => {
        const q = readQueue();
        const it = q.items.find((i) => i.id === item.id);
        if (!it || it.status !== "active") return false;
        it.status = "waiting";
        it.waitingOn = pending;
        it.waitingSince = new Date().toISOString();
        writeQueue(q);
        return true;
      });
      if (parked) log({ event: "waiting-human", id: item.id, score, pending });
      return { status: "waiting-human", id: item.id, score, pending };
    }
    // A ledger row is not the harness gate. Finish only when `run.mjs gate`
    // agrees, so evidence/parity/global checks cannot be skipped by a 100.
    const gate = spawnSync(NODE, [RUN, "gate", "--session", item.sessionID, `--${REQUIRE_TASK_FLAG}`, item.id],
      { encoding: "utf8", timeout: 60000 });
    if (gate.status !== 0) {
      const why = String(gate.stdout || gate.stderr || "gate closed").trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300);
      return { status: "working", id: item.id, score, gate: "closed", reason: why };
    }
    try {
      if (task?.id === item.id) writeTask({ ...task, status: "done" }, file);
    } catch { /* no task file */ }
    const marked = withLock(() => {
      const q = readQueue();
      const it = q.items.find((i) => i.id === item.id);
      if (!it || it.status === "done") return false;
      it.status = "done";
      it.finishedAt = new Date().toISOString();
      it.result = { score, complete: true };
      writeQueue(q);
      return true;
    });
    if (marked) log({ event: "done", id: item.id, score });
    return { status: "done", id: item.id, score };
  }
  return { status: "working", id: item.id, score, checks: item.checks.length };
}

const [, , cmd, ...rest] = process.argv;
if (cmd === "add") {
  const goal = rest[0];
  if (!goal) { console.error('usage: steroids-queue.mjs add "goal" [--checks a b] [--session id] [--id id]'); process.exit(64); }
  const flag = (n) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
  const ci = rest.indexOf("--checks");
  // Stop at the next flag: the old filter swallowed "--session"'s value into
  // the checks list, so a task was pinned with the session id as a check.
  const afterChecks = ci >= 0 ? rest.slice(ci + 1) : [];
  const stop = afterChecks.findIndex((a) => a.startsWith("--"));
  const checks = ci >= 0
    ? (stop >= 0 ? afterChecks.slice(0, stop) : afterChecks)
    : DEFAULT_CHECKS;
  const allowProse = rest.includes("--allow-prose");
  const runnable = checks.filter((c) => checkSpec(c).runnable).length;
  // A task nobody can execute is not a queue item, it is a wish. Refuse it
  // unless the operator explicitly wants a human-only task.
  if (runnable === 0 && !allowProse) {
    console.error(`refused: ${checks.length} prose check(s), 0 runnable. Add "cmd: <shell>" checks, or pass --allow-prose for a human-only task.`);
    process.exit(1);
  }
  // Re-adding the same goal used to enqueue it again, so a retrying caller
  // could stack thousands of identical items. One live copy is enough, and
  // near-identical wording now counts as the same goal.
  const result = withLock(() => {
    const q = readQueue();
    const explicitId = flag("id");
    const dup = explicitId
      ? q.items.find((i) => i.id === explicitId)
      : q.items.find((i) => ["proposed", "pending", "active", "waiting"].includes(i.status) && goalSimilar(i.goal, goal));
    if (dup) return { queued: false, existing: dup.id, reason: explicitId ? "id exists" : "duplicate" };
    // Never hand out an id that some other write already used.
    const maxUsed = q.items.reduce((m, i) => Math.max(m, Number(String(i.id).replace(/\D+/g, "")) || 0), 0);
    q.nextId = Math.max(Number(q.nextId) || 1, maxUsed + 1);
    // Proposed, not queued: `approve <id>` is when a human accepts the checks
    // and the fingerprint is pinned. An agent can add, but cannot approve
    // without deliberately running the second command.
    const item = {
      id: explicitId || `queue-${q.nextId}`,
      goal, checks,
      workdir: flag("workdir") || undefined,
      // Pass/fail policy is set here and pinned at approval, never edited on
      // the task file afterwards. `threshold` defaults to TARGET (100), so a
      // queued item cannot complete on a partial score.
      threshold: rest.includes("--threshold") ? Number(flag("threshold")) : TARGET,
      parityThreshold: rest.includes("--parity-threshold") ? Number(flag("parity-threshold")) : undefined,
      requireEvidence: rest.includes("--require-evidence") || undefined,
      requireParity: rest.includes("--require-parity") || undefined,
      allowProse: allowProse || undefined,
      sessionID: flag("session") || null,
      status: "proposed", createdAt: new Date().toISOString(),
    };
    q.nextId += 1;
    q.items.push(item);
    writeQueue(q);
    return { queued: item.id, checks: checks.length, session: item.sessionID };
  });
  if (runnable === 0) {
    console.error(`note: ${checks.length} prose check(s), 0 runnable — --allow-prose set, so this task parks until a human runs ack.`);
  }
  console.log(JSON.stringify({ ...result, runnableChecks: runnable, checks: result.queued ? checks : undefined }));
  if (result.queued) console.error(`proposed ${result.queued}: next tick/serve auto-approves + pins it, or run: node ~/bin/steroids-queue.mjs approve ${result.queued} --auto`);
  if (result.queued === false) process.exit(0);
} else if (cmd === "approve") {
  // --auto is the harness path (no TTY): tick/serve use it via approveItem
  // directly; exposed here so a script can approve one item deliberately.
  const auto = rest.includes("--auto");
  if (!auto) requireHumanTTY("approve");
  const id = rest.find((a) => !a.startsWith("--"));
  if (!id) { console.error("usage: steroids-queue.mjs approve <id> [--auto]"); process.exit(64); }
  const out = withLock(() => {
    const q = readQueue();
    const it = q.items.find((i) => i.id === id);
    if (!it) return { ok: false, reason: "no such item" };
    if (it.status !== "proposed") return { ok: false, reason: `status is ${it.status}, only proposed items can be approved` };
    approveItem(it, auto ? "harness-auto" : "human");
    writeQueue(q);
    return { ok: true, id: it.id, fingerprint: it.fingerprint, approvedBy: it.approvedBy, checks: it.checks, workdir: it.workdir ?? null };
  });
  console.log(JSON.stringify(out, null, 2));
  log({ event: out.ok ? "approved" : "approve-refused", id, reason: out.reason });
  if (!out.ok) process.exit(1);
} else if (cmd === "repin") {
  // A HUMAN re-pins goal/checks on an approved task. Deliberate like approve:
  // the fingerprint pins the checked inputs, so only a person may re-pin it.
  requireHumanTTY("repin");
  const id = rest[0];
  if (!id || id.startsWith("--")) {
    console.error('usage: steroids-queue.mjs repin <id> [--goal "..."] [--checks "c1" "c2" ...] [--workdir w] [--allow-prose]');
    process.exit(64);
  }
  const flag = (n) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
  const ci = rest.indexOf("--checks");
  // Stop at the next flag: same shape as the `add` branch, so a trailing flag
  // is never swallowed into the checks list.
  const afterChecks = ci >= 0 ? rest.slice(ci + 1) : [];
  const stop = afterChecks.findIndex((a) => a.startsWith("--"));
  const newChecks = ci >= 0 ? (stop >= 0 ? afterChecks.slice(0, stop) : afterChecks) : undefined;
  const hasGoal = rest.includes("--goal");
  const hasWorkdir = rest.includes("--workdir");
  const allowProseArg = rest.includes("--allow-prose");
  const out = withLock(() => {
    const q = readQueue();
    const it = q.items.find((i) => i.id === id);
    if (!it) return { ok: false, reason: "no such item" };
    if (it.status === "proposed") return { ok: false, reason: "status is proposed — approve first, then repin" };
    if (it.status === "done") return { ok: false, reason: "status is done, terminal" };
    const goal = hasGoal ? (flag("goal") ?? it.goal) : it.goal;
    const checks = newChecks !== undefined ? newChecks : it.checks;
    const workdir = hasWorkdir ? flag("workdir") : it.workdir;
    const runnable = checks.filter((c) => checkSpec(c).runnable).length;
    if (runnable === 0 && !allowProseArg) {
      return { ok: false, reason: `${checks.length} prose check(s), 0 runnable. Add "cmd: <shell>" checks or pass --allow-prose` };
    }
    const now = new Date().toISOString();
    it.goal = goal;
    it.checks = checks;
    if (hasWorkdir) it.workdir = workdir;
    // Policy (threshold/parity/requireEvidence/requireParity) is never edited;
    // the fingerprint just re-pins whatever the item already holds.
    it.allowProse = allowProseArg ? true : it.allowProse;
    it.fingerprint = taskFingerprint(goal, checks, { workdir, ...taskPolicy(it) });
    it.approvedAt = now;
    it.repinnedAt = now;
    it.status = "pending";
    // sessionID/claimedAt/startedAt survive a re-pin: the next tick's pin()
    // re-writes the task file + sidecar at claim with the fresh fingerprint.
    writeQueue(q);
    return { ok: true, id: it.id, fingerprint: it.fingerprint, goal: it.goal, checks: it.checks, workdir: it.workdir ?? null, allowProse: it.allowProse === true };
  });
  console.log(JSON.stringify(out, null, 2));
  log({ event: out.ok ? "repinned" : "repin-refused", id, reason: out.reason });
  if (!out.ok) process.exit(1);
} else if (cmd === "ack") {
  // "Passed, pending human": a person confirms the prose steps were done. This
  // is the only way the task becomes completable again.
  requireHumanTTY("ack");
  const id = rest[0];
  if (!id) { console.error("usage: steroids-queue.mjs ack <id>"); process.exit(64); }
  const out = withLock(() => {
    const q = readQueue();
    const it = q.items.find((i) => i.id === id);
    if (!it) return { ok: false, reason: "no such item" };
    if (!['active', 'waiting'].includes(it.status)) return { ok: false, reason: `status is ${it.status}, nothing to acknowledge` };
    const file = taskFileFor(it.sessionID);
    let task = null;
    try { task = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { ok: false, reason: `no task file at ${file}` }; }
    writeTask({ ...task, proseAcknowledged: true, pendingHuman: undefined }, file);
    // Keep the ack on the queue item too: tick() re-pins from the item on the
    // next claim, and pin() must not drop it or the gate reopens on "human".
    it.proseAcknowledged = true;
    // Prose-only task: the ack IS the completion. Machine-checked task: put it
    // back in the queue so the next tick re-rates and closes through the gate.
    const rerate = (task.checks || []).some((c) => checkSpec(c).runnable);
    it.status = rerate ? "pending" : "done";
    if (!rerate) it.finishedAt = new Date().toISOString();
    delete it.waitingOn;
    it.ackedAt = new Date().toISOString();
    writeQueue(q);
    return { ok: true, id: it.id, sessionID: it.sessionID, status: it.status };
  });
  console.log(JSON.stringify(out, null, 2));
  log({ event: out.ok ? "acked" : "ack-refused", id, reason: out.reason });
  if (!out.ok) process.exit(1);
} else if (cmd === "list") {
  const q = readQueue();
  const sim = openProblems();
  console.log(`SIM open: ${sim.length ? sim.join("; ") : "none"}`);
  console.log(JSON.stringify(q.items.map(({ id, goal, status, sessionID, score, waitingOn, fingerprint }) => ({ id, goal, status, sessionID, score, waitingOn, pinned: Boolean(fingerprint) })), null, 2));
} else if (cmd === "tick") {
  const at = rest.indexOf("--id");
  console.log(JSON.stringify(tick(at >= 0 ? rest[at + 1] : undefined)));
} else if (cmd === "serve") {
  for (;;) {
    try { const r = tick(); if (r.status !== "working" && r.status !== "idle") console.log(JSON.stringify(r)); }
    catch (e) { log({ event: "error", error: String(e?.message || e) }); }
    await sleep(15000);
  }
} else {
  console.error("usage: steroids-queue.mjs <add|approve|ack|repin|list|tick|serve>");
  process.exit(64);
}
