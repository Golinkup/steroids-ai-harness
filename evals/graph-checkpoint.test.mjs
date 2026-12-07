// Regression tests for graph state, checkpoints and the graph engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CheckpointStore } from '../harness/core/checkpoint.mjs';
import { createHarnessGraph, GraphEngine } from '../harness/core/graph-engine.mjs';
import { validateState, validateCheckpoint, migrateState, createInitialState } from '../harness/core/state-schema.mjs';
import { HumanInLoop, humanApprovalNode } from '../harness/core/human-in-loop.mjs';

const store = () => new CheckpointStore(join(mkdtempSync(join(tmpdir(), 'graph-')), 'checkpoints.db'));

test('state validation accepts real ses_ session ids and rejects junk', () => {
  const state = createInitialState('ses_daf0384c3ffelxF2utELxkR9Q2', 'task-1', 'demo');
  assert.equal(validateState(state).sessionId, 'ses_daf0384c3ffelxF2utELxkR9Q2');
  assert.throws(() => validateState({ ...state, sessionId: '' }));
  assert.throws(() => validateState({ ...state, sessionId: 'has space' }));
});

test('checkpoint get rejects a path-traversal id', async () => {
  const st = store();
  assert.equal(await st.get('../../etc/passwd'), null);
});

test('getLatest returns the newest checkpoint even when steps tie', async () => {
  const st = store();
  const make = (description, createdAt) => ({
    id: randomUUID(),
    state: createInitialState('ses_x', 'task-1', 'demo'),
    parentId: undefined,
    step: 0,
    description,
    createdAt,
    metadata: {},
  });
  await st.save(make('old', '2026-01-01T00:00:00.000Z'));
  await st.save(make('new', '2026-01-02T00:00:00.000Z'));
  const latest = await st.getLatest('ses_x');
  assert.equal(latest.description, 'new');
});

test('graph run executes every planned step', async () => {
  const engine = createHarnessGraph(store());
  engine.initialize('ses_x', 'task-1', 'demo');
  engine.getState().task.plan = [
    { step: 1, description: 'one', status: 'pending', retries: 0, maxRetries: 3 },
    { step: 2, description: 'two', status: 'pending', retries: 0, maxRetries: 3 },
  ];
  await engine.run();
  const state = engine.getState();
  assert.equal(state.task.currentStep, 2);
  assert.ok(state.task.plan.every((s) => s.status === 'done'));
});

test('graph step falls back to a real node when the plan text is not a node', async () => {
  const engine = createHarnessGraph(store());
  engine.initialize('ses_x', 'task-1', 'demo');
  engine.getState().task.plan = [{ step: 1, description: 'a human sentence', status: 'pending' }];
  const state = await engine.step();
  assert.ok(state);
});

test('a valid checkpoint passes its own schema', () => {
  const checkpoint = {
    id: randomUUID(),
    state: createInitialState('ses_x', 'task-1', 'demo'),
    step: 0,
    description: 'first',
    createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    metadata: {},
  };
  assert.doesNotThrow(() => validateCheckpoint(checkpoint));
});

test('migrateState preserves plan, approvals, memory and session identity', () => {
  const legacy = {
    version: 1,
    sessionId: 'ses_legacy',
    task: { id: 't', description: 'old task', plan: [{ step: 1, description: 'one' }], currentStep: 1 },
    approvals: [{ id: 'a1', status: 'pending' }],
    memory: { episodic: { events: [{ id: 'e1' }] } },
  };
  const migrated = migrateState(legacy);
  assert.equal(migrated.version, 2);
  assert.equal(migrated.sessionId, 'ses_legacy');
  assert.equal(migrated.task.plan.length, 1);
  assert.equal(migrated.task.currentStep, 1);
  assert.equal(migrated.approvals.length, 1);
  assert.equal(migrated.memory.episodic.events.length, 1);
  assert.equal(migrated.memory.working.maxTokens, 8000);
});

test('resume migrates a v1 checkpoint instead of restoring it broken', async () => {
  const st = store();
  const id = randomUUID();
  const legacy = {
    version: 1,
    sessionId: 'ses_legacy',
    task: { id: 't', description: 'old', plan: [], currentStep: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await st.save({ id, state: legacy, step: 0, description: 'v1', createdAt: new Date().toISOString(), metadata: {} });
  const engine = new GraphEngine(st);
  const state = await engine.resume(id);
  assert.deepEqual(state.approvals, []);
  assert.ok(state.memory.episodic);
});

test('mergeState keeps sibling fields in nested updates', () => {
  const engine = createHarnessGraph(store());
  const state = engine.initialize('ses_x', 'task-1', 'demo');
  state.memory.working.maxTokens = 32000;
  const merged = engine.mergeState(state, { memory: { working: { contextWindow: ['x'] } } });
  assert.equal(merged.memory.working.maxTokens, 32000);
  assert.deepEqual(merged.memory.working.contextWindow, ['x']);
});

test('run does not throw when the graph completes exactly at the step budget', async () => {
  const engine = new GraphEngine(store());
  engine.addNode('a', async () => ({})).addNode('b', async () => ({})).setEntryPoint('a').addEdge('a', 'b');
  engine.initialize('ses_x', 'task-1', 'demo');
  await engine.run(2);
});

test('an in-flight approval waiter observes an external resolution', async () => {
  const hil = new HumanInLoop();
  const state = { approvals: [], gate: {} };
  const waiting = hil.requestApproval(state, 1, 'why', {}, undefined, 5000);
  const id = state.approvals[0].id;
  hil.resolve(id, { approved: true, option: 'continue', resolver: 'test' });
  const resolution = await waiting;
  assert.equal(resolution.approved, true);
  assert.equal(resolution.option, 'continue');
});

test('humanApprovalNode rehydrates a pending approval after a restart', async () => {
  const hil = new HumanInLoop();
  hil.registerHandler(async () => ({ approved: true, option: 'continue', resolver: 'handler' }));
  const state = {
    approvals: [{ id: 'approval-1', step: 0, reason: 'gate', status: 'pending' }],
    gate: { verdict: 'local_blocked', score: 10 },
    task: { plan: [{ step: 1, description: 'one' }] },
  };
  const update = await humanApprovalNode(state, hil);
  assert.equal(update.approvals[0].status, 'approved');
  assert.equal(state.approvals.length, 1, 'no duplicate approval entry');
});
