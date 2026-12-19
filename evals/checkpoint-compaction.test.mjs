// G5: checkpoint compaction — the last N checkpoints PLUS the last PASSING one
// survive, the rest are pruned from index and disk, and resume correctness is
// preserved across compaction. No external deps (evals/deps.test.mjs enforces).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CheckpointStore } from '../harness/core/checkpoint.mjs';
import { createHarnessGraph } from '../harness/core/graph-engine.mjs';
import { createInitialState } from '../harness/core/state-schema.mjs';

const store = () => new CheckpointStore(join(mkdtempSync(join(tmpdir(), 'ckpt-compact-')), 'checkpoints.db'));
const ts = (i) => `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`;

function makeCp(sessionId, { step, verdict = null, createdAt, description = '' }) {
  const state = createInitialState(sessionId, 'task-1', 'demo');
  state.task.currentStep = step;
  if (verdict) state.gate.verdict = verdict;
  return {
    id: randomUUID(),
    state,
    parentId: undefined,
    step,
    description,
    createdAt,
    metadata: {},
  };
}

const planOf = (n) => Array.from({ length: n }, (_, i) => (
  { step: i + 1, description: `s${i + 1}`, status: 'pending', retries: 0, maxRetries: 3 }
));

test('compact keeps only the last N checkpoints when none passes', async () => {
  const st = store();
  const ids = [];
  for (let i = 1; i <= 10; i += 1) {
    const cp = makeCp('ses_a', { step: i, createdAt: ts(i) });
    await st.save(cp);
    ids.push(cp.id);
  }
  assert.equal(await st.compact('ses_a', 3), 7);
  const remaining = await st.getBySession('ses_a');
  assert.deepEqual(remaining.map((c) => c.id).sort(), ids.slice(7).sort());
  // Pruned state files are reclaimed from disk; survivors stay readable.
  assert.ok(!existsSync(join(st.checkpointsDir, `${ids[0]}.json`)), 'pruned state file deleted');
  assert.ok(existsSync(join(st.checkpointsDir, `${ids[9]}.json`)), 'surviving state file kept');
  assert.ok(await st.get(ids[9]), 'survivor still loads');
});

test('the last PASSING checkpoint survives even when it is older than the window', async () => {
  const st = store();
  const pass = makeCp('ses_b', { step: 1, verdict: 'local_pass', createdAt: ts(1), description: 'passing' });
  await st.save(pass);
  for (let i = 2; i <= 12; i += 1) {
    await st.save(makeCp('ses_b', { step: i, verdict: i === 5 ? 'local_blocked' : null, createdAt: ts(i) }));
  }
  assert.equal(await st.compact('ses_b', 2), 9);
  const remaining = await st.getBySession('ses_b');
  const remainingIds = new Set(remaining.map((c) => c.id));
  assert.ok(remainingIds.has(pass.id), 'the old PASSING checkpoint survives');
  assert.equal(remaining.length, 3, 'last 2 + the pinned passing one');
  // Resume correctness at the store level: the newest checkpoint is untouched.
  const latest = await st.getLatest('ses_b');
  assert.equal(latest.step, 12);
});

test('only vm_pass/local_pass count as PASSING; other verdicts prune like any checkpoint', async () => {
  const st = store();
  const verdicts = ['vm_unknown', 'local_closed', 'local_blocked', 'blocked', null];
  for (let i = 0; i < verdicts.length; i += 1) {
    await st.save(makeCp('ses_v', { step: i + 1, verdict: verdicts[i], createdAt: ts(i + 1) }));
  }
  assert.equal(await st.compact('ses_v', 0), verdicts.length);
  assert.equal((await st.getBySession('ses_v')).length, 0);
});

test('keep=0 still pins the last PASSING checkpoint', async () => {
  const st = store();
  const pass = makeCp('ses_z', { step: 1, verdict: 'vm_pass', createdAt: ts(1) });
  await st.save(pass);
  for (let i = 2; i <= 4; i += 1) {
    await st.save(makeCp('ses_z', { step: i, createdAt: ts(i) }));
  }
  assert.equal(await st.compact('ses_z', 0), 3);
  const survivors = await st.getBySession('ses_z');
  assert.deepEqual(survivors.map((c) => c.id), [pass.id]);
});

test('a PASSING checkpoint already inside the last-N window is not kept twice', async () => {
  const st = store();
  for (let i = 1; i <= 6; i += 1) {
    await st.save(makeCp('ses_w', { step: i, verdict: i === 5 ? 'vm_pass' : null, createdAt: ts(i) }));
  }
  assert.equal(await st.compact('ses_w', 3), 3);
  const remaining = await st.getBySession('ses_w');
  assert.deepEqual(remaining.map((c) => c.step), [4, 5, 6]);
});

test('compaction is scoped to one session', async () => {
  const st = store();
  for (let i = 1; i <= 5; i += 1) {
    await st.save(makeCp('ses_x', { step: i, createdAt: ts(i) }));
    await st.save(makeCp('ses_y', { step: i, createdAt: ts(i) }));
  }
  assert.equal(await st.compact('ses_x', 1), 4);
  assert.equal((await st.getBySession('ses_x')).length, 1);
  assert.equal((await st.getBySession('ses_y')).length, 5);
});

test('compaction is idempotent', async () => {
  const st = store();
  for (let i = 1; i <= 8; i += 1) {
    await st.save(makeCp('ses_i', { step: i, createdAt: ts(i) }));
  }
  assert.equal(await st.compact('ses_i', 3), 5);
  assert.equal(await st.compact('ses_i', 3), 0);
  assert.equal((await st.getBySession('ses_i')).length, 3);
});

test('compacting an empty session is a no-op', async () => {
  const st = store();
  assert.equal(await st.compact('ses_nobody', 5), 0);
});

test('a corrupt state file never counts as PASSING and never crashes compaction', async () => {
  const st = store();
  const cp = makeCp('ses_k', { step: 1, verdict: 'local_pass', createdAt: ts(1) });
  await st.save(cp);
  writeFileSync(join(st.checkpointsDir, `${cp.id}.json`), '{not json');
  const newer = makeCp('ses_k', { step: 2, createdAt: ts(2) });
  await st.save(newer);
  assert.equal(await st.compact('ses_k', 1), 1, 'the corrupt "passing" one is pruned');
  const survivors = await st.getBySession('ses_k');
  assert.deepEqual(survivors.map((c) => c.id), [newer.id]);
});

test('resume from a compacted set reaches the same final state as an uncompacted run', async () => {
  // Baseline: run the standard graph to completion with no compaction.
  const base = createHarnessGraph(store());
  base.initialize('ses_c', 'task-c', 'demo');
  base.getState().task.plan = planOf(3);
  await base.run(50);
  const baseFinal = base.getState();

  // Compacted: step partway through, prune hard, resume the newest survivor,
  // then walk the remaining graph to completion.
  const st = store();
  const eng = createHarnessGraph(st);
  eng.initialize('ses_c', 'task-c', 'demo');
  eng.getState().task.plan = planOf(3);
  await eng.step('context_build');
  await eng.step('tool_discovery');
  await eng.step('execute_step');
  await eng.step('verify');
  await eng.step('gate');
  const before = await st.getBySession('ses_c');
  assert.equal(before.length, 5);
  assert.equal(await st.compact('ses_c', 1), 4);
  const latest = await st.getLatest('ses_c');
  assert.ok(latest, 'the newest checkpoint survived compaction');
  for (const cp of before) {
    if (cp.id !== latest.id) assert.equal(await st.get(cp.id), null, 'pruned ids are no longer resumable');
  }

  const eng2 = createHarnessGraph(st);
  await eng2.resume(latest.id);
  assert.equal(eng2.getState().task.currentStep, 1);
  let node = 'gate';
  while (node) {
    node = await eng2.getNextNode(node);
    if (!node) break;
    await eng2.step(node);
  }
  const final = eng2.getState();
  assert.equal(final.task.currentStep, baseFinal.task.currentStep);
  assert.deepEqual(final.task.plan.map((s) => s.status), baseFinal.task.plan.map((s) => s.status));
  assert.equal(final.gate.verdict, baseFinal.gate.verdict);
  assert.equal(final.sessionId, baseFinal.sessionId);
  assert.equal(final.task.id, baseFinal.task.id);
});