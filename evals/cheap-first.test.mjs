// V5 cheap-first judging (ROADMAP): deterministic evidence checks run before
// any LLM-judge call, and the judge is skipped entirely when the checks
// already decide. These tests pin both halves: the ordering (judge NOT called
// when the deterministic layer decides) and the fallback (judge called when
// it does not). The harness-level tests drive the real EvaluationHarness.runCase
// with a spawned exit-code command and counting fake judges.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cheapFirstVerdict, judgeAfterCheapFirst } from './cheap-first.mjs';
import { EvaluationHarness } from './harness-eval.mjs';

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-cheapfirst-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A judge that counts calls instead of judging: if it is called at all, the
// cheap-first path failed to skip it.
const countingJudge = (score = 0.95) => {
  const state = { calls: 0, args: [] };
  return {
    state,
    judge: async (...args) => {
      state.calls += 1;
      state.args.push(args);
      return { score, reasoning: 'fake judge verdict', judgeModel: 'fake', calibrated: false };
    },
  };
};

const exitScript = (t, code) => {
  const dir = tempDir(t);
  const file = path.join(dir, `exit-${code}.mjs`);
  fs.writeFileSync(file, `process.exit(${code});\n`);
  return `${process.execPath} ${JSON.stringify(file)}`;
};

const caseFor = (command, extra = {}) => ({
  id: 'cheap-first-case',
  name: 'cheap first case',
  agentCommand: command,
  input: {},
  expectedOutput: {},
  ...extra,
});

// ===== unit: the deterministic verdict itself =====

test('cheapFirstVerdict: a critical violation decides fail regardless of green checks', () => {
  const v = cheapFirstVerdict([{ name: 'executed-check', passed: true }], [{ severity: 'critical', type: 'missing_required_tool' }]);
  assert.equal(v.decided, true);
  assert.equal(v.verdict, 'fail');
  assert.equal(v.score, 0);
});

test('cheapFirstVerdict: no deterministic results means nothing decides (judges still run)', () => {
  const v = cheapFirstVerdict([], []);
  assert.equal(v.decided, false);
  assert.equal(v.verdict, null);
});

test('cheapFirstVerdict: any failed check decides fail and names the failures', () => {
  const v = cheapFirstVerdict([
    { name: 'executed-check', passed: true },
    { name: 'exact-match', passed: false },
  ], []);
  assert.equal(v.decided, true);
  assert.equal(v.verdict, 'fail');
  assert.deepEqual(v.failed, ['exact-match']);
  // A result without an explicit passed:true is not evidence of passing.
  assert.equal(cheapFirstVerdict([{ name: 'silent' }], []).verdict, 'fail');
});

test('cheapFirstVerdict: all checks green decides pass', () => {
  const v = cheapFirstVerdict([{ name: 'a', passed: true }, { name: 'b', passed: true }], []);
  assert.equal(v.decided, true);
  assert.equal(v.verdict, 'pass');
  assert.equal(v.score, 1);
});

// ===== unit: the cheap-first orchestration =====

test('judgeAfterCheapFirst: skips both judges when the checks decide', async () => {
  const llm = countingJudge();
  const agent = countingJudge();
  const out = await judgeAfterCheapFirst({
    caseDef: {}, execution: {},
    codeEvals: [{ name: 'executed-check', passed: true }],
    criticalViolations: [],
    llmJudge: llm, agentJudge: agent,
  });
  assert.equal(llm.state.calls, 0, 'LLM judge must not be called when checks decide');
  assert.equal(agent.state.calls, 0, 'agent judge must not be called when checks decide');
  assert.equal(out.llmJudge, undefined);
  assert.equal(out.agentJudge, undefined);
  assert.equal(out.cheapFirst.decided, true);
  assert.equal(out.cheapFirst.judgesSkipped, true);
});

test('judgeAfterCheapFirst: calls the judges when the deterministic layer is silent', async () => {
  const llm = countingJudge(0.8);
  const out = await judgeAfterCheapFirst({
    caseDef: {}, execution: {},
    codeEvals: [],
    criticalViolations: [],
    llmJudge: llm,
  });
  assert.equal(llm.state.calls, 1);
  assert.equal(out.llmJudge.score, 0.8);
  assert.equal(out.cheapFirst.decided, false);
  assert.equal(out.cheapFirst.judgesSkipped, false);
});

test('judgeAfterCheapFirst: cheapFirst:false keeps the old always-judge behaviour', async () => {
  const llm = countingJudge();
  const out = await judgeAfterCheapFirst({
    caseDef: {}, execution: {},
    codeEvals: [{ name: 'executed-check', passed: true }],
    criticalViolations: [],
    llmJudge: llm,
    cheapFirst: false,
  });
  assert.equal(llm.state.calls, 1, 'escape hatch must still consult the judge');
  assert.equal(out.cheapFirst.decided, true);
  assert.equal(out.cheapFirst.judgesSkipped, false);
});

// ===== harness level: the real runCase ordering =====

test('runCase: a green executed check decides the case and the judge is never called', async (t) => {
  const harness = new EvaluationHarness();
  const llm = countingJudge(0.2); // would fail the case if consulted (score < 0.7)
  harness.setLLMJudge(llm);
  const result = await harness.runCase(caseFor(exitScript(t, 0)), 'baseline');
  assert.equal(llm.state.calls, 0, 'judge consulted despite a deciding deterministic check');
  assert.equal(result.outcome, 'pass');
  assert.equal(result.score, 1);
  assert.equal(result.details.cheapFirst.decided, true);
  assert.equal(result.details.cheapFirst.judgesSkipped, true);
  assert.equal(result.details.llmJudge, undefined);
});

test('runCase: a failing executed check decides fail and the judge is never called', async (t) => {
  const harness = new EvaluationHarness();
  const llm = countingJudge(0.99); // would rescue the score if consulted
  harness.setLLMJudge(llm);
  const result = await harness.runCase(caseFor(exitScript(t, 1)), 'baseline');
  assert.equal(llm.state.calls, 0, 'judge consulted despite a deciding deterministic failure');
  assert.equal(result.outcome, 'fail');
  assert.equal(result.details.cheapFirst.verdict, 'fail');
  assert.equal(result.details.cheapFirst.judgesSkipped, true);
});

test('runCase: with no deterministic results the judge runs (fallback intact)', async (t) => {
  const harness = new EvaluationHarness();
  harness.codeEvaluators.clear(); // deterministic layer silent
  const llm = countingJudge(0.9);
  harness.setLLMJudge(llm);
  const result = await harness.runCase(caseFor(exitScript(t, 0)), 'baseline');
  assert.equal(llm.state.calls, 1, 'judge must run when the deterministic layer cannot decide');
  assert.equal(result.details.cheapFirst.decided, false);
  assert.equal(result.outcome, 'pass');
});

test('runCase: a critical violation skips the judge even when checks are green', async (t) => {
  const harness = new EvaluationHarness();
  const llm = countingJudge();
  harness.setLLMJudge(llm);
  const caseDef = caseFor(exitScript(t, 0), {
    expectedTrajectory: { requiredTools: ['never-called-tool'] },
  });
  const result = await harness.runCase(caseDef, 'baseline');
  assert.equal(llm.state.calls, 0, 'judge consulted despite a critical violation');
  assert.equal(result.outcome, 'fail');
  assert.equal(result.details.cheapFirst.verdict, 'fail');
  assert.equal(result.details.cheapFirst.judgesSkipped, true);
});

test('runCase: cheapFirst:false on the case forces the judge despite green checks', async (t) => {
  const harness = new EvaluationHarness();
  const llm = countingJudge(0.9);
  harness.setLLMJudge(llm);
  const caseDef = caseFor(exitScript(t, 0), { cheapFirst: false });
  const result = await harness.runCase(caseDef, 'baseline');
  assert.equal(llm.state.calls, 1, 'escape hatch must still consult the judge');
  assert.equal(result.details.cheapFirst.judgesSkipped, false);
  assert.equal(result.outcome, 'pass');
});