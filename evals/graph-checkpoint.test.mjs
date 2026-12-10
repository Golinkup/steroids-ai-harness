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

test('CLI graph: init persists the current session so follow-up commands resume it, and a second init does not bleed into the first', async () => {
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'graph-cli-'));
  const RUN = join(process.cwd(), 'harness', 'run.mjs');
  const env = { ...process.env, HARNESS_GRAPH_DIR: dir };
  for (const k of ['HARNESS_SESSION', 'OPENCODE_SESSION_ID', 'STEROIDS_SESSION_ID', 'CLAUDE_SESSION_ID']) delete env[k];
  const cli = (...args) => spawnSync(process.execPath, [RUN, 'graph', ...args], { encoding: 'utf8', env, timeout: 60000 });
  const sessionOf = (out) => (out.match(/\(session: ([^)]+)\)/) || [])[1];
  const initA = cli('init', '--task', 'task-a', '--goal', 'A');
  assert.equal(initA.status, 0, initA.stderr);
  const sesA = sessionOf(initA.stdout);
  assert.ok(sesA, 'init prints its session id');
  assert.equal(cli('plan', 'a1', 'a2').status, 0, 'plan resumes the init session without env/flags');
  // Memory reads the same graph state: standalone `memory stats` must resolve
  // the pointer too, not demand a host session env.
  const mem = spawnSync(process.execPath, [RUN, 'memory', 'stats'], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(mem.status, 0, mem.stderr);
  assert.ok(JSON.parse(mem.stdout).episodic, 'memory stats resolves the init pointer without env');
  // Tools catalog is a CLI listing, not model context: it must not be the
  // progressive-mode empty array, and built-ins beyond the original 10 show.
  const cat = spawnSync(process.execPath, [RUN, 'tools', 'catalog'], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(cat.status, 0, cat.stderr);
  const catalog = JSON.parse(cat.stdout);
  assert.ok(catalog.length >= 17, `catalog lists built-in tools (got ${catalog.length})`);
  assert.ok(catalog.some((t) => t.name === 'memory'), 'memory tool is in the catalog');
  const found = spawnSync(process.execPath, [RUN, 'tools', 'search', '--query', 'memory'], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(found.status, 0, found.stderr);
  assert.ok(JSON.parse(found.stdout).some((t) => t.name === 'memory'), 'tools search finds the memory tool');
  // B4: markdown catalog export for docs.
  const md = spawnSync(process.execPath, [RUN, 'tools', 'catalog', '--markdown'], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /\| Tool \| Server \| Description \|/);
  assert.match(md.stdout, /\| memory \|/);
  // B5: memory record --stdin pipe mode (content never in argv).
  const rec = spawnSync(process.execPath, [RUN, 'memory', 'record', '--stdin', '--type', 'episodic'], { encoding: 'utf8', env, timeout: 60000, input: 'piped-memory-fact\n' });
  assert.equal(rec.status, 0, rec.stderr);
  const memAfter = spawnSync(process.execPath, [RUN, 'memory', 'stats'], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(JSON.parse(memAfter.stdout).episodic.events, 1, 'stdin record landed in episodic memory');
  const hit = spawnSync(process.execPath, [RUN, 'memory', 'retrieve', '--query', 'piped-memory-fact'], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(hit.status, 0, hit.stderr);
  assert.match(hit.stdout, /piped-memory-fact/, 'retrieval returns the piped content, not the --stdin token');
  const initB = cli('init', '--task', 'task-b', '--goal', 'B');
  assert.equal(initB.status, 0, initB.stderr);
  assert.equal(cli('plan', 'b1').status, 0);
  const run = cli('run', '--max-steps', '10');
  assert.equal(run.status, 0, run.stderr);
  const stateB = JSON.parse(cli('state').stdout);
  assert.equal(stateB.task.id, 'task-b', 'run followed the newest init, not the first');
  assert.equal(stateB.task.plan.length, 1);
  const stateA = JSON.parse(cli('state', '--session', sesA).stdout);
  assert.equal(stateA.task.id, 'task-a', 'the first session is still intact under its own id');
  assert.equal(stateA.task.plan.length, 2);
});
