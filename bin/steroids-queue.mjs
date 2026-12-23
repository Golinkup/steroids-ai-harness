#!/usr/bin/env node
import { NODE } from '../node-bin.mjs';
// steroids-queue.mjs — up to FREEQUEUE_MAX_ACTIVE tasks at a time (default 3
// K-slot lanes, PERF-SCALE §2a; =1 is the historical one-at-a-time), to 10/10.
// Replaces blind 10-minute re-prompting with a FIFO work queue that survives
// OpenCode restarts (it is a systemd service, not a chat-side timer).
//
//   node ~/bin/steroids-queue.mjs add "fix X" [--checks a b ...] [--session <id>]
//   node ~/bin/steroids-queue.mjs approve <id>   # pins the checks (TTY human, or --auto: harness)
//   node ~/bin/steroids-queue.mjs repin <id>     # a HUMAN re-pins goal/checks on an approved task
//   node ~/bin/steroids-queue.mjs autorepin <id> # harness-only: park a capped item + propose its re-pin (M1)
//   node ~/bin/steroids-queue.mjs ack <id>       # a HUMAN confirms the prose steps
//   node ~/bin/steroids-queue.mjs list
//   node ~/bin/steroids-queue.mjs tick [--id queue-N]  # one pass; --id claims that pending item (busy if all K slots are held)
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
import { activeState, taskFileFor, writeTask, taskFingerprint, taskPolicy, readLedgerTail } from "../evals/harness-score.mjs";
import { appendChained } from "../evals/verdict-chain.mjs"; // wave-33 F1: the park row chains like every other writer
import { isStrengthened } from "../harness/failure-cause.mjs";
import { identity, identityValid } from "../scripts/lock-identity.mjs";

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
// A claim with no fresh ledger row is a stuck worker: it holds an active
// slot forever and blocks the FIFO. Recover it after a TTL.
// TTL 45min (was 30min — PERF-SCALE §2a item 4, wave-12): the worst-case
// single-attempt brain wall is 1263s ≈ 21min (BRAIN_TIMEOUT_MS=420000 ->
// 3x420s+3s retry budget; the loop wall is max(660000, 3xBT+3000)) and the
// worker's brain call is a spawnSync that BLOCKS its heartbeat timer for the
// whole wall, so the TTL must exceed claim-time heartbeat + worst wall or a
// live call gets repinned mid-flight (the double-run window). 45 > 21 with
// margin; 30 could repin a healthy 21-min attempt.
const CLAIM_TTL_MS = Number(process.env.FREEQUEUE_CLAIM_TTL_MS) || 45 * 60 * 1000;
// K-slot claims (PERF-SCALE §2a item 1, wave-12): the queue allows up to
// FREEQUEUE_MAX_ACTIVE concurrently-active items instead of exactly one.
// Default 3 = the lane budget (K=3: ~0.7 GB RAM/lane, 4-core CPU ceiling —
// see infra/lanes/README.md); FREEQUEUE_MAX_ACTIVE=1 restores today's exact
// single-slot behavior (inert rollout + rollback knob). The feeder's inflight
// gate (steroids-feeder.mjs maybeSelfFeed) reads the same var.
const RAW_MAX_ACTIVE = Number(process.env.FREEQUEUE_MAX_ACTIVE);
const MAX_ACTIVE = Number.isFinite(RAW_MAX_ACTIVE) && RAW_MAX_ACTIVE >= 1
  ? Math.floor(RAW_MAX_ACTIVE)
  : 3;
// Orphan-rescue grace (PERF-SCALE §2a K-slot, wave-12): an active item with
// no ledger row at all is "nobody ever worked it" (serve-claimed, or crashed
// before the first heartbeat). A claiming worker heartbeats within ~1s of
// claim, so 45s (~3x the 15s poll) is a wide margin; a shorter grace could
// double-adopt an item whose worker is merely slow to start.
const ORPHAN_GRACE_MS = Number(process.env.FREEQUEUE_ORPHAN_GRACE_MS) || 45000;
// Bounded tail window for the tick's stall-detection ledger read (see tick()).
// The ledger is append-only and the tick only needs the newest rows, so a
// 2 MiB window (~9,800 rows at the observed ~213 B/row — hours of ledger at
// every write rate seen so far, vs the 45-minute claim TTL it must cover)
// keeps the per-tick parse off the queue lock's critical path as the ledger
// grows (growth-scan 2026-12-18: full parses were 62 ms at 6.5 MB).
const LEDGER_TAIL_BYTES = Number(process.env.FREEQUEUE_LEDGER_TAIL_BYTES) || 2 * 1024 * 1024;
// Harness self-approval (owner directive): tick/serve approve + pin proposed
// items themselves and auto-repin stalled ones up to a cap, then claim FIFO.
// STEROIDS_QUEUE_AUTO_APPROVE=0 restores the human-TTY-only path.
const AUTO_APPROVE = process.env.STEROIDS_QUEUE_AUTO_APPROVE !== "0";
const MAX_AUTO_REPINS = 3;
// wave-18 (LETTA-DEEP finding #5): a claim's lease can expire while the worker
// behind it is already gone (crash, OOM, capped release). Auto-repinning those
// burns the MAX_AUTO_REPINS budget on a process that is not coming back — the
// next claim dies the same way (the expired/missed lease treadmill). Park them
// as MISSED instead: terminal for this window, one ledger row, and a deferred
// retry token that re-arms after FREEQUEUE_MISSED_RETRY_MS (default: one claim
// TTL) or an explicit human `repin <id>`.
const MISSED_RETRY_MS = Number(process.env.FREEQUEUE_MISSED_RETRY_MS) || CLAIM_TTL_MS;
// A heartbeat newer than this proves a worker is still alive behind the claim:
// leave the item alone (live-worker-slow-claim) no matter how old the claim is.
const HEARTBEAT_GRACE_MS = Number(process.env.FREEQUEUE_HEARTBEAT_GRACE_MS) || CLAIM_TTL_MS;
// wave-33 (red-team c1/d1, F4): recency needs an UPPER bound — a timestamp this
// far in the FUTURE is skew/forgery, never liveness: absent, so it cannot pin a K-slot forever.
const TS_SKEW_MS = Number(process.env.FREEQUEUE_TS_SKEW_MS) || 5 * 60 * 1000;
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
// wave-13b (LETTA-DEEP #1): the lock carries { pid, startTicks, bootId }
// (JSON) instead of a bare pid, so a reused pid or a rebooted host can never
// pose as the holder; legacy bare-pid locks keep the old pid-alive rule.
function withLock(fn, { tries = 300, waitMs = 20, staleMs = 10000 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const fd = fs.openSync(LOCK, "wx");
      try { fs.writeSync(fd, JSON.stringify(identity() || { pid: process.pid })); } finally { fs.closeSync(fd); }
      try { return fn(); } finally { try { fs.unlinkSync(LOCK); } catch { /* already gone */ } }
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(LOCK);
        // Owner is current-format JSON { pid, startTicks?, bootId? } or a
        // legacy bare pid; both must parse to a holder or the lock is stale.
        const raw = fs.readFileSync(LOCK, "utf8");
        let owner = null;
        try {
          const j = JSON.parse(raw);
          if (j && typeof j === "object" && Number.isInteger(j.pid) && j.pid) owner = j;
          else if (Number.isInteger(j) && j) owner = { pid: j };
        } catch {
          const n = Number(raw);
          if (Number.isInteger(n) && n) owner = { pid: n };
        }
        // Stale: no owner, owner gone, owner's pid reused (identity mismatch),
        // or silent past the window. Identity mismatch covers PID wrap and
        // reuse-after-crash, which a pid-alive check alone cannot see.
        if (!owner || !pidAlive(owner.pid)
            || (owner.startTicks !== undefined && !identityValid(owner))
            || Date.now() - st.mtimeMs > staleMs) {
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
  // BUG-2 fix (PERF-SCALE §2a item 3): the fixed `.tmp` name was only safe
  // while every writer held queue.lock AND no hold could outlive the
  // stale-steal threshold. A stale-steal (or any >staleMs hold) lets two
  // writers rename the same tmp over each other; pid+random makes cross-
  // process tmp collisions impossible even if that assumption ever breaks.
  const tmp = `${QUEUE}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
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

// BUG-1 (PERF-SCALE §2a item 2): this is a 10s spawnSync and withLock's
// stale-steal threshold is 10s — it must NEVER run inside withLock (a slow
// probe lets a second lane steal queue.lock mid-claim -> double-claim).
// tick() therefore defers session-needing claims, resolves the session
// OUTSIDE the lock, and re-validates on re-entry (fencing).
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

// Claimant identity for the K-slot adoption fence (PERF-SCALE §2a, wave-12):
// every claim stamps `claimedBy` on the item so other lanes never adopt an
// item this caller is actively heartbeating. Lane workers export
// FREEQUEUE_CLAIM_AS=lane:<id> for their `tick` CLI children; `serve` and
// manual ticks stamp their own identity. Lane-stamped items are re-adoptable
// only by the same lane; serve/tty/legacy claims stay adoptable by anyone
// (the classic serve-claims, worker-adopts handshake).
const claimIdentity = () => process.env.FREEQUEUE_CLAIM_AS
  || (process.argv[2] === "serve" ? "serve" : `tty:${process.pid}`);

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
// run in $HOME and can never pass; claiming them burns 45-min leases in an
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

// wave-18: the newest worker-heartbeat row for one item, or 0. Heartbeats are
// the only proof a worker is still alive behind a claim (steroids-worker.mjs
// appendHeartbeat: source "worker-heartbeat", every LEASE_TTL/3 while it holds
// the item). Other ledger rows (ratings, gates) do NOT count as liveness.
// wave-33 (F4): future-dated rows beyond TS_SKEW_MS are skew/forgery — absent.
function latestHeartbeatTs(it, rows, now) {
  let ts = 0;
  for (const r of rows) {
    if (r.taskId !== it.id || r.source !== "worker-heartbeat") continue;
    if (r.sessionID && it.sessionID && r.sessionID !== it.sessionID) continue;
    const t = Date.parse(r.ts || "") || 0;
    if (t > now + TS_SKEW_MS) { console.error(`steroids-queue: future-dated heartbeat row ignored (ts ${r.ts} for ${it.id})`); continue; }
    if (t > ts) ts = t;
  }
  return ts;
}

// Worker state answers "is anything alive behind this claim" (capped releases,
// recorded brain failures). Missing file = no worker on this box = gone.
function readWorkerState() {
  try { return JSON.parse(fs.readFileSync(path.join(STATE, "worker-state.json"), "utf8")); }
  catch { return null; }
}

// Classify an EXPIRED claim (wave-18 brief): the brain call is no longer in
// flight when there is no fresh heartbeat AND nothing recorded to repin against.
//   dead-worker-mid-claim  -> gone: no heartbeat, no lastFailures entry
//   live-worker-slow-claim -> NOT gone: heartbeat fresh (within grace)
//   genuine task failure   -> NOT gone: the worker recorded a failure (the
//                             brainErrTail rides in lastFailures[id], root first)
//   capped release         -> gone for this window: the worker set cappedIds[id]
//                             and will not re-adopt it until its next window, so
//                             a repin would only burn (muse-ember class).
function workerGoneFromClaim(it, rows, now, wstate) {
  const hbTs = latestHeartbeatTs(it, rows, now);
  if (hbTs && now - hbTs <= HEARTBEAT_GRACE_MS) return false;
  if (wstate?.cappedIds?.[it.id]) return true;
  const failures = wstate?.lastFailures?.[it.id];
  return !(Array.isArray(failures) && failures.length > 0);
}

function tick(wantId = null) {
  // Claiming is a read-modify-write: two `tick` calls from the service and a
  // manual run could both claim the same item. Do it under the lock.
  // K-slot (PERF-SCALE §2a item 1): with FREEQUEUE_MAX_ACTIVE > 1 up to that
  // many items are active at once and a plain tick claims one pending item per
  // pass while any slot is free; FREEQUEUE_MAX_ACTIVE=1 keeps today's exact
  // single-slot behavior (inert rollout + rollback knob).
  // BUG-1 fix (PERF-SCALE §2a item 2): pickSession() is a 10s spawnSync and
  // withLock's stale-steal threshold is 10s — running the probe INSIDE the
  // lock lets a second lane steal queue.lock mid-claim and double-claim. So
  // phase 1 (below) only decides; when the item to claim lacks a sessionID it
  // defers, the session is resolved OUTSIDE the lock, and phase 2 re-enters
  // and re-validates (fencing) before mutating: a claim superseded while the
  // probe ran is reported busy, never duplicated.
  const stalled = [];
  const missed = [];
  const rearmed = [];
  const autoApproved = [];
  const autoRepinned = [];
  const who = claimIdentity();
  let probe = null; // { id } — a claimable pending item that needs a session
  let claim = withLock(() => {
    const q = readQueue();
    const now = Date.now();
    // Stall detection only ever looks for the newest row per active item, so
    // read a bounded tail instead of the whole file (see LEDGER_TAIL_BYTES).
    const rows = readLedgerTail(LEDGER, { maxBytes: LEDGER_TAIL_BYTES });
    const wstate = readWorkerState();
    let recovered = false;
    // Deferred missed-retry tokens first: "terminal for this window" ends when
    // the retry time is due. autoRepins is untouched, so a genuinely failing
    // item still hits the MAX_AUTO_REPINS cap on the repin path; a malformed
    // token (no retryAt) never re-arms and waits for a human repin instead.
    for (const it of q.items) {
      if (it.status !== "missed") continue;
      const due = Date.parse(it.deferred?.retryAt || "") || 0;
      if (due && now >= due) {
        it.status = "pending";
        it.rearmedAt = new Date(now).toISOString();
        rearmed.push(it.id);
        recovered = true;
      }
    }
    // Lease recovery next. A queued tab (`ses_queue_<id>`) has no live session
    // to settle it; without a lease it stays `active` forever and jams the
    // queue. A fresh ledger row means somebody is still rating it.
    for (const it of q.items) {
      if (it.status !== "active") continue;
      const claimed = Date.parse(it.claimedAt || it.startedAt || it.createdAt || '') || 0;
      let last = claimed;
      for (const r of rows) {
        if (r.taskId !== it.id) continue;
        if (r.sessionID && it.sessionID && r.sessionID !== it.sessionID) continue;
        const ts = Date.parse(r.ts || '') || 0;
        if (ts > now + TS_SKEW_MS) continue; // wave-33 F4: a future row never extends the lease
        if (ts > last) last = ts;
      }
      if (now - last > CLAIM_TTL_MS) {
        if (workerGoneFromClaim(it, rows, now, wstate)) {
          // Missed-park: the worker is gone and there is nothing recorded to
          // repin against. Terminal for this window; the deferred token re-arms
          // it (or a human `repin <id>` re-claims it now). One ledger row, no
          // repin burn.
          it.status = "missed";
          it.missedAt = new Date(now).toISOString();
          it.missedReason = `lease expired: no worker heartbeat within grace, no brain failure recorded`;
          it.deferred = { reason: "missed-park", at: it.missedAt, retryAt: new Date(now + MISSED_RETRY_MS).toISOString() };
          // wave-33 F1 (red-team c1b): chained like every other ledger writer — a RAW append here
          // broke verifyChain after ANY missed park on the designed recovery path.
          appendChained(LEDGER, [{ ts: it.missedAt, taskId: it.id, ...(it.sessionID ? { sessionID: it.sessionID } : {}), source: "missed-park", reason: it.missedReason, retryAt: it.deferred.retryAt, pid: process.pid }]);
          missed.push(it.id);
        } else {
          it.status = "stalled";
          it.stalledAt = new Date().toISOString();
          it.stallReason = `no ledger row within ${Math.round(CLAIM_TTL_MS / 60000)} min of claim`;
          stalled.push(it.id);
        }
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
    const actives = q.items.filter((i) => i.status === "active");
    const persist = recovered || drained;
    // Claim mutation shared by every branch that turns a pending item active.
    const claimItem = (it) => {
      it.status = "active";
      it.claimedBy = who;
      it.startedAt = new Date().toISOString();
      it.claimedAt = it.startedAt;
      writeQueue(q);
      return { item: { ...it }, fresh: true };
    };
    // A lane-stamped item is only re-adoptable by its own lane; serve/tty/
    // legacy claims stay adoptable by anyone (classic handshake).
    const adoptable = (it) => !it.claimedBy
      || !String(it.claimedBy).startsWith("lane:")
      || it.claimedBy === who;
    if (wantId) {
      const held = actives.find((i) => i.id === wantId);
      if (held) {
        if (persist) writeQueue(q);
        // Claim-by-id on an active item: report it, never steal it.
        return { item: { ...held }, fresh: false };
      }
      if (actives.length >= MAX_ACTIVE) {
        if (persist) writeQueue(q);
        return { busy: true, activeId: actives[0].id, adoptable: false,
          sessionID: actives[0].sessionID ?? null, fingerprint: actives[0].fingerprint ?? null };
      }
      const next = q.items.find((i) => i.id === wantId && i.status === "pending");
      if (!next) {
        if (persist) writeQueue(q);
        return { missing: true, id: wantId };
      }
      if (next.sessionID) return claimItem(next);
      probe = { id: next.id };
      if (persist) writeQueue(q);
      return { deferred: true };
    }
    if (MAX_ACTIVE > 1) {
      if (actives.length >= MAX_ACTIVE) {
        // All slots held: report the first active for status, but NOT
        // adoptable — a plain tick must not hand a live lane's item to
        // another lane (double-work). Recovery of a dead holder is the
        // queue's stall->repin path, unchanged.
        if (persist) writeQueue(q);
        return { busy: true, activeId: actives[0].id, adoptable: false,
          sessionID: actives[0].sessionID ?? null, fingerprint: actives[0].fingerprint ?? null };
      }
      // Orphan rescue: an active nobody ever WORKED — no ledger row for it
      // at all, and claimed longer ago than ORPHAN_GRACE_MS — is adoptable
      // by anyone whose fence allows it (serve-claimed, or crashed before
      // the first heartbeat). First-writer-wins: the adoption stamp lands
      // under this same lock hold, so only one lane ever adopts an item.
      // A lane mid spawnSync wall has no fresh rows but DOES have its
      // claim-time heartbeat row, so it is never an orphan; lane-claimed
      // items are fenced by claimedBy regardless.
      const claimedAtOf = (it) => Date.parse(it.claimedAt || it.startedAt || it.createdAt || '') || 0;
      const hasRow = (it) => rows.some((r) => r.taskId === it.id);
      const orphan = actives.find((it) => adoptable(it) && !hasRow(it)
        && now - claimedAtOf(it) > ORPHAN_GRACE_MS);
      if (orphan) {
        orphan.claimedBy = who;
        writeQueue(q);
        return { item: { ...orphan }, fresh: false };
      }
      // Fill free slots from the pending head (one claim per tick) before
      // reporting: a pending item must never starve behind a reported
      // active (every fresh ticker would re-target the same adoptable item).
      const next = q.items.find((i) => i.status === "pending");
      if (next) {
        if (next.sessionID) return claimItem(next);
        probe = { id: next.id };
        if (persist) writeQueue(q);
        return { deferred: true };
      }
      // Nothing to fill or claim: report the first active this caller can
      // adopt (its own lane's item -> working/done marking), else busy.
      if (actives.length) {
        const target = actives.find(adoptable);
        if (target) {
          if (target.claimedBy !== who) { target.claimedBy = who; writeQueue(q); }
          else if (persist) writeQueue(q);
          return { item: { ...target }, fresh: false };
        }
        if (persist) writeQueue(q);
        return { busy: true, activeId: actives[0].id, adoptable: false,
          sessionID: actives[0].sessionID ?? null, fingerprint: actives[0].fingerprint ?? null };
      }
      if (persist) writeQueue(q);
      return recovered ? { recoveredOnly: true } : null;
    }
    // MAX_ACTIVE === 1: today's exact single-slot path (inert rollout).
    const active = actives[0];
    if (active) {
      if (persist) writeQueue(q);
      // Fence even in single-slot mode: after a lane era, items carry
      // claimedBy stamps and a foreign lane's live item must never be
      // adopted here (a dead lane's item recovers via stall->repin). No-
      // stamp items behave exactly as today.
      if (!adoptable(active)) {
        return { busy: true, activeId: active.id, adoptable: false,
          sessionID: active.sessionID ?? null, fingerprint: active.fingerprint ?? null };
      }
      return { item: { ...active }, fresh: false };
    }
    const next = q.items.find((i) => i.status === "pending");
    if (!next) {
      if (persist) writeQueue(q);
      return recovered ? { recoveredOnly: true } : null;
    }
    if (next.sessionID) return claimItem(next);
    probe = { id: next.id };
    if (persist) writeQueue(q);
    return { deferred: true };
  });
  // BUG-1 fix, phase 2: resolve the session OUTSIDE the lock (see the header
  // comment), then re-validate under the lock before claiming (fencing).
  if (claim && claim.deferred) {
    const probeId = probe.id;
    const sessionId = pickSession() || `ses_queue_${probeId}`;
    claim = withLock(() => {
      const q = readQueue();
      const it = q.items.find((i) => i.id === probeId);
      const actives = q.items.filter((i) => i.status === "active");
      if (!it || it.status !== "pending" || actives.length >= MAX_ACTIVE) {
        // Superseded while the probe ran (another lane claimed it, or the
        // slots filled): never double-claim — report busy instead.
        const holder = it && it.status === "active" ? it : actives[0];
        return { busy: true, activeId: holder ? holder.id : null, adoptable: false,
          sessionID: holder ? holder.sessionID ?? null : null,
          fingerprint: holder ? holder.fingerprint ?? null : null };
      }
      it.sessionID ||= sessionId;
      it.claimedBy = who;
      it.status = "active";
      it.startedAt = new Date().toISOString();
      it.claimedAt = it.startedAt;
      writeQueue(q);
      return { item: { ...it }, fresh: true };
    });
  }
  for (const id of stalled) log({ event: "stalled", id, reason: "claim lease expired" });
  for (const id of missed) log({ event: "missed", id, reason: "lease expired with no live worker; deferred retry token parked" });
  for (const id of rearmed) log({ event: "rearmed", id, reason: "deferred missed-retry token due" });
  for (const id of autoApproved) log({ event: "approved", id, by: "harness-auto" });
  for (const id of autoRepinned) log({ event: "repinned", id, by: "harness-auto-repin" });
  if (!claim) return { status: "idle", summary: "queue empty" };
  // busy carries adoptable so a worker never adopts a foreign lane's item;
  // envelopes predating the field (no key) keep the old adopt behavior.
  if (claim.busy) return { status: "busy", activeId: claim.activeId,
    adoptable: claim.adoptable !== false,
    sessionID: claim.sessionID ?? null, fingerprint: claim.fingerprint ?? null };
  if (claim.missing) return { status: "not-pending", id: claim.id };
  if (claim.recoveredOnly) return { status: "recovered", ids: [...stalled, ...missed, ...rearmed] };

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
    return { status: "claimed", id: item.id, sessionID: item.sessionID, fingerprint: item.fingerprint };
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
      return { status: "working", id: item.id, score, gate: "closed", reason: why, sessionID: item.sessionID, fingerprint: item.fingerprint };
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
  return { status: "working", id: item.id, score, checks: item.checks.length, sessionID: item.sessionID, fingerprint: item.fingerprint };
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
} else if (cmd === "autorepin") {
  // wave-15 M1 (harness path, no TTY — same trust level as `approve --auto`):
  // called by the worker when a goal-attempts cap classified as INFRA under the
  // per-item ceiling (WORKER_MAX_AUTORELEASE). Parks the capped item and
  // creates a NEW proposed item carrying the SAME checks (strengthen-only
  // guard, never weakened) + the failure context. The original's fingerprint
  // is never touched: the new item gets a fresh one through the normal approve
  // flow, so "fingerprint changes are human-only" holds. A weakened re-pin is
  // refused here even though the worker only ever re-proposes the parent's own
  // checks — the guard is the invariant any future caller must pass.
  const id = rest[0];
  if (!id || id.startsWith("--")) {
    console.error('usage: steroids-queue.mjs autorepin <id> --cause infra --pattern <p> --evidence "<tail>"');
    process.exit(64);
  }
  const flag = (n) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
  const out = withLock(() => {
    const q = readQueue();
    const it = q.items.find((i) => i.id === id);
    if (!it) return { ok: false, reason: "no such item" };
    if (!["active", "stalled"].includes(it.status)) {
      return { ok: false, reason: `status is ${it.status}, only active/stalled items can be auto-repinned` };
    }
    if (!isStrengthened(it.checks, it.checks)) return { ok: false, reason: "re-pin would weaken the checks" };
    const now = new Date().toISOString();
    const evidence = String(flag("evidence") || "").slice(0, 400);
    const pattern = flag("pattern") || "";
    // Never hand out an id that some other write already used (same as `add`).
    const maxUsed = q.items.reduce((m, i) => Math.max(m, Number(String(i.id).replace(/\D+/g, "")) || 0), 0);
    q.nextId = Math.max(Number(q.nextId) || 1, maxUsed + 1);
    const item = {
      id: `queue-${q.nextId}`,
      // Failure context rides in the goal so the brain prompt sees it with zero
      // extra wiring; the fresh fingerprint makes the re-pin auditable apart.
      goal: `${it.goal}\n\n[auto-repin after infra cap${pattern ? ` (${pattern})` : ""} — previous attempts failed on: ${evidence}]`,
      checks: it.checks,
      workdir: it.workdir,
      // Policy inherited verbatim: lowering a threshold after a failure would
      // be weakening; only a human `repin` may change it.
      threshold: it.threshold, parityThreshold: it.parityThreshold,
      requireEvidence: it.requireEvidence, requireParity: it.requireParity,
      allowProse: it.allowProse,
      sessionID: null,
      status: "proposed", createdAt: now,
      failureContext: evidence || undefined,
      provenance: { source: "auto-release", parent: it.id, cause: flag("cause") || null, pattern: pattern || null, at: now },
    };
    q.nextId += 1;
    q.items.push(item);
    it.status = "waiting";
    it.waitingOn = [`auto-released (infra cap): re-pin proposed as ${item.id}`];
    it.waitingSince = now;
    writeQueue(q);
    return { ok: true, id: item.id, parked: it.id, checks: item.checks.length };
  });
  console.log(JSON.stringify(out, null, 2));
  log({ event: out.ok ? "autorepinned" : "autorepin-refused", id, repin: out.id, reason: out.reason });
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
    // busy is the normal "all K slots held" state under lanes (PERF-SCALE
    // §2a): logging it every 15s would spam the journal, like working/idle.
    try { const r = tick(); if (r.status !== "working" && r.status !== "idle" && r.status !== "busy") console.log(JSON.stringify(r)); }
    catch (e) { log({ event: "error", error: String(e?.message || e) }); }
    await sleep(15000);
  }
} else {
  console.error("usage: steroids-queue.mjs <add|approve|ack|repin|autorepin|list|tick|serve>");
  process.exit(64);
}
