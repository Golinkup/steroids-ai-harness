// G1 (node mini-contracts) + G3 (per-node retry policy) for the graph engine.
// The engine must refuse to advance a node whose checks DONE_FAIL, honor
// per-node attempts/backoff/fallback, and leave contract-less nodes untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CheckpointStore } from '../harness/core/checkpoint.mjs';
import { GraphEngine } from '../harness/core/graph-engine.mjs';

const store = () => new CheckpointStore(join(mkdtempSync(join(tmpdir(), 'gnc-')), 'checkpoints.db'));
const eventsOf = (engine, type) =>
  engine.getState().memory.episodic.events.filter((e) => e.type === type);

test('G1: a node with failing checks refuses to advance (no merge, no checkpoint, rejection)', async () => {
  const st = store();
  const engine = new GraphEngine(st);
  engine
    .addNode('work', async () => ({ gate: { score: 99 }, marker: 'should-not-land' }), {
      checks: [() => false],
    })
    .addNode('done', async () => ({}))
    .setEntryPoint('work')
    .addEdge('work', 'done');
  engine.initialize('ses_x', 'task-1', 'demo');

  await assert.rejects(() => engine.step('work'), /work DONE_FAIL/);
  const state = engine.getState();
  assert.equal(state.marker, undefined, 'node updates are not merged on DONE_FAIL');
  assert.equal(state.gate.score, undefined, 'no partial state progression');
  assert.equal(state.task.currentStep, 0);
  assert.equal(await st.getLatest('ses_x'), null, 'no checkpoint is written for a refused step');
  assert.equal(eventsOf(engine, 'node_attempt').length, 1);
  assert.equal(eventsOf(engine, 'step_failed').length, 1);
  assert.equal(eventsOf(engine, 'step_complete').length, 0);
});

test('G1: check failure reason and throwing checks are recorded; passing checks advance', async () => {
  const engine = new GraphEngine(store());
  let seen = null;
  engine.addNode('work', async () => ({ marker: 'landed' }), {
    checks: [
      async (state, updates) => { seen = { state, updates }; return { pass: false, reason: 'score 10 < 80' }; },
    ],
  });
  engine.initialize('ses_x', 'task-1', 'demo');
  await assert.rejects(() => engine.step('work'), /score 10 < 80/);
  assert.equal(seen.updates.marker, 'landed', 'checks receive the candidate updates');
  assert.equal(seen.state.task.id, 'task-1', 'checks receive the state');

  // Same node, now every check passes: the step commits.
  engine.setNodeContract('work', { checks: [() => true, () => ({ pass: true })] });
  const state = await engine.step('work');
  assert.equal(state.marker, 'landed');
  assert.equal(eventsOf(engine, 'step_complete').length, 1);
});

test('G1: a check that throws counts as a failed check, not a crash', async () => {
  const engine = new GraphEngine(store());
  engine.addNode('work', async () => ({}), {
    checks: [() => { throw new Error('check exploded'); }],
  });
  engine.initialize('ses_x', 'task-1', 'demo');
  await assert.rejects(() => engine.step('work'), /check exploded/);
  assert.match(eventsOf(engine, 'node_attempt')[0].payload.reason, /check 1 threw: check exploded/);
});

test('G3: per-node retries are honored — fail, fail, pass with retries: 2', async () => {
  const engine = new GraphEngine(store());
  let calls = 0;
  engine.addNode('flaky', async () => { calls += 1; return { marker: `run-${calls}` }; }, {
    retries: 2,
    checks: [() => calls >= 3], // fails on attempts 1 and 2, passes on 3
  });
  engine.initialize('ses_x', 'task-1', 'demo');
  const state = await engine.step('flaky');
  assert.equal(calls, 3, 'node re-ran until its checks passed');
  assert.equal(state.marker, 'run-3');
  const attempts = eventsOf(engine, 'node_attempt');
  assert.deepEqual(attempts.map((e) => e.payload.attempt), [1, 2]);
  assert.equal(eventsOf(engine, 'step_complete').length, 1);
});

test('G3: backoff doubles per retry and is recorded', async () => {
  const engine = new GraphEngine(store());
  let calls = 0;
  engine.addNode('slow', async () => { calls += 1; return {}; }, {
    retries: 2,
    backoffMs: 5,
    checks: [() => false],
  });
  engine.initialize('ses_x', 'task-1', 'demo');
  const t0 = Date.now();
  await assert.rejects(() => engine.step('slow'));
  assert.equal(calls, 3);
  assert.deepEqual(eventsOf(engine, 'node_retry').map((e) => e.payload.backoffMs), [5, 10]);
  assert.ok(Date.now() - t0 >= 15, 'the engine actually slept through the backoffs');
});

test('G3: fallback node runs when all attempts fail, and is recorded', async () => {
  const st = store();
  const engine = new GraphEngine(st);
  let riskyCalls = 0;
  let safeCalls = 0;
  engine
    .addNode('risky', async () => { riskyCalls += 1; return { marker: 'risky' }; }, {
      retries: 1,
      checks: [() => false],
      fallback: 'safe',
    })
    .addNode('safe', async () => { safeCalls += 1; return { marker: 'safe' }; });
  engine.initialize('ses_x', 'task-1', 'demo');
  const state = await engine.step('risky');
  assert.equal(riskyCalls, 2, 'risky exhausted attempts (1 + 1 retry)');
  assert.equal(safeCalls, 1, 'fallback ran exactly once');
  assert.equal(state.marker, 'safe', 'fallback updates are committed');
  const fb = eventsOf(engine, 'node_fallback');
  assert.equal(fb.length, 1);
  assert.deepEqual([fb[0].payload.node, fb[0].payload.fallback], ['risky', 'safe']);
});

test('G3: a failing fallback still refuses to advance', async () => {
  const engine = new GraphEngine(store());
  engine
    .addNode('risky', async () => ({}), { checks: [() => false], fallback: 'also_bad' })
    .addNode('also_bad', async () => ({}), { checks: [() => false] });
  engine.initialize('ses_x', 'task-1', 'demo');
  await assert.rejects(() => engine.step('risky'), /risky DONE_FAIL[\s\S]*also_bad also failed/);
  assert.equal(eventsOf(engine, 'node_fallback').length, 1);
  assert.equal(engine.getState().task.currentStep, 0);
});

test('G3: a node with no checks retries on thrown errors', async () => {
  const engine = new GraphEngine(store());
  let calls = 0;
  engine.addNode('boom', async () => { calls += 1; if (calls < 3) throw new Error('transient'); return { marker: 'ok' }; }, {
    retries: 2,
    backoffMs: 1,
  });
  engine.initialize('ses_x', 'task-1', 'demo');
  const state = await engine.step('boom');
  assert.equal(calls, 3);
  assert.equal(state.marker, 'ok');
});

test('no regression: a node without a contract behaves exactly as before', async () => {
  const engine = new GraphEngine(store());
  engine.addNode('plain', async () => ({ marker: 'x' }));
  engine.initialize('ses_x', 'task-1', 'demo');
  const state = await engine.step('plain');
  assert.equal(state.marker, 'x');
  assert.deepEqual(eventsOf(engine, 'node_attempt'), []);
  assert.deepEqual(eventsOf(engine, 'node_retry'), []);
  assert.deepEqual(eventsOf(engine, 'node_fallback'), []);
  assert.deepEqual(eventsOf(engine, 'step_complete').map((e) => e.payload.node), ['plain']);
});

test('no regression: contract-less node errors propagate unchanged', async () => {
  const engine = new GraphEngine(store());
  engine.addNode('plain', async () => { throw new Error('boom-raw'); });
  engine.initialize('ses_x', 'task-1', 'demo');
  await assert.rejects(() => engine.step('plain'), /^Error: boom-raw$/);
  assert.deepEqual(eventsOf(engine, 'node_attempt'), [], 'no policy events on the legacy path');
  assert.equal(eventsOf(engine, 'step_failed').length, 1);
});

test('run() stops at a refused node and never reaches the next one', async () => {
  const engine = new GraphEngine(store());
  let bCalls = 0;
  engine
    .addNode('a', async () => ({}), { checks: [() => false] })
    .addNode('b', async () => { bCalls += 1; return {}; })
    .setEntryPoint('a')
    .addEdge('a', 'b');
  engine.initialize('ses_x', 'task-1', 'demo');
  await assert.rejects(() => engine.run(), /a DONE_FAIL/);
  assert.equal(bCalls, 0);
});

test('contract shape is validated at registration', () => {
  const engine = new GraphEngine(store());
  assert.throws(() => engine.addNode('n', async () => ({}), { checks: 'nope' }), /checks must be an array/);
  assert.throws(() => engine.addNode('n', async () => ({}), { retries: -1 }), /retries must be a non-negative integer/);
  assert.throws(() => engine.addNode('n', async () => ({}), { backoffMs: 'fast' }), /backoffMs must be a non-negative number/);
  assert.throws(() => engine.addNode('n', async () => ({}), { fallback: 42 }), /fallback must be a node name string/);
  assert.throws(() => engine.setNodeContract('missing', { checks: [] }), /Node missing not found/);
});