// Wave graph orchestration tests: node mini-contracts (G1), per-node retry
// policy/fallback (G3), human nodes (G4), checkpoint compaction (G5), and
// plan time-budget estimation (B6). Hermetic: every store lives in a temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GraphEngine,
  computeBackoff,
  estimatePlanBudget,
  formatPlanEstimate,
  normalizeRetryPolicy,
} from '../harness/core/graph-engine.mjs';
import { estimatePlanBudget as estimatePlanBudgetDirect } from '../harness/core/graph-plan.mjs';
import {
  prepareNodeChecks,
  runNodeChecks,
  summarizeCheckReport,
  describeCheckFailure,
} from '../harness/core/graph-checks.mjs';
import { CheckpointStore } from '../harness/core/checkpoint.mjs';
import { createInitialState } from '../harness/core/state-schema.mjs';
import { answerQuestionFile } from '../harness/core/human-in-loop.mjs';

function tempDir(t, prefix = 'graph-orch-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function newStore(dir) {
  return new CheckpointStore(join(dir, 'checkpoints.db'));
}

test('G1: node checks normalize as done contracts and execute via verifyContract', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'evidence.txt'), 'ready\n');
  const contract = await prepareNodeChecks({
    checks: [
      { id: 'file-ok', type: 'file', path: 'evidence.txt', contains: 'ready' },
      { id: 'missing', type: 'file', path: 'missing.txt' },
    ],
    limits: { timeout_s: 5 },
  }, { nodeName: 'build' });
  assert.equal(contract.checks.length, 2);
  assert.equal(contract.checks[0].timeout_s, 5);

  const report = await runNodeChecks('build', contract, { root: dir });
  assert.equal(report.verdict, 'DONE_FAIL');
  assert.equal(report.node, 'build');
  assert.match(describeCheckFailure(report), /missing/);

  const ok = await runNodeChecks('build', [
    { id: 'ok', type: 'file', path: 'evidence.txt', contains: 'ready' },
  ], { root: dir });
  assert.equal(ok.verdict, 'DONE_PASS');
  const summary = summarizeCheckReport(ok, 'build');
  assert.equal(summary.node, 'build');
  assert.equal(summary.results[0].status, 'pass');

  const inferred = await prepareNodeChecks(['node -e "process.exit(0)"'], { nodeName: 'cmd' });
  assert.equal(inferred.checks[0].run, 'node -e "process.exit(0)"');
  assert.equal(inferred.checks[0].id, 'cmd-check-1');

  await assert.rejects(
    () => prepareNodeChecks({ checks: [{ id: 'bad', type: 'http', url: 'ftp://nope' }] }, { nodeName: 'bad' }),
    /invalid checks/,
  );
});

test('G1: a graph node mini-contract refuses to advance on DONE_FAIL', async (t) => {
  const dir = tempDir(t);
  const store = newStore(dir);
  const engine = new GraphEngine(store, { root: dir });
  engine.initialize('ses_g1', 'task-g1', 'demo');
  engine.getState().task.plan = [{ step: 1, description: 'write', status: 'pending' }];
  let runs = 0;
  engine.addNode('write', async (state) => {
    runs += 1;
    return {
      task: {
        plan: state.task.plan.map((p, i) => (i === 0 ? { ...p, status: 'done' } : p)),
        currentStep: state.task.currentStep + 1,
      },
    };
  }, { checks: [{ id: 'artifact', type: 'file', path: 'out.txt', contains: 'ok' }] });
  engine.setEntryPoint('write');

  await assert.rejects(() => engine.step('write'), (error) => {
    assert.equal(error.verdict, 'DONE_FAIL');
    assert.equal(error.code, 'DONE_FAIL');
    assert.match(error.message, /DONE_FAIL/);
    assert.equal(error.report.verdict, 'DONE_FAIL');
    assert.equal(error.report.results[0].status, 'fail');
    return true;
  });

  const refused = engine.getState();
  assert.equal(runs, 1);
  assert.equal(refused.task.currentStep, 0, 'failed node must not advance the plan pointer');
  assert.equal(refused.task.plan[0].status, 'pending', 'failed node must not commit plan updates');
  assert.equal(refused.verification.nodeChecks, undefined, 'no passing check summary committed');
  assert.ok(refused.memory.episodic.events.some((e) => e.type === 'step_failed' && e.payload.verdict === 'DONE_FAIL'));

  writeFileSync(join(dir, 'out.txt'), 'ok');
  const advanced = await engine.step('write');
  assert.equal(advanced.task.currentStep, 1);
  assert.equal(advanced.task.plan[0].status, 'done');
  assert.equal(advanced.verification.nodeChecks.at(-1).verdict, 'DONE_PASS');
  assert.equal(advanced.verification.nodeChecks.at(-1).node, 'write');
});

test('G1: node checks may be derived from state and set after addNode', async (t) => {
  const dir = tempDir(t);
  const engine = new GraphEngine(newStore(dir), { root: dir });
  engine.initialize('ses_g1f', 'task-g1f', 'demo');
  engine.getState().task.plan = [{ step: 1, description: 'emit', status: 'pending' }];
  engine.addNode('emit', async () => ({}));
  engine.setNodeChecks('emit', (state) => [
    { id: 'emitted', type: 'file', path: `out-${state.task.id}.txt` },
  ]);
  await assert.rejects(() => engine.step('emit'), (error) => error.verdict === 'DONE_FAIL');
  assert.equal(engine.getState().task.currentStep, 0);
  writeFileSync(join(dir, 'out-task-g1f.txt'), 'x');
  const state = await engine.step('emit');
  assert.equal(state.verification.nodeChecks.at(-1).verdict, 'DONE_PASS');
});

test('G3: retry policy normalization computes bounded exponential backoff', () => {
  const policy = normalizeRetryPolicy({
    maxRetries: 2,
    backoff_ms: 50,
    backoffFactor: 3,
    fallbackNode: 'safe',
  });
  assert.equal(policy.attempts, 3);
  assert.equal(policy.backoffMs, 50);
  assert.equal(policy.factor, 3);
  assert.equal(policy.fallback, 'safe');
  assert.equal(computeBackoff(policy, 1), 50);
  assert.equal(computeBackoff(policy, 2), 150);
  assert.equal(normalizeRetryPolicy(undefined).attempts, 1);
  assert.equal(normalizeRetryPolicy({ attempts: 3, backoffMs: 10, maxBackoffMs: 15, factor: 2 }).maxBackoffMs, 15);
});

test('G3: a node retries thrown errors and DONE_FAIL checks, then succeeds', async (t) => {
  const dir = tempDir(t);
  const store = newStore(dir);

  const engine = new GraphEngine(store, { root: dir });
  engine.initialize('ses_g3', 'task-g3', 'demo');
  engine.getState().task.plan = [{ step: 1, description: 'flaky', status: 'pending' }];
  let attempts = 0;
  engine.addNode('flaky', async (state) => {
    attempts += 1;
    if (attempts < 3) throw new Error(`boom ${attempts}`);
    return { task: { plan: state.task.plan.map((p) => ({ ...p, status: 'done' })), currentStep: 1 } };
  }, { retry: { attempts: 3, backoffMs: 1 } });
  const state = await engine.step('flaky');
  assert.equal(attempts, 3);
  assert.equal(state.task.currentStep, 1);
  const retries = state.memory.episodic.events.filter((e) => e.type === 'node_retry');
  assert.equal(retries.length, 2);
  assert.equal(retries[0].payload.attempt, 1);
  assert.equal(retries[0].payload.delayMs, 1);
  assert.equal(retries[1].payload.delayMs, 2);
  assert.ok(state.memory.episodic.events.some((e) => e.type === 'step_retry_success' && e.payload.attempts === 3));

  const dir2 = tempDir(t);
  const engine2 = new GraphEngine(newStore(dir2), { root: dir2 });
  engine2.initialize('ses_g3c', 'task-g3c', 'demo');
  engine2.getState().task.plan = [{ step: 1, description: 'produce', status: 'pending' }];
  let calls = 0;
  engine2.addNode('produce', async () => {
    calls += 1;
    if (calls === 3) writeFileSync(join(dir2, 'ready.txt'), 'yes');
    return {};
  }, {
    checks: [{ id: 'ready', type: 'file', path: 'ready.txt' }],
    retry: { attempts: 3, backoffMs: 0 },
  });
  const checked = await engine2.step('produce');
  assert.equal(calls, 3, 'DONE_FAIL checks also retry the node');
  assert.equal(checked.verification.nodeChecks.at(-1).verdict, 'DONE_PASS');
  const checkRetries = checked.memory.episodic.events.filter((e) => e.type === 'node_retry');
  assert.equal(checkRetries.length, 2);
  assert.equal(checkRetries[0].payload.verdict, 'DONE_FAIL');
});

test('G3: exhausted retries route to the fallback node and continue from its edges', async (t) => {
  const dir = tempDir(t);
  const engine = new GraphEngine(newStore(dir), { root: dir });
  engine.initialize('ses_g3f', 'task-g3f', 'demo');
  engine.getState().task.plan = [
    { step: 1, description: 'primary', status: 'pending' },
    { step: 2, description: 'after', status: 'pending' },
  ];
  let primaryRuns = 0;
  let recoverRuns = 0;
  let afterRuns = 0;
  engine.addNode('primary', async () => {
    primaryRuns += 1;
    throw new Error('primary down');
  }, { retry: { attempts: 2, backoffMs: 0, fallback: 'recover' } });
  engine.addNode('recover', async () => {
    recoverRuns += 1;
    return { memory: { working: { contextWindow: ['recovered'] } } };
  });
  engine.addNode('after', async (state) => {
    afterRuns += 1;
    return { task: { currentStep: Math.max(1, state.task.currentStep) } };
  });
  engine.setEntryPoint('primary').addEdge('primary', 'after').addEdge('recover', 'after');

  const state = await engine.run(10);
  assert.equal(primaryRuns, 2);
  assert.equal(recoverRuns, 1);
  assert.equal(afterRuns, 1, 'fallback replaced primary and routed via recover edges');
  assert.equal(engine.lastStepNode, 'after');
  assert.ok(state.memory.working.contextWindow.includes('recovered'));
  const fallbackEvents = state.memory.episodic.events.filter((e) => e.type === 'node_fallback');
  assert.equal(fallbackEvents.length, 1);
  assert.equal(fallbackEvents[0].payload.fallback, 'recover');
});

test('G4: a human node pauses the run, writes the question file, and resumes on answer', async (t) => {
  const dir = tempDir(t);
  const store = newStore(dir);
  const engine = new GraphEngine(store);
  engine.initialize('ses_g4', 'task-g4', 'demo');
  engine.getState().task.plan = [{ step: 1, description: 'ship', status: 'pending' }];
  let finished = 0;
  const questionFile = join(dir, 'ship-question.json');
  engine.addNode('start', async () => ({ memory: { working: { contextWindow: ['started'] } } }));
  engine.addHumanNode('approve', {
    question: 'Ship release?',
    options: [
      { label: 'Approve', value: 'approve' },
      { label: 'Reject', value: 'reject' },
    ],
    context: { release: 'v1' },
    questionFile,
  });
  engine.addNode('finish', async () => {
    finished += 1;
    return {};
  });
  engine.setEntryPoint('start').addEdge('start', 'approve').addEdge('approve', 'finish');

  const paused = await engine.run(10);
  assert.equal(engine.isPaused(), true);
  assert.equal(finished, 0, 'human node must pause before downstream nodes');
  assert.equal(paused.graph.pausedAt, 'approve');
  const pending = paused.approvals.find((a) => a.status === 'pending');
  assert.ok(pending);
  assert.equal(pending.node, 'approve');
  assert.equal(pending.questionFile, questionFile);

  const question = JSON.parse(readFileSync(questionFile, 'utf8'));
  assert.equal(question.id, pending.id);
  assert.equal(question.node, 'approve');
  assert.equal(question.question, 'Ship release?');
  assert.equal(question.status, 'pending');
  assert.equal(question.sessionId, 'ses_g4');
  assert.deepEqual(question.context, { release: 'v1' });
  assert.equal(question.options.length, 2);
  assert.equal(engine.getPendingQuestion().file, questionFile);

  const saved = await store.getLatest('ses_g4');
  assert.ok(saved, 'human pause is checkpointed');
  assert.ok(saved.state.approvals.some((a) => a.status === 'pending'));

  answerQuestionFile(questionFile, 'approve');
  const done = await engine.run(10);
  assert.equal(engine.isPaused(), false);
  assert.equal(finished, 1);
  assert.equal(done.graph.pausedAt, undefined);
  const resolved = done.approvals.find((a) => a.id === pending.id);
  assert.equal(resolved.status, 'approved');
  assert.equal(resolved.processed, true);
  const answered = JSON.parse(readFileSync(questionFile, 'utf8'));
  assert.equal(answered.status, 'approved');
  assert.equal(answered.approved, true);
  assert.ok(done.memory.episodic.events.some((e) => e.type === 'human_question'));
  assert.ok(done.memory.episodic.events.some((e) => e.type === 'human_resolved'));
});

test('G4: plan-entry human nodes use a default question file and rejected gates stay paused', async (t) => {
  const dir = tempDir(t);
  const store = newStore(dir);
  const engine = new GraphEngine(store);
  engine.initialize('ses_g4p', 'task-g4p', 'demo');
  engine.getState().task.plan = [
    { step: 1, description: 'manual-gate', type: 'human', question: 'Proceed with plan?', status: 'pending' },
  ];
  engine.setEntryPoint('manual-gate');

  const paused = await engine.run(5);
  assert.equal(engine.isPaused(), true);
  const pending = paused.approvals.find((a) => a.status === 'pending');
  assert.ok(pending);
  assert.equal(pending.question, 'Proceed with plan?');
  assert.ok(pending.questionFile.startsWith(dir), 'default question file lives beside the checkpoint store');
  assert.ok(existsSync(pending.questionFile));

  answerQuestionFile(pending.questionFile, 'reject');
  const rejected = await engine.run(5);
  assert.equal(engine.isPaused(), true, 'a rejected human gate does not advance');
  assert.equal(rejected.approvals.find((a) => a.id === pending.id).status, 'rejected');
  assert.ok(rejected.memory.episodic.events.some((e) => e.type === 'step_paused' && e.payload.reason === 'human_rejected'));

  const fresh = new GraphEngine(store);
  fresh.initialize('ses_g4p2', 'task-g4p2', 'demo');
  fresh.getState().task.plan = [
    { step: 1, description: 'manual-gate2', type: 'human', question: 'Second gate?', status: 'pending' },
  ];
  fresh.setEntryPoint('manual-gate2');
  const paused2 = await fresh.run(5);
  const pending2 = paused2.approvals.find((a) => a.status === 'pending');
  answerQuestionFile(pending2.questionFile, 'yes');
  const approved = await fresh.run(5);
  assert.equal(fresh.isPaused(), false);
  assert.equal(approved.approvals.find((a) => a.id === pending2.id).status, 'approved');
});

test('G5: checkpoint compaction keeps the last N plus the last PASSING checkpoint', async (t) => {
  const dir = tempDir(t);
  const store = newStore(dir);
  const session = 'ses_g5';
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  const save = async (step, createdAt, metadata = {}, sid = session) => {
    const id = randomUUID();
    const state = createInitialState(sid, 'task-g5', 'demo');
    state.task.currentStep = step;
    await store.save({ id, state, step, description: `cp-${step}`, createdAt, metadata });
    return id;
  };

  const passingId = await save(1, new Date(base).toISOString(), { passing: true });
  const ids = [passingId];
  for (let step = 2; step <= 6; step += 1) {
    ids.push(await save(step, new Date(base + step * 1000).toISOString(), step === 4 ? { verdict: 'DONE_FAIL' } : {}));
  }
  const otherId = await save(1, new Date(base + 9000).toISOString(), { passing: false }, 'ses_other');

  const removed = await store.compact(session, 2);
  assert.equal(removed, 3, 'steps 2-4 removed; old passing step 1 and last 2 (5,6) kept');
  const kept = await store.getBySession(session);
  assert.deepEqual(kept.map((cp) => cp.step).sort((a, b) => a - b), [1, 5, 6]);
  assert.equal((await store.get(passingId)).metadata.passing, true);
  assert.equal(await store.get(ids[1]), null);
  assert.equal(await store.get(ids[2]), null);
  assert.equal(await store.get(ids[3]), null);
  assert.equal(existsSync(join(store.checkpointsDir, `${ids[2]}.json`)), false, 'removed state file is deleted');
  assert.equal(existsSync(join(store.checkpointsDir, `${passingId}.json`)), true);
  assert.ok(await store.get(otherId), 'other sessions are untouched');

  // Store-configured auto-compaction; PASSING recognized from state.gate.verdict.
  const autoDir = tempDir(t, 'graph-compact-');
  const auto = new CheckpointStore(join(autoDir, 'checkpoints.db'), { maxCheckpoints: 2 });
  const saveAuto = async (step, verdict) => {
    const id = randomUUID();
    const state = createInitialState('ses_auto', 'task-auto', 'demo');
    state.gate = { verdict };
    state.task.currentStep = step;
    await auto.save({
      id, state, step, description: `auto-${step}`,
      createdAt: new Date(base + step * 1000).toISOString(), metadata: {},
    });
    return id;
  };
  const autoPass = await saveAuto(1, 'local_pass');
  await saveAuto(2, 'local_blocked');
  await saveAuto(3, 'local_blocked');
  await saveAuto(4, 'local_blocked');
  const autoKept = await auto.getBySession('ses_auto');
  assert.deepEqual(autoKept.map((cp) => cp.step).sort((a, b) => a - b), [1, 3, 4]);
  assert.ok(await auto.get(autoPass), 'old passing checkpoint survives auto-compaction');
});

test('B6: estimatePlan sums per-node timeout budgets with plan/node/default precedence', async (t) => {
  const dir = tempDir(t);
  const engine = new GraphEngine(newStore(dir), { root: dir, defaultTimeoutMs: 2000 });
  engine.initialize('ses_b6', 'task-b6', 'demo');
  engine.addNode('build', async () => ({}), { timeoutMs: 5000 });
  engine.addNode('test', async () => ({}), { timeout_s: 3 });
  engine.getState().task.plan = [
    { step: 1, description: 'build', status: 'pending', timeoutMs: 4000 },
    { step: 2, description: 'test', status: 'pending' },
    { step: 3, description: 'deploy', status: 'pending' },
  ];
  const estimate = engine.estimatePlan();
  assert.equal(estimate.count, 3);
  assert.equal(estimate.totalMs, 9000);
  assert.equal(estimate.totalSeconds, 9);
  assert.equal(estimate.steps[0].timeoutMs, 4000);
  assert.equal(estimate.steps[0].source, 'plan');
  assert.equal(estimate.steps[1].timeoutMs, 3000);
  assert.equal(estimate.steps[1].source, 'node');
  assert.equal(estimate.steps[2].timeoutMs, 2000);
  assert.equal(estimate.steps[2].source, 'default');
  assert.match(formatPlanEstimate(estimate), /Estimated runtime: 9s/);
  assert.match(formatPlanEstimate(estimate, { verbose: true }), /deploy/);

  const plain = new GraphEngine(newStore(tempDir(t)), { root: dir });
  plain.initialize('ses_b6b', 'task-b6b', 'demo');
  plain.addNode('solo', async () => ({}), { timeoutMs: 1500 });
  assert.equal(plain.estimatePlan([{ description: 'solo' }]).totalMs, 1500);
  assert.equal(plain.estimatePlan([{ description: 'unknown' }]).totalMs, 120000, 'falls back to config.verificationTimeout');

  assert.equal(estimatePlanBudget([{ description: 'a', timeoutMs: 250 }, { description: 'b', timeoutMs: 750 }]).totalMs, 1000);
  assert.equal(estimatePlanBudgetDirect([{ description: 'x', timeout_s: 2 }]).totalMs, 2000);
});
