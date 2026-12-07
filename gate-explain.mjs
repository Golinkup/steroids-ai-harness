#!/usr/bin/env node
// gate-explain.mjs — READ-ONLY explanation of everything `run.mjs gate` checks.
//
//   node gate-explain.mjs [--session <id>] [--json]
//
// WHY THIS EXISTS: the steroids denylist (harness/denylist.mjs CIRCULAR_CHECK)
// deliberately blocks the agent from running `run.mjs gate` / `laya-rate` —
// a gate resolves the task being rated, and the human decides done, not the
// agent. That block is correct and stays.
//
// But a closed gate with no visible reason wastes a round trip. This script
// reads the SAME modules `run.mjs gate` reads (gate-cache, evidence, auto-rate,
// core/gate-core, evals/harness-score) and prints each component with its
// reason and the exact next action. It writes nothing, resolves nothing, and
// is not a verdict: it always exits 0. The verdict stays with the human:
//
//   node ~/.steroids/harness/run.mjs gate
//
// Design note: mirrors run.mjs gate composition (lines 679-775) without the
// exit branches, so the two cannot drift silently in what they *read*.

import process from 'node:process';
import { readGateCache, describeGate, localGateOpen, GATE_FILE } from './harness/gate-cache.mjs';
import { evidencePathFor, readEvidence, evidenceStatus, comparePathFor, parityStatus } from './harness/evidence.mjs';
import { checkSpec, pinStatus } from './harness/auto-rate.mjs';
import { activeState } from './harness/core/gate-core.mjs';
import { taskPolicy, taskFileFor } from './evals/harness-score.mjs';

const HOME = process.env.HOME;
const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const session = flag('session');

// ---- same inputs the real gate reads (read-only helpers only) ----
const cache = readGateCache();
const gate = describeGate(cache);
const task = activeState(session);
const pinCheck = task.active
  ? pinStatus(task.task, `${taskFileFor(session)}.pin`)
  : { pinned: false, ok: true, pin: null };
const policy = taskPolicy(pinCheck.pinned ? pinCheck.pin : (task.active ? task.task : {}));
const below = task.active ? Number(task.score) < policy.threshold : false;
const pinned = task.active
  ? { ...task.task, threshold: policy.threshold, parityThreshold: policy.parityThreshold, requireEvidence: policy.requireEvidence, requireParity: policy.requireParity }
  : task.task;
const proseNames = task.active && Array.isArray(pinned.checks)
  ? pinned.checks.filter((c) => !checkSpec(c).runnable).map((c) => checkSpec(c).name)
  : [];
const pendingHuman = task.active
  ? (Array.isArray(pinned.pendingHuman) && pinned.pendingHuman.length ? pinned.pendingHuman : proseNames)
  : [];
const proseOpen = task.active && !below && pendingHuman.length > 0 && pinned.proseAcknowledged !== true;
const evidence = task.active && pinned.requireEvidence
  ? evidenceStatus(readEvidence(evidencePathFor(pinned, HOME)), pinned)
  : null;
const parity = task.active && pinned.requireParity
  ? parityStatus(readEvidence(comparePathFor(pinned, HOME)), pinned)
  : null;
const localVerdict = localGateOpen({ task, policy, pin: pinCheck, below, proseOpen, pendingHuman, evidence, parity });

// ---- component rows: ok true/false, ok null = not applicable ----
const mark = (ok) => (ok === null ? 'n/a' : ok ? 'PASS' : 'FAIL');
const rows = [
  {
    component: 'vm-cache',
    ok: gate.stale ? null : true,
    detail: `${gate.text} [file=${GATE_FILE} ts=${cache.ts ?? 'none'} age=${cache.ageSeconds ?? '?'}s]`,
    next: gate.stale
      ? 'refresh the VM gate: node ~/steroids-ai-harness/vm.mjs shell (once) → node vm.mjs status'
      : null,
  },
  {
    component: 'task',
    ok: task.active ? !below : null,
    detail: task.active
      ? `task ${task.task.id} score ${task.score}/${policy.threshold}${below ? ' (below)' : ' (at/above)'}`
      : 'no active task',
    next: task.active
      ? (below ? `score ${task.score} is below ${policy.threshold} — keep working` : null)
      : 'queue a task: node ~/bin/steroids-queue.mjs add "<goal>"',
  },
  {
    component: 'pin',
    ok: task.active ? Boolean(pinCheck.pinned && pinCheck.ok) : null,
    detail: task.active
      ? (pinCheck.pinned ? `pinned (ok=${pinCheck.ok})${pinCheck.reason ? ` — ${pinCheck.reason}` : ''}` : 'not approved (no valid pin sidecar)')
      : 'no active task',
    next: task.active && !(pinCheck.pinned && pinCheck.ok) ? 'approve: node ~/bin/steroids-queue.mjs approve <id>' : null,
  },
  {
    component: 'evidence',
    ok: evidence ? evidence.ok : null,
    detail: evidence ? `EVIDENCE ${evidence.ok ? 'OK' : `CLOSED (${evidence.reason})`} [${evidencePathFor(pinned, HOME)}]` : 'task does not require evidence',
    next: evidence && !evidence.ok ? 'capture: node ~/.steroids/harness/run.mjs evidence' : null,
  },
  {
    component: 'parity',
    ok: parity ? parity.ok : null,
    detail: parity ? `PARITY ${parity.ok ? 'OK' : `CLOSED (${parity.reason})`} [${comparePathFor(pinned, HOME)}]` : 'task does not require parity',
    next: parity && !parity.ok ? 'run: node ~/.steroids/harness/run.mjs compare --target <a> --build <b>' : null,
  },
  {
    component: 'prose/human',
    ok: proseOpen ? false : true,
    detail: proseOpen
      ? `${pendingHuman.length} prose check(s) unacknowledged: ${pendingHuman.slice(0, 5).join('; ')}`
      : (pendingHuman.length ? `${pendingHuman.length} prose check(s) acknowledged` : 'none'),
    next: proseOpen ? 'acknowledge: node ~/bin/steroids-queue.mjs ack <id>' : null,
  },
];

// ---- what the real gate would print (prediction, NOT a verdict) ----
const { state } = cache;
function predictedGate() {
  if (gate.stale) return localVerdict.open
    ? `GATE OPEN (local verdict — VM_UNKNOWN, cache ${GATE_FILE})`
    : `GATE CLOSED (LOCAL_${task.active ? 'FAIL' : 'UNKNOWN'}: ${localVerdict.reason}) — VM_UNKNOWN is not the failure`;
  if (!(state.complete || Number(state.score) >= Number(state.threshold))) return `GATE CLOSED: ${state.score}/${state.threshold} — keep working`;
  if (pinCheck.pinned && !pinCheck.ok) return `GATE CLOSED (pin): ${pinCheck.reason}`;
  if (below) return `GATE CLOSED (task ${task.task?.id}): ${task.score}/${policy.threshold} — keep working`;
  if (proseOpen) return `GATE CLOSED (human): ${pendingHuman.length} prose check(s) need acknowledgement`;
  return 'GATE OPEN: every branch would pass on current inputs';
}

const out = {
  explainedAt: new Date().toISOString(),
  notAVerdict: true,
  components: rows,
  localVerdictPreview: localVerdict,
  predictedGateOutput: predictedGate(),
};

if (asJson) {
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

console.log('gate-explain — READ-ONLY. Not a verdict; the human runs the real gate.');
console.log('(the agent is blocked from `run.mjs gate` on purpose: the human decides done)\n');
for (const r of rows) {
  console.log(`${mark(r.ok).padEnd(4)} ${r.component.padEnd(13)} ${r.detail}`);
  if (r.next) console.log(`     → next: ${r.next}`);
}
console.log(`\nlocal-gate preview (HARNESS_LOCAL_GATE=1 branch, VM cache ignored): ${localVerdict.open ? 'OPEN' : 'CLOSED'}${localVerdict.reason ? ` — ${localVerdict.reason}` : ''}`);
console.log(`predicted real-gate output: ${predictedGate()}`);
console.log('\nrun the real gate yourself: node ~/.steroids/harness/run.mjs gate');
process.exit(0);