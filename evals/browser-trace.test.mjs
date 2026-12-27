// browser-trace.test.mjs — ROADMAP E8 (machine-checkable browser trace) and
// LA9 (askChoice probabilities drive multi-candidate actions).
// The whole runBrowserGoal loop is driven through its documented `deps` seam:
// no browser, no WebDriver, no Laya server — same pattern as browser-wait.test.mjs.
// The trace is asserted with verifyBrowserTrace (the same function the CLI
// `--verify-trace` and a contract check would call), plus one real CLI spawn.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  runBrowserGoal,
  verifyBrowserTrace,
  decide,
  BROWSER_TRACE_SCHEMA,
  MULTI_CANDIDATE_CONFIDENCE,
} from '../harness/browser-agent.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const twoElementPage = {
  url: 'https://spa.test/',
  title: 'SPA',
  text: 'body',
  elements: [{ index: 1, label: 'Alpha', op: 'click' }, { index: 2, label: 'Beta', op: 'click' }],
};

function baseDeps(over = {}) {
  return {
    wd: async () => true,
    loadSession: async () => 'ses_test',
    waitForPage: async () => ({ ready: true, readyState: 'complete', elements: 2 }),
    readPage: async () => twoElementPage,
    ...over,
  };
}

// --- E8: runBrowserGoal emits a machine-checkable trace ------------------------
test('a completed goal writes a trace that verifyBrowserTrace accepts', async () => {
  const dir = tmp('trace-');
  const traceFile = path.join(dir, 'nested', 'browser-trace.json');
  let actCalls = 0;
  const deps = baseDeps({
    decide: async () => ({ action: 'click', element: 1, label: 'Alpha', confidence: 0.9, elapsedMs: 3 }),
    act: async () => { actCalls += 1; return { done: actCalls >= 2, action: 'click', label: 'Alpha' }; },
  });
  const result = await runBrowserGoal({ goal: 'click through', url: twoElementPage.url, maxSteps: 8, deps, traceFile });
  assert.equal(result.ok, true);
  assert.equal(result.completed, true);
  assert.equal(result.stopped, 'done');
  assert.equal(result.traceFile, traceFile);
  assert.equal(actCalls, 2);

  const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8'));
  assert.equal(trace.schema, BROWSER_TRACE_SCHEMA);
  assert.equal(trace.goal, 'click through');
  assert.equal(trace.sessionId, 'ses_test');
  assert.equal(trace.completed, true);
  assert.equal(trace.stepCount, 2);
  assert.equal(trace.steps.length, 2);
  assert.equal(trace.steps[0].step, 1);
  assert.ok(Number.isFinite(Date.parse(trace.startedAt)));
  assert.ok(Number.isFinite(Date.parse(trace.ts)));
  assert.ok(trace.durationMs >= 0);

  const verdict = verifyBrowserTrace(trace);
  assert.equal(verdict.ok, true, verdict.reason);
  assert.equal(verdict.completed, true);
  assert.equal(verdict.stepCount, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('verifyBrowserTrace rejects malformed, incomplete and inconsistent traces', () => {
  const good = {
    schema: BROWSER_TRACE_SCHEMA,
    startedAt: new Date(Date.now() - 1000).toISOString(),
    ts: new Date().toISOString(),
    goal: 'g',
    ok: true,
    completed: true,
    stopped: 'done',
    steps: [{ step: 1, action: 'done', label: 'Finish', confidence: 0.9, result: { done: true } }],
  };
  assert.equal(verifyBrowserTrace(good).ok, true);
  assert.match(verifyBrowserTrace({ ...good, schema: 'other.v9' }).reason, /unknown trace schema/);
  assert.match(verifyBrowserTrace({ ...good, goal: ' ' }).reason, /no goal/);
  assert.match(verifyBrowserTrace({ ...good, steps: [{ step: 2, action: 'done', label: 'x' }] }).reason, /wrong step number/);
  assert.match(verifyBrowserTrace({ ...good, steps: [{ step: 1, action: 'teleport', label: 'x' }] }).reason, /invalid action/);
  assert.match(verifyBrowserTrace({ ...good, steps: [{ step: 1, action: 'done', label: '' }] }).reason, /no label/);
  assert.match(verifyBrowserTrace({ ...good, ts: 'not-a-date' }).reason, /invalid timestamps/);
  // completed flag must agree with stopped + last action.
  assert.match(verifyBrowserTrace({ ...good, completed: false, ok: false }).reason, /completed=false/);
  // An incomplete trace fails when the contract requires completion.
  const incomplete = { ...good, ok: false, completed: false, stopped: 'max_steps', steps: [{ step: 1, action: 'click', label: 'x', confidence: 0.5 }] };
  assert.match(verifyBrowserTrace(incomplete).reason, /did not complete/);
  const lenient = verifyBrowserTrace(incomplete, { requireDone: false });
  assert.equal(lenient.ok, true);
  assert.equal(lenient.completed, false);
  assert.equal(verifyBrowserTrace(null).ok, false);
});

test('a failing goal still writes an error trace the contract can inspect', async () => {
  const dir = tmp('trace-err-');
  const traceFile = path.join(dir, 'err-trace.json');
  const deps = baseDeps({
    decide: async () => ({ action: 'click', element: 1, label: 'Alpha', confidence: 0.9 }),
    act: async () => { throw new Error('element not interactable'); },
  });
  await assert.rejects(
    () => runBrowserGoal({ goal: 'boom', url: twoElementPage.url, deps, traceFile }),
    (error) => {
      assert.match(error.message, /element not interactable/);
      assert.equal(error.traceFile, traceFile, 'the error carries the trace path');
      assert.equal(error.trace.stopped, 'error');
      assert.equal(error.trace.completed, false);
      assert.match(error.trace.error, /element not interactable/);
      return true;
    },
  );
  const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8'));
  assert.equal(trace.schema, BROWSER_TRACE_SCHEMA);
  assert.equal(trace.stopped, 'error');
  // Without requireDone the trace itself is still valid and inspectable.
  const verdict = verifyBrowserTrace(trace, { requireDone: false });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.completed, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a goal that runs out of steps reports max_steps, not done', async () => {
  const dir = tmp('trace-max-');
  const traceFile = path.join(dir, 'max.json');
  const deps = baseDeps({
    decide: async () => ({ action: 'click', element: 1, label: 'Alpha', confidence: 0.9 }),
    act: async () => ({ done: false, action: 'click', label: 'Alpha' }),
  });
  const result = await runBrowserGoal({ goal: 'never ends', url: twoElementPage.url, maxSteps: 2, deps, traceFile });
  assert.equal(result.ok, false);
  assert.equal(result.stopped, 'max_steps');
  assert.equal(result.steps.length, 2);
  const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8'));
  assert.equal(trace.completed, false);
  assert.equal(trace.stopped, 'max_steps');
  assert.equal(verifyBrowserTrace(trace, { requireDone: false }).ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the CLI verifies a trace file and exits non-zero on an incomplete one', () => {
  const dir = tmp('trace-cli-');
  const complete = path.join(dir, 'complete.json');
  const incomplete = path.join(dir, 'incomplete.json');
  const base = {
    schema: BROWSER_TRACE_SCHEMA,
    startedAt: new Date(Date.now() - 500).toISOString(),
    goal: 'g',
    url: '',
    sessionId: null,
    stepCount: 1,
  };
  fs.writeFileSync(complete, JSON.stringify({ ...base, ts: new Date().toISOString(), ok: true, completed: true, stopped: 'done', steps: [{ step: 1, action: 'done', label: 'Finish', confidence: 0.9, result: { done: true } }] }));
  fs.writeFileSync(incomplete, JSON.stringify({ ...base, ts: new Date().toISOString(), ok: false, completed: false, stopped: 'max_steps', steps: [{ step: 1, action: 'click', label: 'x', confidence: 0.5 }] }));
  const agent = path.join(repoRoot, 'harness', 'browser-agent.mjs');
  const run = (...args) => spawnSync(process.execPath, [agent, ...args], { cwd: repoRoot, encoding: 'utf8', timeout: 30000 });

  const ok = run('--verify-trace', complete);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true);

  const bad = run('--verify-trace', incomplete);
  assert.equal(bad.status, 1, 'an incomplete trace must fail without --allow-incomplete');
  assert.equal(JSON.parse(bad.stdout).ok, false);

  const lenient = run('--verify-trace', incomplete, '--allow-incomplete');
  assert.equal(lenient.status, 0, lenient.stderr);
  assert.equal(JSON.parse(lenient.stdout).completed, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- LA9: low-confidence decisions yield top-2 candidates ----------------------
const decideInput = {
  goal: 'click Go',
  elements: [{ label: 'Go', role: 'button' }, { label: 'Other', role: 'button' }, { label: 'Third', role: 'button' }],
  page: 'page text',
  history: [],
};
const fakeAsk = (reply) => async () => reply;
const rankedReply = (over = {}) => ({
  choice: 'a1',
  confidence: 0.55, // passes the >= 0.5 vega gate, below the 0.6 multi-candidate line
  route: 'auto',
  predictionSet: ['a1'],
  probabilities: { a1: 0.55, a2: 0.3, a3: 0.1, done: 0.05 },
  elapsedMs: 9,
  ...over,
});

test('decide keeps a single action when confidence is at or above the multi-candidate line', async () => {
  const result = await decide(decideInput, { ask: fakeAsk(rankedReply({ confidence: 0.9, probabilities: { a1: 0.9, a2: 0.1 } })) });
  assert.equal(result.action, 'click');
  assert.equal(result.candidates, undefined);
  assert.equal(result.multiCandidate, undefined);
});

test('decide yields probability-ranked top-2 candidates below the multi-candidate line', async () => {
  assert.equal(MULTI_CANDIDATE_CONFIDENCE, 0.6);
  const result = await decide(decideInput, { ask: fakeAsk(rankedReply()) });
  assert.equal(result.action, 'click');
  assert.equal(result.multiCandidate, true);
  assert.ok(Array.isArray(result.candidates));
  assert.equal(result.candidates.length, 2, 'top-2 only');
  assert.deepEqual(result.candidates.map((c) => c.key), ['a1', 'a2'], 'ordered by probability, chosen first');
  assert.deepEqual(result.candidates.map((c) => c.element), [1, 2]);
  assert.equal(result.candidates[0].probability, 0.55);
  assert.equal(result.candidates[1].probability, 0.3);
  assert.equal(result.candidates[0].confidence, 0.55);
});

test('decide normalizes string probabilities when ranking candidates', async () => {
  const result = await decide(decideInput, {
    ask: fakeAsk(rankedReply({ probabilities: { a1: '0.55', a2: '0.30', a3: '0.10', done: '0.05' } })),
  });
  assert.equal(result.multiCandidate, true);
  assert.deepEqual(result.candidates.map((c) => c.key), ['a1', 'a2']);
  assert.deepEqual(result.candidates.map((c) => c.probability), [0.55, 0.3]);
});

test('runBrowserGoal falls back to the second candidate when the first is not actionable', async () => {
  const tried = [];
  const deps = baseDeps({
    decide: async () => ({
      action: 'click', element: 1, label: 'Alpha', confidence: 0.55,
      candidates: [
        { action: 'click', element: 1, label: 'Alpha', key: 'a1', probability: 0.55, confidence: 0.55 },
        { action: 'click', element: 2, label: 'Beta', key: 'a2', probability: 0.3, confidence: 0.55 },
      ],
    }),
    act: async (_session, decision) => {
      tried.push(decision.element);
      if (decision.element === 1) throw new Error('element not interactable');
      return { done: true, action: 'click', label: decision.label };
    },
  });
  const result = await runBrowserGoal({ goal: 'click Go', url: twoElementPage.url, maxSteps: 4, deps });
  assert.deepEqual(tried, [1, 2], 'the first candidate fails, the second is tried');
  assert.equal(result.completed, true);
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].element, 2);
  assert.equal(result.steps[0].fallbacks, 1);
  assert.equal(result.steps[0].candidates, 2);
  assert.ok(result.history.some((h) => h.startsWith('fallback 1:')), 'the fallback is recorded in history');
});