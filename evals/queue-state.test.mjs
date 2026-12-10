// The false-completion laws, as regression tests.
//
//   A queue item is only removed by Verifier PASS, never by Agent DONE.
//
// Covers the queue state machine (scripts/queue-state.mjs) and the graph
// engine's stop-capability invariant (no worker edge to END).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  initialStatus, transition, assertInvariants,
  loadStatus, saveStatus, TODO, IN_PROGRESS, DONE, PARKED,
} from '../scripts/queue-state.mjs';

const ctx = { maxAttempts: 3 };

test('agent_done is a no-op from every state — the agent cannot touch the machine', () => {
  for (const status of [TODO, IN_PROGRESS, DONE, PARKED]) {
    const before = { ...initialStatus(), status, attempts: 2, last_error: 'e' };
    const after = transition(before, { type: 'agent_done' }, ctx);
    // the timestamp legitimately updates; nothing else may move
    assert.equal(after.status, before.status);
    assert.equal(after.attempts, before.attempts);
    assert.equal(after.last_error, before.last_error);
  }
});

test('done is reachable ONLY through verifier_pass', () => {
  // from todo, the only legal event is pickup — verifier_pass throws there
  assert.throws(() => transition(initialStatus(), { type: 'verifier_pass' }, ctx));
  const only = transition({ ...initialStatus(), status: IN_PROGRESS }, { type: 'verifier_pass' }, ctx);
  assert.equal(only.status, DONE);
});

test('verifier_fail puts the task back in the queue (todo) with the error recorded', () => {
  const s = transition({ ...initialStatus(), status: IN_PROGRESS }, { type: 'verifier_fail', error: 'pytest failed' }, ctx);
  assert.equal(s.status, TODO);
  assert.equal(s.attempts, 1);
  assert.match(s.last_error, /pytest failed/);
});

test('after maxAttempts real verifier failures the verifier parks it — never the agent', () => {
  let s = { ...initialStatus(), status: IN_PROGRESS };
  s = transition(s, { type: 'verifier_fail', error: 'e1' }, ctx);
  assert.equal(s.status, TODO);
  s = transition(s, { type: 'pickup' }, ctx);
  s = transition(s, { type: 'verifier_fail', error: 'e2' }, ctx);
  assert.equal(s.status, TODO);
  s = transition(s, { type: 'pickup' }, ctx);
  s = transition(s, { type: 'verifier_fail', error: 'e3' }, ctx);
  assert.equal(s.status, PARKED); // verifier-driven, evidence: 3 logged failures
  assert.equal(s.parked_reason, 'max verifier failures');
});

test('done is terminal: no event moves it', () => {
  for (const ev of [
    { type: 'pickup' }, { type: 'agent_done' }, { type: 'verifier_fail', error: 'x' },
    { type: 'verifier_park', error: 'x' },
  ]) {
    let d = null;
    try { d = transition({ ...initialStatus(), status: DONE }, ev, ctx); } catch { continue; } // illegal move throws — fine
    assert.equal(d.status, DONE); // if it doesn't throw, it must stay done
  }
});

test('invariant sweep: no event sequence without verifier_pass reaches done', () => {
  const r = assertInvariants(3);
  assert.ok(r.statesSeen >= 10, `sweep covered only ${r.statesSeen} states`); // bound, not exact count
});

test('status.json round-trips through the task directory', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'qstate-')), '01-demo');
  mkdirSync(dir, { recursive: true });
  assert.equal(loadStatus(dir).status, TODO); // defaults when absent
  saveStatus(dir, transition(loadStatus(dir), { type: 'pickup' }, ctx));
  assert.equal(loadStatus(dir).status, IN_PROGRESS);
});

test('crash recovery: pickup from IN_PROGRESS resumes mid-task work, attempts preserved', () => {
  // a run died with the task in_progress — the next run must resume it, not die
  const crashed = { ...initialStatus(), status: IN_PROGRESS, attempts: 2, last_error: 'prior fail' };
  const resumed = transition(crashed, { type: 'pickup' }, ctx);
  assert.equal(resumed.status, IN_PROGRESS);
  assert.equal(resumed.attempts, 2); // no reset — attempts belong to the verifier
  // and the resumed task can still be failed/parked correctly
  const after = transition(resumed, { type: 'verifier_fail', error: 'e3' }, ctx);
  assert.equal(after.status, PARKED); // attempt 3 of 3
});

// The real graph test (top-level import keeps it simple):
import { createHarnessGraph as makeGraph } from '../harness/core/graph-engine.mjs';
import { CheckpointStore } from '../harness/core/checkpoint.mjs';

test('standard graph: only the gate can end the run; worker always continues to verify', () => {
  const store = new CheckpointStore(join(mkdtempSync(join(tmpdir(), 'qgraph-')), 'cp.db'));
  const engine = makeGraph(store);
  assert.deepEqual(engine.stopCapableNodes(), ['gate']);
  // and the worker's continuation is real: execute_step → verify → gate
  const edges = engine.edges;
  assert.ok(edges.get('execute_step').some((e) => e.target === 'verify'));
  assert.ok(edges.get('verify').some((e) => e.target === 'gate'));
});
