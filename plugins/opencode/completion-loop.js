// completion-loop.js — no model may claim done while a task is rated < 90/100.
//
// Laya is the rater/decision maker (see ~/laya-rate.mjs). This plugin enforces
// the gate: it injects it into every model call and starts a new turn when the
// session finishes a step with the active task still below threshold.
// Model-agnostic: it hooks OpenCode, not a specific model.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createQueueOnce } from '../../harness/queue-once.mjs';
import { activeState, writeTask, readTask, taskFileFor, taskFingerprint, taskPolicy } from '../../evals/harness-score.mjs';
import { rateTask, checkSpec } from '../../harness/auto-rate.mjs';
import { buildEvidencePacket, decideNextAction, orchestratorLine } from '../../harness/core/orchestrator-core.mjs';

const COOLDOWN_MS = 8000;
const MAX_REPROMPTS = 6;
const PENDING_TTL_MS = 60000;
// ctx.session.wait() stops resolving after an OpenCode reload in this build.
// A timer keeps the loop alive; lastActiveAt stops it nagging a busy tab.
const POLL_MS = Number(process.env.HARNESS_POLL_MS || 60000);
const IDLE_MS = Number(process.env.HARNESS_IDLE_MS || 25000);
// Settle -> rate -> nudge. The harness runs the task's checks itself once the
// session goes quiet, so a nudge is never based on a score the model supplied.
const SETTLE_MS = Number(process.env.HARNESS_SETTLE_MS || 5000);
const MAX_ROUNDS = Number(process.env.HARNESS_MAX_ROUNDS || 8);
const PLATEAU = Number(process.env.HARNESS_PLATEAU || 3);
// Hard wall-clock budget per task (SIM A304): varying failure output can
// reset the plateau counter, so rounds alone cannot bound cost. 0 disables.
const TASK_BUDGET_MS = Number(process.env.HARNESS_TASK_BUDGET_MS || 2 * 60 * 60 * 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOG = `${process.env.HOME || '/home/TWIG'}/.opencode-observability.jsonl`;
const MAX_BYTES = 64 * 1024 * 1024; // rotate at 64 MiB; keep one .1 generation
function rotateIfNeeded() { try { if (fs.statSync(LOG).size > MAX_BYTES) fs.renameSync(LOG, `${LOG}.1`); } catch { /* best effort */ } }

const log = (row) => { try { rotateIfNeeded(); fs.appendFileSync(LOG, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`); } catch { /* never block */ } };
const drained = new Map();
let activeQueue = null;
function drainQueue(sessionID, score) {
  const key = `${sessionID}:${score}`;
  if (drained.get(sessionID) === key) return;
  drained.set(sessionID, key);
  try {
    const out = execFileSync('opencode', ['api', 'GET', `/api/session/${sessionID}/inbox`], { encoding: 'utf8', timeout: 5000 });
    const data = JSON.parse(out).data || [];
    for (const msg of data) {
      if (msg.delivery === 'queue' && String(msg.payload?.text || '').startsWith('CONTINUATION')) {
        execFileSync('opencode', ['api', 'DELETE', `/api/session/${sessionID}/inbox/${msg.id}`], { stdio: 'ignore', timeout: 5000 });
      }
    }
    log({ kind: 'loop-queue-drained', sessionID, score });
  } catch { /* best effort */ }
}

// A task can be scoped to one OpenCode session. Without sessionID the gate
// stays global (legacy behaviour). This lets five tabs run independent loops.
function scopedState(sessionID) {
  // activeState(sessionID) prefers a per-session task file over the global one.
  const s = activeState(sessionID);
  if (!s.active || !s.task?.sessionID) return s;
  return (sessionID && s.task.sessionID === sessionID) ? s : { active: false };
}

const RUN_MJS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'harness', 'run.mjs');
// Hard block (owner ask): the loop may only drain/report done when the real
// gate exits 0 for this session+task. Score-in-ledger alone is not proof
// (stale pin/evidence/no-pin all exit 1). Opt out: STEROIDS_GATE_BLOCK=0.
export function gatePasses(sessionID, taskId, env = process.env) {
  if (env.STEROIDS_GATE_BLOCK === '0') return true;
  if (!taskId) return false;
  try {
    execFileSync('node', [RUN_MJS, 'gate', '--session', sessionID ?? '', '--require-task', taskId], { stdio: 'ignore', timeout: 60000 });
    return true;
  } catch { return false; }
}

// Legit-done discriminator for the !active drain sites: the queue tick is
// the only writer of status:"done" (after a real gate exit 0). Anything else
// inactive (file deleted, session mismatch, replaced, waiting) is vanished,
// not done — drain silently and the chat may claim done unchallenged.
export function legitDone(last, onDisk) {
  return Boolean(last?.task?.id && onDisk?.id === last.task.id && onDisk.status === 'done');
}
export function vanishedReason(sessionID, last, onDisk) {
  if (!onDisk) return 'task file missing/unreadable';
  if (onDisk.id !== last?.task?.id) return `replaced by ${onDisk.id}`;
  if (onDisk.sessionID && onDisk.sessionID !== sessionID) return `scoped to ${onDisk.sessionID}`;
  return `status=${onDisk.status}`;
}

log({ kind: 'plugin-loaded', id: 'completion-loop', version: 'queue-once-1' });

export function gateText(s, failures = [], waitingOnHuman = [], opts = {}) {
  const d = s.latest?.decision || 'fix failing checks and rerun';
  const wantsShot = /screenshot/i.test(d);
  const checked = Array.isArray(s.task?.checks) && s.task.checks.length > 0;
  const next = checked
    ? 'The harness rates this task itself when you stop; run the failing checks and fix them; do not run laya-rate.'
    : wantsShot
      ? 'Capture REAL screenshot evidence now: node ~/harness-shot.mjs screen <label> (or: node ~/harness-shot.mjs url <url> <label>). Then rate with: node ~/laya-rate.mjs --task <id> --require-screenshot --screenshot <path> --passed <n> --total <n>.'
      : 'Keep working: run the checks, fix what failed, and rerun laya-rate.mjs with the new evidence.';
  // The verdict is measured, so print the measurement: counts, the failing
  // checks the harness actually executed, and the one command to reread.
  const auto = s.autoRate;
  const counts = auto && Number.isFinite(auto.total)
    ? `${auto.passed ?? 0}/${auto.total} checks passing`
    : '';
  const shown = failures.slice(0, 2)
    .map((f) => String(f).split(/\r?\n/).slice(0, 2).join(' ').trim());
  // execute() results carry {name, pass, output} — no cmd. Recover the first
  // failing check's command from the task's own checks via checkSpec.
  const cmdByName = new Map((Array.isArray(s.task?.checks) ? s.task.checks : [])
    .map((c, i) => { const sp = checkSpec(c, i); return [sp.name, sp.cmd]; })
    .filter(([, cmd]) => cmd));
  const failedResult = (Array.isArray(auto?.results) ? auto.results : [])
    .find((r) => r.pass === false);
  const firstCmd = failedResult?.cmd || cmdByName.get(failedResult?.name);
  return [
    `COMPLETION LOOP ACTIVE — ${s.task.id} is rated ${s.score}/100; the gate is ${s.threshold}/100.`,
    `NOT DONE: rated ${s.score}/100 against a gate of ${s.threshold}/100${counts ? `, ${counts}` : ''}. The harness ran the task's checks itself, so this is what it measured rather than an opinion of the work.${shown.length ? ` Failing checks: ${shown.join('; ')}.` : ''}`,
    firstCmd
      ? `Smallest next step: run \`${firstCmd}\` and read its output before changing anything; fix the root cause it reports, then let the harness re-rate.`
      : 'Smallest next step: run the failing checks yourself, fix the root cause they report, then rerun the checks before finishing.',
    `Laya's next action: ${d}.`,
    opts.orchestrator ? orchestratorLine(opts.orchestrator, s.threshold) : null,
    next,
    'Screenshots are required whenever Laya asks for them or the task needs visual verification; do not claim visual work is done without one.',
    'Only when the ledger shows >= 90 for this task may you report it complete.',
    ...(failures.length
      ? [`The harness ran the task's checks and these failed: ${failures.slice(0, 8).join('; ')}.`]
      : []),
    ...(waitingOnHuman.length
      ? [`Waiting on a human (prose checks, not counted either way): ${waitingOnHuman.slice(0, 5).join('; ')}. A human must rewrite them as 'cmd: <shell>' or mark the task done by hand.`]
      : []),
    ...(s.autoRate?.rejected?.length
      ? [`Rejected checks (counted as failures, never executed): ${s.autoRate.rejected.map((r) => `${r.name} (${r.why})`).slice(0, 5).join('; ')}.`]
      : []),
    ...(Array.isArray(s.task?.memory) && s.task.memory.length
      ? [`Prior attempts already missed (do not repeat): ${s.task.memory.join('; ')}.`]
      : []),
  ].join(' ');
}

// Round bookkeeping: stop the loop when it is not converging instead of
// nudging forever or silently giving up.
const rounds = new Map();
const ratingNow = new Set();
const lastRatedAt = new Map();
const MIN_RERATE_MS = Number(process.env.HARNESS_MIN_RERATE_MS || 5 * 60 * 1000);

// The suite minimum is all-or-nothing: a task with 6 checks scores 0 whether 0
// or 5 pass. Stopping on an unchanged score therefore killed an agent that was
// fixing one check per round. Progress is now "the failing set shrank", and the
// loop only gives up when the SAME set fails with the SAME output for PLATEAU
// rounds (or the round cap is hit).
export function noteRound(sessionID, taskId, score, detail = {}) {
  let st = rounds.get(sessionID);
  // A new task on this session never inherits the old task's rounds, plateau
  // count, or budget clock, even if remember() has not run yet.
  if (!st || (taskId && st.taskId && st.taskId !== taskId)) {
    st = { taskId: taskId || st?.taskId, count: 0, scores: [], same: 0, lastKey: null, failedTrend: [] };
  }
  st.startedAt ??= Number.isFinite(detail.startedAt) ? detail.startedAt : Date.now();
  st.taskId = taskId || st.taskId;
  st.count += 1;
  st.scores.push(score);
  const failed = Array.isArray(detail.failures) ? detail.failures.length : null;
  // A rater error has no failing set, but it must still be stoppable: key it
  // by the reason so an identical error cannot loop forever.
  const key = detail.failureKey ?? (detail.error ? `error:${detail.reason || ''}` : null);
  const shrank = failed !== null && st.failed !== null && st.failed !== undefined && failed < st.failed;
  st.same = shrank ? 1 : (key && key === st.lastKey ? (st.same || 1) + 1 : 1);
  st.lastKey = key;
  st.failed = failed;
  if (failed !== null) (st.failedTrend ??= []).push(failed);
  st.passed = Number.isFinite(detail.passed) ? detail.passed : st.passed;
  st.total = Number.isFinite(detail.total) ? detail.total : st.total;
  rounds.set(sessionID, st);
  return st;
}

export function stuckReason(st, now = Date.now(), budgetMs = TASK_BUDGET_MS) {
  if (!st) return null;
  if (budgetMs > 0 && Number.isFinite(st.startedAt) && now - st.startedAt > budgetMs) {
    return `task budget ${Math.round(budgetMs / 1000)}s exhausted after ${st.count} rounds (last ${st.passed ?? 0}/${st.total ?? 0} checks passing)`;
  }
  if (st.same >= PLATEAU) {
    return `the same ${st.failed ?? 0} check(s) failed with the same output for ${st.same} rounds`;
  }
  if (st.count >= MAX_ROUNDS) {
    return `round cap ${MAX_ROUNDS} reached${st.total ? ` (last ${st.passed ?? 0}/${st.total} checks passing)` : ''}`;
  }
  return null;
}

// A prose check cannot be executed, so the loop cannot converge on it. Tell
// the human once per task and stay quiet; the gate text still shows on every
// model call. This is why prose checks no longer zero the suite minimum.
const humanWaits = new Set();
function notifyHumanWait(sessionID, cur) {
  const taskId = cur.task?.id || sessionID;
  const key = `${sessionID}:${taskId}:${(cur.autoRate?.waitingOnHuman || []).join(',')}`;
  if (humanWaits.has(key)) return;
  humanWaits.add(key);
  const names = cur.autoRate?.waitingOnHuman || [];
  log({ kind: 'loop-waiting-human', sessionID, taskId, waitingOnHuman: names }
  );
  try {
    execFileSync(`${process.env.HOME || '/home/TWIG'}/.local/bin/sim`, ['note',
      `waiting on a human: ${taskId} has prose checks that cannot be executed: ${names.join('; ')}`],
      { timeout: 5000, stdio: 'ignore' });
  } catch { /* optional */ }
}

// Machine checks passed but prose steps are unacknowledged. Keep the score,
// say it once, and do not drain: the queue item and the gate both stay open
// until a human runs `steroids-queue.mjs ack <id>`.
const pendingNotified = new Set();
function notifyPendingHuman(sessionID, cur) {
  const taskId = cur.task?.id || sessionID;
  const names = cur.pendingHuman || cur.task?.pendingHuman || [];
  const key = `${sessionID}:${taskId}:${names.join(',')}`;
  if (pendingNotified.has(key)) return;
  pendingNotified.add(key);
  log({ kind: 'loop-pending-human', sessionID, taskId, score: cur.score, pendingHuman: names });
  try {
    execFileSync(`${process.env.HOME || '/home/TWIG'}/.local/bin/sim`, ['note',
      `pending human: ${taskId} scored ${cur.score}/100 but ${names.length} prose check(s) are unacknowledged: ${names.join('; ')}`],
      { timeout: 5000, stdio: 'ignore' });
  } catch { /* optional */ }
}

function recordStuck(sessionID, st, why) {
  const note = `harness loop stopped on ${st.taskId || sessionID} at ${st.scores[st.scores.length - 1]}/100 — ${why}`;
  log({ kind: 'loop-stuck', sessionID, taskId: st.taskId || null, why, rounds: st.count, scores: st.scores.slice(-MAX_ROUNDS) });
  // Teach the next run, not just the log. Best effort: sim may be absent.
  try { execFileSync(`${process.env.HOME || '/home/TWIG'}/.local/bin/sim`, ['note', note], { timeout: 5000, stdio: 'ignore' }); } catch { /* optional */ }
}

// wave-51 (ledger spinner): the loop's own verdict — an auto-rate row with
// complete:true AND decision:"stop" — is TERMINAL for the loop. laya-rate
// writes decision:"stop" exactly when complete (score >= threshold), so this
// pair is the rater's settled signal; nothing consumed it, and the watcher
// re-rated finished tasks every poll (auto-ses_d72a50403ffe: 2,652 auto-rate
// rows + 31,824 suite-file rows = 46% of the ledger). Both fields are required
// (fail closed): complete:true beside a fix decision is pending work, and
// decision:"stop" beside complete:false is a withheld verdict. Unrated tasks
// (latest null) and failing tasks keep the existing loop.
export function isTerminalVerdict(latest) {
  return latest?.complete === true && latest?.decision === 'stop';
}

// Wait out the settle window, run the task's checks, and let laya-rate write the
// new row. Returns the fresh state plus whatever the rater produced.
export async function settleAndRate(sessionID, { since = 0 } = {}) {
  const before = scopedState(sessionID);
  if (!before.active) return before;
  // Per-session in-flight guard: the idle timer and the session watcher both
  // call this, and a second run would execute side-effecting checks twice.
  if (ratingNow.has(sessionID)) return { ...before, inFlight: true };
  // TERMINAL (wave-51): the latest rating already says complete + stop. The
  // verdict is the loop's own and can never change: re-rating appends
  // duplicate rows forever. No re-evaluation, no appended rows; callers still
  // get active/score/latest so the !below drain path keeps working.
  if (isTerminalVerdict(before.latest)) return { ...before, terminal: true };
  // A passing ledger row only stops the loop if it was written during this
  // turn. An old 100 is not evidence for new work.
  const rowTs = Date.parse(before.latest?.ts || '');
  const rowFresh = Number.isFinite(rowTs) && rowTs >= since;
  // A checked task is always rated from its own checks at settle. Taking the
  // early return would let a hand-made 100 row skip them entirely.
  const hasChecks = Array.isArray(before.task?.checks) && before.task.checks.length > 0;
  if (!hasChecks && !before.below && rowFresh) return { ...before, pendingHuman: before.task?.pendingHuman || [] };
  ratingNow.add(sessionID);
  try {
    await sleep(Number(process.env.HARNESS_SETTLE_MS || SETTLE_MS));
    const after = scopedState(sessionID);
    if (!after.active) return after;
    const r = await rateTask(after.task, { sessionID, taskId: after.task.id });
    if (r.rated) lastRatedAt.set(sessionID, Date.now());
    log({
      kind: 'loop-autorate', sessionID, taskId: after.task.id,
      rated: r.rated === true, error: r.error === true, score: r.score ?? null,
      passed: r.passed ?? null, total: r.total ?? null,
      failures: (r.failures || []).length, waitingOnHuman: (r.waitingOnHuman || []).length,
      reason: r.reason || null,
    });
    // Persist the pending-human verdict on the task so it survives the next
    // settle (which would otherwise see a passing row and drain the queue).
    // Re-read immediately before writing: `after.task` was loaded before the
    // (possibly minutes-long) rating, and a human ack written meanwhile must
    // not be clobbered by a stale copy.
    if (r.rated) {
      try {
        const freshTask = scopedState(sessionID)?.task || after.task;
        const have = Array.isArray(freshTask.pendingHuman) ? freshTask.pendingHuman : [];
        let want = [...(r.pendingHuman || [])];
        // A human ack during the rating wins: keep prose acknowledged and
        // never re-open it just because the rater saw prose earlier.
        if (freshTask.proseAcknowledged === true) want = [];
        if (want.length && want.join('|') !== have.join('|')) writeTask({ ...freshTask, pendingHuman: want }, freshTask.taskFile);
        else if (!want.length && have.length) writeTask({ ...freshTask, pendingHuman: undefined }, freshTask.taskFile);
      } catch { /* task file best effort */ }
    }
    const fresh = scopedState(sessionID);
    if (!r.rated && r.error && !r.unchecked) {
      // Fail closed (Claude review item 4): a rating that could not be
      // recomputed is never a pass, even if the last row in the ledger is 100.
      const ts = Date.parse(fresh.latest?.ts || '');
      const newer = Number.isFinite(ts) && ts >= since;
      if (!newer) return { ...fresh, below: true, staleRating: true, autoRate: r };
    }
    return { ...fresh, pendingHuman: r.pendingHuman || [], autoRate: r };
  } catch (err) {
    log({ kind: 'loop-autorate-error', sessionID, message: String(err?.message ?? err).slice(0, 200) });
    return before;
  } finally {
    ratingNow.delete(sessionID);
  }
}

export default {
  id: 'completion-loop',
  async setup(ctx) {
    // Host reloads plugins per event cycle without reliably calling the
    // returned teardown; without this guard every reload stacks another
    // watcher + interval on the same sessions (CPU/log flood, Dec 2026).
    if (globalThis.__steroidsCompletionLoopActive) return () => {};
    globalThis.__steroidsCompletionLoopActive = true;
    const watchers = new Map();
    const lastActiveAt = new Map();
    let closed = false;

    const queue = activeQueue = createQueueOnce({
      ctx,
      log,
      cooldownMs: COOLDOWN_MS,
      maxReprompts: MAX_REPROMPTS,
      pendingTtlMs: PENDING_TTL_MS,
    });
    const kick = (sessionID, cur, failures = [], waitingOnHuman = []) =>
      queue.kick(sessionID, cur, `CONTINUATION (Laya gate ${cur.score}/${cur.threshold}): ${gateText(cur, failures, waitingOnHuman)}`);
    // Bulletproof orchestrator (SIM A304): build the structured packet from
    // harness-executed results only, let Vega pick the next action from the
    // fixed menu under route/abstain gating, deterministic fallback otherwise.
    // This steers the NEXT round; it can never pass the gate or write done.
    async function orchestratedKick(sessionID, cur, failures = [], waitingOnHuman = [], st = null) {
      const auto = cur.autoRate || {};
      const packet = buildEvidencePacket({
        taskId: cur.task?.id,
        score: cur.score,
        threshold: cur.threshold,
        passed: auto.passed ?? st?.passed,
        total: auto.total ?? st?.total,
        failures: Array.isArray(auto.results) && auto.results.length
          ? auto.results.filter((r) => r.pass === false)
          : failures,
        waitingOnHuman,
        rejected: auto.rejected,
        round: st?.count ?? null,
        maxRounds: MAX_ROUNDS,
        same: st?.same ?? 1,
        failedTrend: st?.failedTrend || [],
        budgetExceeded: Boolean(TASK_BUDGET_MS > 0 && Number.isFinite(st?.startedAt) && Date.now() - st.startedAt > TASK_BUDGET_MS),
      });
      const decision = await decideNextAction(packet);
      log({
        kind: 'loop-orchestrator', sessionID, taskId: cur.task?.id || null,
        action: decision.action, source: decision.source, choice: decision.choice,
        confidence: decision.confidence, route: decision.route, why: decision.why || null,
        score: cur.score, failing: packet.failingCount, round: packet.round,
      });
      const text = `CONTINUATION (Laya gate ${cur.score}/${cur.threshold}): ${gateText(cur, failures, waitingOnHuman, { orchestrator: decision })}`;
      if (decision.action === 'escalate-human') {
        recordStuck(sessionID, st || { taskId: cur.task?.id, scores: [cur.score], count: packet.round || 0 },
          `orchestrator escalate-human (${decision.source}): ${decision.why || 'evidence needs a human'}`);
        queue.drain(sessionID);
        queue.kick(sessionID, cur, `${text} STOP: escalated to a human — do not keep burning rounds; a human must act or mark done by hand.`);
        if (st) rounds.delete(sessionID);
        return decision;
      }
      queue.kick(sessionID, cur, text);
      return decision;
    }
    // Ledger says pass but the real gate exits 1: latch NOT VERIFIED, keep
    // nudging (capped by the same round bookkeeping), never drain silently.
    function gateFailKick(sessionID, cur, failures = [], detail = {}) {
      log({ kind: 'not-verified', sessionID, taskId: cur.task?.id || null, score: cur.score });
      const st = noteRound(sessionID, cur.task?.id, cur.score, { ...cur.autoRate, ...detail });
      const why = stuckReason(st);
      if (why) {
        recordStuck(sessionID, st, `gate still exits 1 — NOT_VERIFIED: ${why}`);
        queue.drain(sessionID);
        kick(sessionID, cur, [...failures, `NOT VERIFIED: gate exits 1 for ${cur.task?.id}; ${why}. Do not report done.`]);
        rounds.delete(sessionID);
        return;
      }
      kick(sessionID, cur, [...failures, `gate still exits 1 for ${cur.task?.id} — NOT VERIFIED, do not report done`]);
    }

    // Last active state per session, so the !active sites can tell a legit
    // done (taskfile status done, written by tick after gate exit 0) from a
    // vanished task (deleted/mismatched/replaced) and latch NOT VERIFIED.
    const lastCur = new Map();
    function drainOrVanishedKick(sessionID) {
      const last = lastCur.get(sessionID);
      if (!last?.task?.id) { queue.drain(sessionID); rounds.delete(sessionID); return; }
      if (String(last.task.id || '').startsWith('auto-') && !(last.task.checks || []).length) {
        lastCur.delete(sessionID); rounds.delete(sessionID); queue.drain(sessionID); return;
      }
      let onDisk = null;
      try { onDisk = readTask(taskFileFor(sessionID)); } catch { onDisk = null; }
      if (legitDone(last, onDisk)) {
        lastCur.delete(sessionID); rounds.delete(sessionID); queue.drain(sessionID); return;
      }
      const reason = vanishedReason(sessionID, last, onDisk);
      gateFailKick(sessionID, last,
        [`NOT VERIFIED: ${last.task.id} ${reason} — not done, queue item still gated`],
        { failureKey: `vanished:${last.task.id}:${reason}` });
      if (stuckReason(rounds.get(sessionID))) lastCur.delete(sessionID);
    }
    function remember(sessionID, cur) {
      if (!sessionID || !cur?.active || !cur.task?.id) return;
      const prev = lastCur.get(sessionID);
      if (prev?.task?.id && prev.task.id !== cur.task.id) {
        // Repin superseded prev on this session's file (tick owns its verdict:
        // done or stalled). Kicking NOT VERIFIED here false-alarms completed
        // tasks the next tick already replaced — reset rounds instead so the
        // new task never inherits the old task's stuck count.
        rounds.delete(sessionID);
        lastCur.delete(sessionID);
      }
      lastCur.set(sessionID, cur);
    }

    // Always-on (owner): an eligible live session with no task gets an
    // honest placeholder pin (goal says so, no checks) so the gate judges
    // it below-threshold instead of silently bypassing. Claiming a real
    // queue item replaces it. Opt out: STEROIDS_AUTOPIN=0.
    const unpinnedSeen = new Map();
    function autoPin(sessionID) {
      // Opt-in only: auto-pinning every live session creates placeholder tasks
      // with no checks, which the loop then kicked forever (reset storm, Dec 2026).
      if (process.env.STEROIDS_AUTOPIN !== '1') return;
      if (!sessionID || /^(ses_aut_|ses_queue_|steroids$)/.test(sessionID)) return;
      try {
        const file = taskFileFor(sessionID);
        if (fs.existsSync(file)) return;
        const goal = 'auto-pinned live session — claim a queue task with real cmd checks to replace this placeholder';
        const task = {
          id: `auto-${sessionID}`, goal, sessionID, threshold: 90, status: 'active',
          taskFile: file, checks: [], requireEvidence: false, requireParity: false, parityThreshold: 95,
        };
        writeTask(task, file);
        const fingerprint = taskFingerprint(goal, [], { workdir: undefined, ...taskPolicy(task) });
        fs.writeFileSync(`${file}.pin`, `${JSON.stringify({
          taskId: task.id, sessionID, fingerprint, ...taskPolicy(task),
          approvedAt: new Date().toISOString(), pinnedAt: task.pinnedAt,
        }, null, 2)}\n`);
        log({ kind: 'auto-pinned', sessionID, taskId: task.id });
      } catch { /* never block a prompt on pinning */ }
    }

    await ctx.session.hook('context', (event) => {
      let s = scopedState(event.sessionID);
      if (!s.active && ctx.session.live !== false) {
        autoPin(event.sessionID);
        if (event.sessionID) s = scopedState(event.sessionID);
      }
      remember(event.sessionID, s);
      if (s.active && !s.below && event.sessionID) {
        if (gatePasses(event.sessionID, s.task?.id)) {
          lastCur.delete(event.sessionID);
          drainQueue(event.sessionID, s.score);
          queue.drain(event.sessionID);
        } else {
          event.system.push({ type: 'text', text: `NOT VERIFIED: gate still exits 1 for ${s.task.id} — do not report done. Run: node ~/.steroids/harness/run.mjs gate --session ${event.sessionID} --require-task ${s.task.id}` });
        }
      }
      if (!s.active && event.sessionID && ctx.session.live !== false) {
        const seen = (unpinnedSeen.get(event.sessionID) || 0) + 1;
        unpinnedSeen.set(event.sessionID, seen);
        event.system.push({ type: 'text', text: `UNPINNED ×${seen}: no harness task for this session — the gate cannot judge this work. Claim one: steroids-queue add "<goal>" --checks "cmd: ..." --session ${event.sessionID}, then tick --id <id>.` });
      } else if (s.active) {
        unpinnedSeen.delete(event.sessionID);
      }
      if (!s.active || !s.below) return;
      const sessionID = event.sessionID;
      if (!sessionID) return;
      lastActiveAt.set(sessionID, Date.now());

      // A CLI harness process has no tab to prompt. Starting the watcher there
      // spins on ctx.session.wait() (it resolves immediately) and queues
      // CONTINUATIONs nobody consumes — the flood. Gate text still prints.
      const live = ctx.session.live !== false;
      if (!live) { event.system.push({ type: 'text', text: gateText(s) }); return; }

      // One waiter per session, started the first time the gate is injected.
      if (!watchers.has(sessionID)) {
        watchers.set(sessionID, true);
        void (async () => {
          let failures = 0;
          let lastTurnAt = 0;
          while (!closed) {
            // One hard floor for the whole loop. Several `continue` paths
            // (pending human, unchecked, stuck) skip the bottom-of-loop sleep;
            // with a wait() that resolves instantly that is the flood bug again.
            const gap = 500 - (Date.now() - lastTurnAt);
            if (gap > 0) await sleep(gap);
            lastTurnAt = Date.now();
            try {
              await ctx.session.wait({ sessionID });
              failures = 0;
              // Settle, then rate with the harness's own checks before nudging.
              const cur = await settleAndRate(sessionID, { since: lastActiveAt.get(sessionID) || 0 });
              // Another settle already owns this session: do not double-run.
              if (cur.inFlight) { await new Promise((r) => setTimeout(r, 500)); continue; }
              remember(sessionID, cur);
              if (!cur.active) { drainOrVanishedKick(sessionID); continue; }
              // Passed the checks, waiting on a human: keep the item and gate open.
              if (cur.pendingHuman?.length || cur.task?.pendingHuman?.length) {
                notifyPendingHuman(sessionID, cur);
                continue;
              }
              // TERMINAL (wave-51): the verdict says stop — end this session's
              // watcher: no re-evaluation, no rows, no gate spin. Dropping the
              // watcher entry lets a later context event restart it if the task
              // becomes live below again (a re-pin changes the fingerprint, so
              // latest is no longer terminal).
              if (cur.terminal) {
                log({ kind: 'loop-terminal', sessionID, taskId: cur.task?.id || null, score: cur.score });
                watchers.delete(sessionID);
                lastCur.delete(sessionID);
                rounds.delete(sessionID);
                queue.drain(sessionID);
                break;
              }
              if (!cur.below) {
                if (gatePasses(sessionID, cur.task?.id)) {
                  lastCur.delete(sessionID);
                  queue.drain(sessionID);
                  rounds.delete(sessionID);
                } else {
                  gateFailKick(sessionID, cur);
                }
                continue;
              }
              // A task with no checks is rated elsewhere (autoloop); keep the
              // old nudge behaviour and do not count it as a failed round.
              if (cur.autoRate?.unchecked) { queue.drain(sessionID); continue; }
              // Prose checks are neither pass nor fail: a human has to act, so
              // say it once and stop nudging instead of burning the round cap.
              if (cur.autoRate?.waitingOnHuman?.length && !cur.autoRate?.rated) {
                notifyHumanWait(sessionID, cur);
                continue;
              }
              const st = noteRound(sessionID, cur.task?.id, cur.score, cur.autoRate || {});
              const why = stuckReason(st);
              if (why) {
                recordStuck(sessionID, st, why);
                queue.drain(sessionID);
                kick(sessionID, cur, [`NOT VERIFIED: ${why} — do not report done.`]);
                continue;
              }
              await orchestratedKick(sessionID, cur, cur.autoRate?.failures || [], cur.autoRate?.waitingOnHuman || [], st);
              // Never spin if wait() resolves without a real completion.
              await new Promise((r) => setTimeout(r, 500));
            } catch {
              // A rejected wait can resolve immediately; sleep so the watcher
              // cannot busy-spin until the plugin is unloaded.
              failures += 1;
              if (failures >= 5) break;
              await new Promise((r) => setTimeout(r, 1000));
            }
          }
        })();
      }
      event.system.push({ type: 'text', text: gateText(s) });
    });

    // Timer fallback: works even when ctx.session.wait() stops resolving after
    // an OpenCode reload. Only nudge a tab that has been quiet for IDLE_MS.
    const timer = setInterval(() => { void tickIdle(); }, POLL_MS);

    async function tickIdle() {
      if (closed || ctx.session.live === false) return;
      let files = [];
      try { files = fs.readdirSync(`${process.env.HOME || '/home/TWIG'}/HARNESS-TASKS`).filter((f) => f.endsWith('.json')); }
      catch { files = []; }
      // Union with remembered sessions: a deleted task file must still reach
      // drainOrVanishedKick instead of silently dropping out of the loop.
      const ids = new Set([...files.map((f) => f.replace(/\.json$/, '')), ...lastCur.keys()]);
      for (const sessionID of ids) {
        const cur = scopedState(sessionID);
        remember(sessionID, cur);
        if (!cur.active) { if (lastCur.has(sessionID)) drainOrVanishedKick(sessionID); continue; }
        if (!cur.below) continue;
        if (Date.now() - (lastActiveAt.get(sessionID) || 0) < IDLE_MS) continue;
        // First pass has no context event; start the clock, then act next tick.
        if (!lastActiveAt.has(sessionID)) { lastActiveAt.set(sessionID, Date.now()); continue; }
        // Do not re-rate an idle tab every poll: one rating per 5 minutes is
        // enough for a session that has not moved.
        if (Date.now() - (lastRatedAt.get(sessionID) || 0) < MIN_RERATE_MS) { kick(sessionID, cur); continue; }
        // Same settle -> rate -> nudge path as the watcher, so an idle tab is
        // rated by the harness too.
        const rated = await settleAndRate(sessionID, { since: lastActiveAt.get(sessionID) || 0 });
        if (rated.inFlight) continue;
        // TERMINAL (wave-51): the idle timer never re-rates a settled task.
        if (rated.terminal) { remember(sessionID, rated); continue; }
        remember(sessionID, rated);
        if (!rated.active) { drainOrVanishedKick(sessionID); continue; }
        if (rated.pendingHuman?.length || rated.task?.pendingHuman?.length) { notifyPendingHuman(sessionID, rated); continue; }
        if (!rated.below) {
          if (gatePasses(sessionID, rated.task?.id)) { lastCur.delete(sessionID); queue.drain(sessionID); rounds.delete(sessionID); }
          else gateFailKick(sessionID, rated);
          continue;
        }
        if (rated.autoRate?.unchecked) { queue.drain(sessionID); continue; }
        if (rated.autoRate?.waitingOnHuman?.length && !rated.autoRate?.rated) { notifyHumanWait(sessionID, rated); continue; }
        const st = noteRound(sessionID, rated.task?.id, rated.score, rated.autoRate || {});
        const why = stuckReason(st);
        if (why) { recordStuck(sessionID, st, why); queue.drain(sessionID); kick(sessionID, rated, [`NOT VERIFIED: ${why} — do not report done.`]); continue; }
        await orchestratedKick(sessionID, rated, rated.autoRate?.failures || [], rated.autoRate?.waitingOnHuman || [], st);
      }
    }
    timer.unref?.();

    return () => { closed = true; clearInterval(timer); globalThis.__steroidsCompletionLoopActive = false; };
  },
};
