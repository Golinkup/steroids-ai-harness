#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { NODE } from "../node-bin.mjs";
import { redactSecrets } from "../harness/denylist.mjs";
import { decideAutoRelease } from "../harness/failure-cause.mjs";
import { maybeSelfFeed } from "./steroids-feeder.mjs";
import { appendChained } from "../evals/verdict-chain.mjs";
import { ensembleK, leaseFitK, runBestOfK } from "../scripts/ensemble.mjs"; // wave-23 (#2)
import { identity, holderLive } from "../scripts/lock-identity.mjs";
import { accrueAttemptCost } from "../scripts/cost-meter.mjs";

// steroids-worker.mjs — one resident worker drains the queue for up to 24h.
// bin/steroids-queue.mjs serve owns claims; this process owns execution via
// scripts/work-loop.mjs. spawnSync keeps one work-loop in flight; worker.lock
// (O_EXCL, NOT queue.lock) keeps one worker alive. Task identity lives on disk,
// so a restart resumes from the checkpoint instead of memory.
//
//   node bin/steroids-worker.mjs                     # resident (systemd entrypoint)
//   node bin/steroids-worker.mjs --status            # read-only state + lock
//   node bin/steroids-worker.mjs --dry-run --goal X  # simulate tick/resume; no spawn, no disk writes
//
// Env: WORKER_POLL_MS(15000), WORKER_BUDGET_MS(86400000), WORKER_GOAL,
//      WORKER_STATE_DIR, WORKER_LOCK_STALE_MS, WORK_LOOP_TIMEOUT_MS,
//      FREEQUEUE_CLAIM_TTL_MS, WORKER_BRAIN_ERR_TAIL_CHARS(2000),
//      WORKER_LANE_ID (K-slot lane identity, PERF-SCALE §2a; see below),
//      WORKER_MAX_AUTORELEASE(2).
//      Secrets are never read or printed here.
//
// K-slot lanes (PERF-SCALE §2a, wave-12): the queue allows up to
// FREEQUEUE_MAX_ACTIVE concurrent actives (default 3); each lane is one
// worker process with its OWN WORKER_STATE_DIR (own worker.lock +
// worker-state.json — lanes never fight over each other's lock) and a
// WORKER_LANE_ID stamped as `claimedBy` on every claim it drives, so no lane
// adopts another lane's in-flight item. See infra/lanes/ for the unit
// template + drop-ins (owner enables; nothing there is auto-installed).

const HOME = process.env.HOME || "/home/twigrapper";
const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.resolve(HERE, "..");
const QUEUE_MJS = path.join(HERE, "steroids-queue.mjs");
const WORK_LOOP = path.join(REPO, "scripts", "work-loop.mjs");
const STATE_DIR = process.env.WORKER_STATE_DIR
  ? path.resolve(process.env.WORKER_STATE_DIR)
  : path.join(HOME, ".local/state/steroids-247");
const STATE_FILE = path.join(STATE_DIR, "worker-state.json");
const LOCK = path.join(STATE_DIR, "worker.lock"); // separate from queue.lock
// Canonical queue state (HOME-based, like steroids-queue.mjs): lane
// WORKER_STATE_DIRs hold worker.lock/worker-state.json, NOT queue.json.
const QUEUE_JSON = path.join(HOME, ".local/state/steroids-247/queue.json");
// Lane identity (PERF-SCALE §2a): stamped as `claimedBy` on every queue
// claim this worker drives (via FREEQUEUE_CLAIM_AS on its `tick` children),
// so other lanes never adopt this lane's in-flight item. The systemd lane
// template sets WORKER_LANE_ID=lane-%i (stable across restarts); a manual
// run falls back to its pid.
const LANE_ID = process.env.WORKER_LANE_ID ? `lane:${process.env.WORKER_LANE_ID}` : `lane:${process.pid}`;
const POLL_MS = Number(process.env.WORKER_POLL_MS) || 15000;
const BUDGET_MS = Number(process.env.WORKER_BUDGET_MS) || 86400000;
// 45min default, mirroring steroids-queue.mjs CLAIM_TTL_MS (PERF-SCALE §2a
// item 4): worst-case brain wall ≈ 21min with the heartbeat timer blocked
// inside spawnSync — the TTL must exceed claim-heartbeat + worst wall or a
// live call gets repinned mid-flight. Both sides read the same env var.
const LEASE_TTL_MS = Number(process.env.FREEQUEUE_CLAIM_TTL_MS) || 45 * 60 * 1000;
const LOCK_STALE_MS = Number(process.env.WORKER_LOCK_STALE_MS) || 30 * 60 * 1000;
const WORK_LOOP_TIMEOUT_MS = Number(process.env.WORK_LOOP_TIMEOUT_MS) || 30 * 60 * 1000;
const LEDGER = path.join(HOME, ".harness-completion.jsonl");
const HEARTBEAT_MS = Math.max(1000, Math.floor(LEASE_TTL_MS / 3));
const MAX_GOAL_ATTEMPTS = Number(process.env.WORKER_MAX_GOAL_ATTEMPTS) || 5;
// wave-15 M1: hard ceiling on policy-gated auto-releases per item per window
// (drop-in ships 2; 0 = kill switch: caps always park, the pre-wave-15 path).
const MAX_AUTO_RELEASE = process.env.WORKER_MAX_AUTORELEASE === undefined
  ? 2 : Math.max(0, Number(process.env.WORKER_MAX_AUTORELEASE) || 0);
const MAX_CALLS = Number(process.env.WORKER_MAX_CALLS) || 0; // 0 = unlimited
const MAX_COST_USD = Number(process.env.WORKER_MAX_COST_USD) || 0; // 0 = off
const HARNESS_DIR = [process.env.HARNESS_DIR, path.join(REPO, "harness"),
  path.join(HOME, ".steroids/harness")].find((d) => d && fs.existsSync(path.join(d, "auto-rate.mjs")));
const TASK_DIR = path.join(HOME, "HARNESS-TASKS");
const RUN_MJS = HARNESS_DIR && path.join(HARNESS_DIR, "run.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

// Keep a claimed item's lease fresh in the SAME ledger the queue service reads
// (bin/steroids-queue.mjs:270-287). A distinct source keeps it out of scoring.
function appendHeartbeat(taskId, sessionID, fingerprint) {
  if (!taskId) return false;
  const row = { ts: nowIso(), taskId, ...(sessionID ? { sessionID } : {}),
    source: "worker-heartbeat", ...(fingerprint ? { taskFingerprint: fingerprint } : {}),
    pid: process.pid };
  // Chained like every ledger writer: an unchained row between two chained
  // rows would break the chain's contiguity rule (see evals/verdict-chain.mjs).
  appendChained(LEDGER, [row]);
  return true;
}

function readLock() {
  try {
    const h = JSON.parse(fs.readFileSync(LOCK, "utf8"));
    return Number.isInteger(h.pid) && Number.isFinite(h.at) ? h : null;
  } catch { return null; } // missing or malformed: recoverable
}

// wave-13a (LETTA-DEEP #2): every heartbeat/tick must PROVE lock ownership first.
// Identity = all lock fields except the mutable `at`: pid+startedAt+startTicks+
// bootId since wave-13b (LETTA-DEEP #1), so ownsLock() rejects a reused pid.
function lockIdentity(h) {
  if (!h) return null;
  const { at: _at, ...identity } = h;
  return identity;
}
let MY_IDENTITY = null;
function ownsLock() {
  const id = lockIdentity(readLock());
  if (!id || !MY_IDENTITY) return false;
  return Object.entries(MY_IDENTITY).every(([k, v]) => id[k] === v);
}

// O_EXCL create; take over a dead, silent, or identity-broken holder (pattern:
// steroids-queue.mjs). wave-13b (LETTA-DEEP #1): the lock carries
// { pid, startTicks, bootId } on top of { at, startedAt }, and liveness is
// verified against all three — a reused pid or a rebooted host is stale, not
// "alive". MY_IDENTITY (captured post-acquire) then feeds the W13a gates.
function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const ident = identity(process.pid); // { pid, startTicks, bootId } | null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, at: Date.now(), startedAt: nowIso(), ...ident }), { flag: "wx" });
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const h = readLock();
      // Own or verifiably live holder: fresh + alive + (legacy pid-alive OR
      // intact startTicks/bootId identity). Same-pid locks from a previous
      // process fail identityValid and get reaped instead of adopted.
      const live = h && holderLive(h, { maxAgeMs: LOCK_STALE_MS });
      if (live) return false;
      try { fs.unlinkSync(LOCK); } catch { /* lost race: retry */ }
    }
  }
  return false;
}
function heartbeat() {
  if (!ownsLock()) return false; // stolen: never steal the lock back
  const h = readLock();
  fs.writeFileSync(LOCK, JSON.stringify({ ...h, at: Date.now() }));
  return true;
}
function releaseLock() {
  // ownsLock(): same pid AND same process identity — a reused pid must never
  // delete a lock it did not create (wave-13b, LETTA-DEEP #1).
  if (ownsLock()) {
    try { fs.unlinkSync(LOCK); } catch { /* already gone */ }
  }
}

function freshState() {
  const started = Date.now();
  return {
    version: 1,
    startedAt: new Date(started).toISOString(),
    deadlineAt: new Date(started + BUDGET_MS).toISOString(),
    budgetMs: BUDGET_MS,
    goal: process.env.WORKER_GOAL || null,
    lastTick: null,
    currentTaskId: null,
    currentSessionID: null,
    currentFingerprint: null,
    lastRunTaskId: null,
    resumeCount: 0,
    goalAttempts: {},
    cappedIds: {},
    autoReleases: {}, // wave-15 M1: per-item auto-release count (per window)
    lastFailures: {},
    lastFailureSignal: {}, // wave-33 F2: structured brain-death proof per item (cap-time corroboration)
    calls: 0,
    costUsd: 0,
    stopped: null,
  };
}
function readStateFile() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!s || s.version !== 1 || !s.startedAt) return freshState();
    return { ...freshState(), ...s };
  } catch { return freshState(); }
}
function loadState() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const s = readStateFile();
  if (!Number.isFinite(Date.parse(s.deadlineAt))) {
    s.deadlineAt = new Date(Date.parse(s.startedAt) + (s.budgetMs || BUDGET_MS)).toISOString();
  }
  // An expired deadline means a NEW 24h window on a fresh start. This prevents
  // a Restart=always service from hot-looping on budget-exhausted forever.
  if (Date.parse(s.deadlineAt) <= Date.now()) {
    console.log(JSON.stringify({ event: "fresh-window", reason: "expired-deadline", previousDeadlineAt: s.deadlineAt }));
    return freshState();
  }
  return s;
}
function saveState(s) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  fs.renameSync(tmp, STATE_FILE);
}

// `tick` prints exactly one JSON line; adopt the active id when the queue
// service claimed it (it claims but never executes an agent).
function queueTick(taskId) {
  const args = [QUEUE_MJS, "tick"];
  if (taskId) args.push("--id", taskId);
  // FREEQUEUE_CLAIM_AS stamps this lane's identity on any claim the child
  // drives (claimedBy on the queue item) — the K-slot adoption fence.
  const r = spawnSync(NODE, args, { cwd: REPO, encoding: "utf8", timeout: 60000,
    env: { ...process.env, FREEQUEUE_CLAIM_AS: LANE_ID } });
  if (r.error) throw r.error;
  const line = String(r.stdout || "").trim().split(/\r?\n/).reverse().find((l) => l.startsWith("{"));
  if (!line) throw new Error(`queue tick gave no JSON (exit ${r.status})`);
  return JSON.parse(line);
}

function decide(tick, state) {
  const held = state.currentTaskId;
  if (tick.status === "done" && held) return { action: "cleared", run: null, taskId: null };
  // not-pending while holding an id = that item finished or died elsewhere; a
  // stale hold blocks self-feed and idles the worker on a dead id. Clear it.
  if (held && tick.status === "not-pending") return { action: "cleared", run: null, taskId: null };
  // Capped this window: refuse every branch that would touch it. release() left
  // the queue item active; re-adoption would heartbeat the lease fresh forever
  // (15s adopt->cap spin), so the queue's stall->repin could never park it.
  const cappedHit = state.cappedIds?.[tick.id || tick.activeId];
  if (cappedHit) return { action: "none", run: null, taskId: null };
  if (tick.status === "claimed") {
    const id = tick.id || held;
    return { action: "claimed", run: id, taskId: id, sessionID: tick.sessionID, fingerprint: tick.fingerprint };
  }
  // K-slot (PERF-SCALE §2a): a busy item stamped adoptable:false is held by
  // another live lane — never adopt it (double-work); idle instead. The
  // queue only hands out adoptable:true busy items (serve-claimed/legacy),
  // and envelopes predating the field keep today's adopt behavior.
  if (tick.status === "busy" && tick.activeId && tick.adoptable !== false) {
    if (tick.activeId === state.lastRunTaskId) return { action: "none", run: null, taskId: held };
    return { action: held === tick.activeId ? "none" : "adopted", run: tick.activeId, taskId: tick.activeId,
      sessionID: tick.sessionID, fingerprint: tick.fingerprint };
  }
  if (tick.status === "working" && tick.id) {
    // Queue service claimed an item but never executes it. Adopt it so the
    // worker drives the brain + executed checks. Finished items never reach
    // here (tick returns done/not-pending), so failed items correctly retry.
    return { action: held === tick.id ? "resumed" : "adopted", run: tick.id, taskId: tick.id,
      sessionID: tick.sessionID, fingerprint: tick.fingerprint };
  }
  if (held && state.resumePending && tick.status === "working") {
    return { action: "resumed", run: held, taskId: held };
  }
  return { action: "none", run: null, taskId: held };
}

// wave-10 (day4-9 follow-up 1): the tick journal carried only brainExit, so
// every stall diagnosis (the 200s truncation, rate-limit retries) needed
// opencode.log forensics. The brain's stderr is already captured here and
// thrown away; carry a bounded, denylist-redacted tail into the tick record +
// lastFailures so journalctl alone can answer "why did this item stall".
// loop-agent already caps its own diagnostics (brain tail 400 chars, model
// echo 200 chars), so its stderr is small; spawnSync's default 1MB maxBuffer
// bounds what can ever be captured, and this re-caps for the journal.
const BRAIN_ERR_TAIL_CHARS = Number(process.env.WORKER_BRAIN_ERR_TAIL_CHARS) || 2000;

/** The WHY of a failed brain step, or null when the brain step succeeded. */
function brainFailureTail(brain) {
  if (!brain || brain.status === 0) return null; // success: stderr is progress noise
  const head = `exit ${brain.status ?? "null"}`
    + (brain.signal ? ` signal ${brain.signal}` : "")
    + (brain.error ? ` error ${String(brain.error.code || brain.error.message || brain.error)}` : "");
  const raw = String(brain.stderr || "").trim();
  if (!raw) return redactSecrets(head).slice(0, BRAIN_ERR_TAIL_CHARS) || null;
  // The exit context is kept in full; the stderr tail gets the remaining cap,
  // so a huge stderr can never push the reason out of the journal line. The
  // final slice keeps the END: redaction can grow a string ([redacted] is
  // longer than the token it replaces), and the reason lives at the end.
  const budget = Math.max(0, BRAIN_ERR_TAIL_CHARS - head.length - 3); // " — "
  const tail = raw.split(/\r?\n/).slice(-24).join("\n").slice(-budget);
  const text = redactSecrets(`${head} — ${tail}`).trim();
  if (!text) return null;
  return text.length > BRAIN_ERR_TAIL_CHARS ? text.slice(-BRAIN_ERR_TAIL_CHARS) : text;
}

// Drive the claimed harness item directly: run the brain once toward the goal,
// then execute the item's PINNED checks via the harness's own auto-rate + gate.
// The worker never declares DONE — only the queue service does, on a passing gate.
async function workClaimedItem(id, sessionID, fingerprint) {
  if (!HARNESS_DIR || !RUN_MJS) throw new Error("harness auto-rate/run.mjs not found");
  if (!sessionID) {
    // Canonical HOME-based queue state: a lane's WORKER_STATE_DIR holds only
    // worker.lock/worker-state.json, never queue.json (PERF-SCALE §2a item 5).
    const q = JSON.parse(fs.readFileSync(QUEUE_JSON, "utf8"));
    const item = (q.items || {})[id] || Object.values(q.items || {}).find((x) => x.id === id);
    sessionID = item?.sessionID || `ses_queue_${id}`;
    fingerprint = fingerprint || item?.fingerprint || null;
  }
  const taskFile = path.join(TASK_DIR, `${sessionID}.json`);
  const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
  const goal = task.goal || stateGoal() || "";
  // wave-23 (#2 BEST): best-of-K ensemble. K=1 (default) falls through to the
  // original serial spawn below — byte-identical, the rollback knob. K>1 runs
  // K framed attempts on isolated copies of the workdir; the SAME executed
  // checks arbitrate; the first passing attempt is adopted, all-fail keeps the
  // best attempt's failures as retry context (never auto-closes below gate).
  let brain;
  let ensemble = null;
  const K = await ensembleKFor(task);
  if (K > 1) {
    const ens = await runBestOfK({
      k: K,
      workdir: REPO, // the cwd the brain writes toward — same as the serial path
      prevFailures: readLastFailures(id),
      buildPrompt: (framing, prev) => ensemblePrompt(goal, task.checks, prev, framing),
      spawnBrain: (dir, promptText, n, env) => spawnLoopAgentIn(dir, id, n, promptText, env),
      executeChecks: (dir, n, env) => runPinnedChecksIn(task, dir, sessionID, id, env),
    });
    ensemble = { k: ens.attempts.length, adopted: ens.adopted, winningAttempt: ens.winningAttempt,
      brainCalls: ens.brainCalls, best: ens.best, attempts: ens.attempts };
    // The ensemble owns the brain result even when no attempt spawned (copy/
    // prompt blew up): falling through to the serial spawn would write the
    // REAL workdir after K isolated failures — isolation and cost accounting
    // both demand no fall-through here.
    brain = ens.brain || { status: null,
      stderr: `ensemble: no brain result (${ens.attempts.map((a) => a.reason || `exit ${a.brainExit}`).join("; ")})` };
  } else {
    // Brain step: one-shot edit toward the goal. Fail-closed on any error.
    brain = spawnSync(NODE, [path.join(REPO, "scripts", "loop-agent.mjs")], {
      cwd: REPO, encoding: "utf8", timeout: WORK_LOOP_TIMEOUT_MS,
      env: { ...process.env, STEROIDS_PROMPT_FILE: writeGoalPrompt(id, goal, task.checks),
        LOOP_AGENT_BRAIN: process.env.LOOP_AGENT_BRAIN || path.join(REPO, "scripts", "brain.mjs") },
    });
  }
  const { rateTask } = await import(pathToFileURL(path.join(HARNESS_DIR, "auto-rate.mjs")).href);
  const rated = await rateTask(task, { sessionID, taskId: id });
  const gate = spawnSync(NODE, [RUN_MJS, "gate", "--session", sessionID, "--require-task", id],
    { cwd: REPO, encoding: "utf8", timeout: 60000 });
  const brainErrTail = brainFailureTail(brain);
  return { brainExit: brain.status, ...(brainErrTail ? { brainErrTail } : {}),
    score: rated?.score ?? null,
    ratedComplete: rated?.complete === true, gate: gate.status === 0, complete: false,
    failures: Array.isArray(rated?.failures) ? rated.failures : [],
    ...(ensemble ? { ensemble, brainCalls: ensemble.brainCalls } : {}) }; // wave-23 (#2): additive, K>1 only
}
function stateGoal() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).goal || null; } catch { return null; }
}
function writeGoalPrompt(id, goal, checks) {
  const f = path.join(path.dirname(STATE_FILE), `goal-${id}.md`);
  const prev = (() => { try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).lastFailures?.[id] || []; } catch { return []; } })();
  const lines = [`Goal: ${goal}`, "Make the following executed checks pass. Reply with the JSON files contract.",
    ...(Array.isArray(checks) ? checks.map((c) => `- ${c}`) : [])];
  if (prev.length) {
    lines.push("", "## Previous attempt FAILED these checks — fix the cause, do not repeat:");
    for (const x of prev.slice(0, 6)) lines.push(`- ${String(x).slice(0, 400)}`);
  }
  fs.writeFileSync(f, lines.join("\n"));
  return f;
}

// ---- wave-23 (#2 BEST): ensemble helpers ------------------------------------
// Only reached when BRAIN_ENSEMBLE_K > 1 survives the clamps; the K=1 serial
// path above is untouched. See scripts/ensemble.mjs + evals/ensemble.test.mjs.

/** lastFailures[id] as an array, for ensemble prompt context (never throws). */
function readLastFailures(id) {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).lastFailures?.[id] || []; } catch { return []; }
}

/**
 * Ensemble prompt = writeGoalPrompt's exact goal/checks/prevFailures shape +
 * an optional framing header. framing null (attempt 1) produces a string
 * byte-identical to writeGoalPrompt's output — the baseline contract.
 */
function ensemblePrompt(goal, checks, prev, framing) {
  const lines = framing ? [framing, ""] : [];
  lines.push(`Goal: ${goal}`, "Make the following executed checks pass. Reply with the JSON files contract.",
    ...(Array.isArray(checks) ? checks.map((c) => `- ${c}`) : []));
  if (prev.length) {
    lines.push("", "## Previous attempt FAILED these checks — fix the cause, do not repeat:");
    for (const x of prev.slice(0, 6)) lines.push(`- ${String(x).slice(0, 400)}`);
  }
  return lines.join("\n");
}

/** Spawn the loop-agent inside an attempt copy: same brain seam as the serial
 * path (LOOP_AGENT_BRAIN), only the cwd differs. Prompt file per attempt. */
function spawnLoopAgentIn(cwd, id, n, promptText, attemptEnv) {
  const f = path.join(path.dirname(STATE_FILE), `goal-${id}.ens-${n}.md`);
  fs.writeFileSync(f, promptText);
  return spawnSync(NODE, [path.join(REPO, "scripts", "loop-agent.mjs")], {
    cwd, encoding: "utf8", timeout: WORK_LOOP_TIMEOUT_MS,
    // wave-37 (E2): attempt-local HOME from runBestOfK's envFor — an attempt's
    // $HOME writes cannot persist into the next attempt's brain.
    env: { ...(attemptEnv || process.env), STEROIDS_PROMPT_FILE: f,
      LOOP_AGENT_BRAIN: process.env.LOOP_AGENT_BRAIN || path.join(REPO, "scripts", "brain.mjs") },
  });
}

/**
 * The SAME executed checks as the serial rating path, run inside an attempt
 * copy: checkSpec/refuseReason/execute come from auto-rate itself, so the
 * denylist filter, NODE_TEST_CONTEXT scrub and output truncation are
 * identical. Prose/rejected entries can never pass arbitration (fail closed);
 * the worker's eligibility clamp normally keeps them out of the ensemble.
 */
async function runPinnedChecksIn(task, cwd, sessionID, id, attemptEnv) {
  const { checkSpec, refuseReason, execute } =
    await import(pathToFileURL(path.join(HARNESS_DIR, "auto-rate.mjs")).href);
  const results = [];
  for (const entry of Array.isArray(task.checks) ? task.checks : []) {
    const spec = checkSpec(entry);
    if (!spec.runnable) { results.push({ name: spec.name, pass: false, output: "prose check — not executable in arbitration" }); continue; }
    const why = refuseReason(spec);
    if (why) { results.push({ name: spec.name, pass: false, output: why, rejected: true }); continue; }
    // wave-37 (E2): checks inherit the attempt-local env (HOME isolated).
    results.push(await execute(spec, cwd, sessionID, id, attemptEnv));
  }
  return results;
}

/**
 * Effective K for this task: env knob, clamped by (a) the lease-fit rule —
 * spawnSync blocks the heartbeat, so FREEQUEUE_CLAIM_TTL_MS must cover K
 * worst-case walls or stall->repin could re-pin mid-ensemble (defaults
 * 45min/30min clamp to 1: enabling K>1 means deliberately raising the TTL) —
 * and (b) eligibility: prose or denylist-rejected checks can never pass by
 * execution, so arbitration could only all-fail (pure K cost). Both fail
 * toward K=1 = today's behavior.
 */
async function ensembleKFor(task) {
  const k = ensembleK(process.env);
  if (k <= 1) return 1;
  const fit = leaseFitK(k, LEASE_TTL_MS, WORK_LOOP_TIMEOUT_MS);
  if (fit <= 1) return 1;
  try {
    const { checkSpec, refuseReason } =
      await import(pathToFileURL(path.join(HARNESS_DIR, "auto-rate.mjs")).href);
    const specs = (Array.isArray(task.checks) ? task.checks : []).map(checkSpec);
    if (!specs.length || specs.some((s) => !s.runnable || refuseReason(s))) return 1;
  } catch { return 1; }
  // wave-37 (E4): clamp to the requested K, which ensembleK already ceilinged
  // at 3. leaseFitK may return MORE than k when the claim TTL is generous
  // (K=2 + 4h TTL -> fit=7); returning raw fit made the "hard ceiling 3"
  // bypassable from env. Lease-fit may only LOWER K, never raise it.
  return Math.min(k, fit);
}

// --- wave-15 M1: policy-gated auto-release on the goal-attempts cap ----------
// M1 ranked capped items the #1 autonomy gap: a cap parked the item until a
// human hand-edited worker-state.json. On the cap the policy engine classifies
// lastFailures[id] (root cause first): INFRA cause (quota/429, proxy/network
// down, timeout/SIGTERM, upstream 5xx) under the per-window ceiling -> release
// the cap (fresh attempt budget), park the queue item via `autorepin` (a NEW
// proposed item carries the SAME checks — never weakened — plus the failure
// context; the approve flow pins its fresh fingerprint), and append the audit
// ledger row (source=auto-release). TASK/UNKNOWN cause, exhausted ceiling, or
// kill switch -> null: the caller parks for a human exactly as before.
// NEVER unconditional: the gate is decideAutoRelease() + the queue path.
function proposeAutorepin(id, decision, evidence) {
  const args = [QUEUE_MJS, "autorepin", id, "--cause", decision.cause,
    "--pattern", decision.pattern || "", "--evidence", evidence];
  try {
    const r = spawnSync(NODE, args, { cwd: REPO, encoding: "utf8", timeout: 60000 });
    const s = String(r.stdout || "").trim();
    // 2026-12-22 NEEDS-FIX (live incident Dec 21 17:23Z): the queue autorepin
    // emits PRETTY-PRINTED multi-line JSON; the old line-scanner grabbed the bare
    // "{" line, JSON.parse threw inside this try, and the release silently nulled
    // AFTER the queue had already committed clone+park (day4-18 / queue-423
    // half-commit: clone orphaned, counter/row/attempts-drop lost). Parse the
    // full document first; keep the line scan as a JSON-in-logs fallback.
    try { return JSON.parse(s); } catch { /* not one document — fall through */ }
    const line = s.split(/\r?\n/).reverse().find((l) => l.startsWith("{"));
    return line ? JSON.parse(line) : null;
  } catch { return null; }
}
function appendAutoReleaseRow(taskId, decision, used, evidence, repinId) {
  const row = { ts: nowIso(), taskId, source: "auto-release", cause: decision.cause,
    pattern: decision.pattern || null, autoRelease: used, maxAutoRelease: MAX_AUTO_RELEASE,
    attemptsCap: MAX_GOAL_ATTEMPTS, repin: repinId, evidence: evidence.slice(0, 400) };
  // Chained like every ledger writer (verdict-chain.mjs): an unchained row
  // between two chained rows would break the chain's contiguity rule.
  appendChained(LEDGER, [row]);
}
function autoReleaseOnCap(state, id) {
  const failures = state.lastFailures?.[id];
  const used = state.autoReleases?.[id] || 0;
  // wave-33 F2 (red-team b1): infra needs structured corroboration that the
  // brain step died — goal-side check-output text alone can plant INFRA tokens.
  const decision = decideAutoRelease(failures, used, MAX_AUTO_RELEASE, state.lastFailureSignal?.[id]);
  if (!decision.release) return null; // task/unknown cause, ceiling, kill switch: park
  const evidence = redactSecrets(String((Array.isArray(failures) ? failures[0] : failures) || "")).slice(0, 400);
  const r = proposeAutorepin(id, decision, evidence);
  if (!r?.ok) return null; // fail closed: queue path refused/unreachable -> park as today
  state.autoReleases = { ...state.autoReleases, [id]: used + 1 };
  const { [id]: _drop, ...rest } = state.goalAttempts || {};
  state.goalAttempts = rest; // fresh attempt budget: the release is real, not a rename
  appendAutoReleaseRow(id, decision, used + 1, evidence, r.id);
  saveState(state);
  return { cause: decision.cause, pattern: decision.pattern, repin: r.id, at: used + 1 };
}

// At most one claim + one work step per tick. Persist the id BEFORE working so
// a crash mid-task is resumed from disk on the next start.
async function executeTick(state) {
  const tick = queueTick(state.currentTaskId);
  const d = decide(tick, state);
  const rec = { at: nowIso(), tick: tick.status, action: d.action, taskId: d.taskId };
  state.currentTaskId = d.taskId;
  state.resumePending = false;
  if (!d.run) {
    // Native goal source: an empty queue must not idle the 24h worker
    // forever. maybeSelfFeed paces the next pool goal in only when no
    // day4 item is in flight and the interval since the last feed elapsed.
    try {
      const sf = maybeSelfFeed();
      if (sf.fed) rec.selfFed = sf.id;
      else if (sf.reason === "feed-error" || sf.reason === "pool-exhausted") rec.selfFeed = sf;
    } catch (err) {
      rec.selfFeedError = String(err?.message || err).slice(0, 200);
    }
    return rec;
  }
  state.currentTaskId = d.run;
  state.currentSessionID = d.sessionID || null;
  state.currentFingerprint = d.fingerprint || null;
  saveState(state);
  appendHeartbeat(d.run, d.sessionID, d.fingerprint); // lease fresh from claim
  const attempts = state.goalAttempts?.[d.run] || 0;
  // A capped item must RELEASE its hold: keeping currentTaskId set keeps the
  // queue lease fresh via heartbeat, which blocks the queue's stall->repin path
  // and self-feed, and re-adopts the same item after window renewal (the
  // muse-ember 40-burn/day loop). Release hands the item back to the queue.
  const release = (why) => {
    state.cappedIds = { ...state.cappedIds, [d.run]: why };
    state.currentTaskId = null; state.currentSessionID = null; state.currentFingerprint = null;
    state.resumePending = false; saveState(state);
  };
  if (attempts >= MAX_GOAL_ATTEMPTS) {
    // wave-15 M1: policy gate first — infra cause under the ceiling releases
    // the cap and re-pins via a NEW proposed item; otherwise (task cause,
    // unknown, ceiling, kill switch) park for a human exactly as before.
    const auto = autoReleaseOnCap(state, d.run);
    if (auto) {
      state.currentTaskId = null; state.currentSessionID = null; state.currentFingerprint = null;
      state.resumePending = false; saveState(state);
      rec.autoRelease = auto; return rec;
    }
    release("goal-attempts"); rec.capped = "goal-attempts"; return rec;
  }
  // Attempts count AFTER the global caps: a calls/cost-capped spin must not
  // also burn per-goal attempts (EDIT-AUDIT wave-2 finding).
  if (MAX_CALLS && state.calls >= MAX_CALLS) { release("calls"); rec.capped = "calls"; return rec; }
  if (MAX_COST_USD && state.costUsd >= MAX_COST_USD) { release("cost"); rec.capped = "cost"; return rec; }
  state.goalAttempts = { ...state.goalAttempts, [d.run]: attempts + 1 };
  state.calls = (state.calls || 0) + 1;
  saveState(state);
  // wave-21 (FEATURE-AMBITION #10): meter this attempt's ESTIMATED spend from
  // the brain sessions opencode.db recorded in the attempt window. Additive:
  // only rec.cost* fields + state.costUsd/meteredSessions are touched; the
  // brainErrTail/lastFailures paths below are unchanged, the wave-15 cap-branch
  // policy gate above is untouched, and the wave-23 ensemble accounting below
  // is untouched. Unreadable usage charges the worst case (fail toward the cap,
  // never toward $0), which also wires the previously dead costUsd cap above to
  // a real cost source: the NEXT tick's ladder sees the accrued state.costUsd
  // and release("cost") fires there. With K>1 the window covers all K ensemble
  // sessions, so the cost cap sees ensemble spend too (the calls cap above gets
  // wave-23's extraCalls accounting; the two are independent).
  const attemptStartMs = Date.now();
  const result = await workClaimedItem(d.run, d.sessionID, d.fingerprint);
  try {
    const brainModel = process.env.BRAIN_MODEL || "nvidia/stepfun-ai/step-5-preview";
    const m = accrueAttemptCost(state, {
      attemptStartMs, model: brainModel,
      modelPattern: brainModel.split("/").slice(-2).join("/"),
      dbPath: process.env.WORKER_COST_DB || path.join(HOME, ".local/share/opencode/opencode.db"),
    });
    if (m) Object.assign(rec, { costUsd: m.costUsd, costDeltaUsd: m.costDeltaUsd, costTokensIn: m.tokensIn, costTokensOut: m.tokensOut, costSource: m.source });
  } catch (err) {
    rec.costMeterError = String(err?.message || err).slice(0, 200); // never fail the tick on metering
  }
  // wave-23 (#2) cost honesty: K>1 spawned up to K brains; count the extras
  // against the calls cap. K=1 -> no brainCalls key -> +0 (identical counter).
  const extraCalls = Math.max(0, (result.brainCalls ?? 1) - 1);
  if (extraCalls) state.calls = (state.calls || 0) + extraCalls;
  // wave-23 (#2): an all-fail ensemble keeps the BEST attempt's check failures
  // as the retry context (the pristine workdir's own failures say nothing
  // about why the candidate failed). No ensemble key -> byte-identical path.
  const ensBest = result.ensemble && !result.ensemble.adopted ? result.ensemble.best?.failures : null;
  const { failures, ...rest } = ensBest?.length ? { ...result, failures: ensBest } : result;
  Object.assign(rec, rest); // rest carries brainErrTail into the tick JSON when the brain step failed
  // The brain's failure reason goes into lastFailures too (root cause first),
  // so the next attempt's goal prompt says WHY the previous one died, not just
  // which checks it left failing. Same array-of-strings shape as before.
  const reasons = result.brainErrTail ? [result.brainErrTail, ...(failures || [])] : (failures || []);
  if (reasons.length) {
    // eslint-disable-next-line unicorn/no-useless-fallback-in-spread
    state.lastFailures = { ...(state.lastFailures || {}), [d.run]: reasons };
  } else if (state.lastFailures?.[d.run]) {
    const { [d.run]: _drop, ...keep } = state.lastFailures;
    state.lastFailures = keep;
  }
  // wave-33 F2: structured provenance mirroring lastFailures' lifecycle — the cap-time policy
  // gate reads this so goal-side check-output text can never corroborate itself into a release.
  if (reasons.length) {
    state.lastFailureSignal = { ...state.lastFailureSignal, [d.run]: { brainExit: result.brainExit ?? null, brainDied: Boolean(result.brainErrTail) } };
  } else if (state.lastFailureSignal?.[d.run]) {
    const { [d.run]: _dropSig, ...keepSig } = state.lastFailureSignal;
    state.lastFailureSignal = keepSig;
  }
  saveState(state);
  state.lastRunTaskId = d.run;
  return rec;
}

async function main() {
  if (!acquireLock()) {
    console.error("steroids-worker: another worker holds worker.lock; exiting");
    process.exit(0);
  }
  const state = loadState();
  if (state.currentTaskId) state.resumeCount = (state.resumeCount || 0) + 1;
  state.resumePending = Boolean(state.currentTaskId); // finish what a prior run left active
  state.maxCostUsd = MAX_COST_USD; // wave-21: feeder budget-pacing reads this (read-only cross-process)
  saveState(state);
  MY_IDENTITY = lockIdentity(readLock()); // identity captured once, post-acquire
  const lockedOut = (where) => {
    // wave-13a fail-closed: an unverified holder must not feed the lease or keep
    // ticking. Exit 1; Restart=on-failure respawns (see wave13a-REVIEW.md).
    clearInterval(hb);
    const line = JSON.stringify({ event: "locked-out", where, at: nowIso(), taskId: state.currentTaskId, pid: process.pid });
    try { fs.writeSync(1, `${line}\n`); } catch { /* stdout gone: the exit code still fails closed */ }
    process.exit(1);
  };
  const hb = setInterval(() => {
    if (!ownsLock()) { lockedOut("heartbeat-interval"); return; }
    if (state.currentTaskId) appendHeartbeat(state.currentTaskId, state.currentSessionID, state.currentFingerprint);
  }, HEARTBEAT_MS);
  hb.unref?.();
  const stop = () => { clearInterval(hb); releaseLock(); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  for (;;) {
    if (!ownsLock()) lockedOut("tick-loop"); // wave-13a: never tick on a stolen lock
    if (Date.now() >= Date.parse(state.deadlineAt)) {
      // Renew the window in-process instead of exiting: a clean exit here
      // plus Restart=on-failure left the service permanently dead, so
      // loadState's expired-deadline fresh-window was unreachable.
      const previousDeadlineAt = state.deadlineAt;
      const resumeCount = (state.resumeCount || 0) + 1;
      // Preserve failure memory across renewal: freshState() wiping
      // lastFailures made every post-renewal retry start blind (FEATURE-
      // AMBITION #4 bug class). goalAttempts/calls reset by design; the
      // failure CONTEXT must survive so loop-agent feedback stays accurate.
      Object.assign(state, freshState(), { resumeCount, lastFailures: state.lastFailures || {} });
      saveState(state);
      console.log(JSON.stringify({ event: "window-renewed", reason: "budget-exhausted: expired deadline starts a fresh window", previousDeadlineAt, deadlineAt: state.deadlineAt, resumeCount: state.resumeCount }));
    }
    try {
      if (!heartbeat()) lockedOut("lock-heartbeat"); // wave-13a: refresh refused = stolen
      const rec = await executeTick(state);
      state.lastTick = nowIso();
      saveState(state);
      console.log(JSON.stringify({ event: "tick", ...rec, resumeCount: state.resumeCount, deadlineAt: state.deadlineAt }));
    } catch (err) {
      state.lastTick = nowIso();
      saveState(state);
      console.error(`steroids-worker: tick error: ${String(err?.message || err)}`);
    }
    await sleep(POLL_MS);
  }
}

// Simulate one claim + checkpoint/resume cycle in memory only: no queue, no
// work-loop, no LLM, no disk writes, no sleeps. Prints the five required tokens.
function dryRun(goal) {
  const t = Date.now();
  const state = {
    version: 1,
    startedAt: new Date(t).toISOString(),
    deadlineAt: new Date(t + BUDGET_MS).toISOString(),
    budgetMs: BUDGET_MS,
    lastTick: new Date(t).toISOString(),
    currentTaskId: null,
    lastRunTaskId: null,
    resumeCount: 0,
  };
  const tick = { status: "claimed", id: "queue-sim-1", pollMs: POLL_MS, mode: "simulated" };
  state.currentTaskId = tick.id;
  const checkpoint = { taskId: tick.id, action: "checkpoint", durable: true };
  state.resumeCount = 1;
  const resumed = { taskId: tick.id, action: "resume", from: "checkpoint" };
  state.currentTaskId = null;
  const lease = { ttlMs: LEASE_TTL_MS, held: false, lock: "worker.lock", staleMs: LOCK_STALE_MS };
  console.log(JSON.stringify({ state, checkpoint, lease, tick, goal, resumed }));
}

function status() {
  const state = readStateFile();
  const h = readLock();
  const held = holderLive(h, { maxAgeMs: LOCK_STALE_MS });
  // wave-21: additive caps block — costUsd (ESTIMATE, scripts/cost-meter.mjs)
  // was already carried in `state`; this surfaces the cap it is measured against.
  console.log(JSON.stringify({ state, caps: { maxCalls: MAX_CALLS, maxCostUsd: MAX_COST_USD, costSource: "estimate" },
    lock: { path: LOCK, held, holder: held ? h : null } }));
}

const argv = process.argv.slice(2);
const usage = () => {
  console.error("usage: steroids-worker.mjs [--status | --dry-run --goal <text>]");
  process.exit(2);
};
if (argv.length === 0) {
  await main();
} else if (argv[0] === "--status" && argv.length === 1) {
  status();
} else if (argv[0] === "--dry-run" && argv.length === 3 && argv[1] === "--goal" && argv[2]) {
  dryRun(argv[2]);
} else {
  usage();
}
