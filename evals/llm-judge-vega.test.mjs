// llm-judge-vega.test.mjs — A13: llm-judge routes through the local Vega
// gateway (fake node:http server on 127.0.0.1), validates structured rubrics,
// fails closed on every unavailable/refused/withheld verdict, and score
// explain (V6) never inflates results. No external network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LLMJudge,
  judgeWithRubric,
  validateRubric,
  checkVegaHealth,
  runLLMJudgeCli,
} from './llm-judge.mjs';
import { explainScore, explainCodeEval, runCodeExplainCli } from './score-explain.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const RUBRIC = {
  id: 'judge-rubric',
  version: '1.0',
  criteria: [
    { id: 'correctness', description: 'Output is factually correct', weight: 1 },
    { id: 'completeness', description: 'Output covers all required parts', weight: 3 },
  ],
};

function jsonResponse(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function defaultAnswer(body) {
  const question = Object.keys(body?.questions || {})[0] || 'judge';
  const keys = Object.keys(body?.questions?.[question]?.criteria || {});
  return {
    model: 'vega',
    answers: {
      [question]: {
        choice: keys[0] ?? null,
        probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 0.8 : 0.2])),
        prediction_set: keys.length ? [keys[0]] : [],
        route: 'auto',
        answer_confidence: 0.8,
      },
    },
  };
}

function startFakeVega(t, { health = { status: 'ok', loaded: ['vega'] }, systemone } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
      requests.push({ method: req.method, url: req.url, body, raw });
      if (req.url === '/health') {
        const payload = typeof health === 'function' ? health() : health;
        jsonResponse(res, 200, payload);
        return;
      }
      if (req.url === '/v1/systemone') {
        if (typeof systemone === 'function') {
          systemone({ req, res, body, requests });
          return;
        }
        jsonResponse(res, 200, defaultAnswer(body));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      let closed = false;
      const close = () => new Promise((done) => {
        if (closed) return done();
        closed = true;
        server.close(() => done());
      });
      if (t) t.after(close);
      resolve({ server, port, requests, close });
    });
  });
}

function usePort(t, port) {
  const prev = process.env.LOCAL_JEV_PORT;
  process.env.LOCAL_JEV_PORT = String(port);
  t.after(() => {
    if (prev === undefined) delete process.env.LOCAL_JEV_PORT;
    else process.env.LOCAL_JEV_PORT = prev;
  });
}

function guardLocalFetch(t) {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) {
      throw new Error(`unexpected non-local network request: ${url}`);
    }
    return original(input, init);
  };
  t.after(() => { globalThis.fetch = original; });
}

function answerFor(question, overrides = {}) {
  return {
    model: 'vega',
    answers: {
      [question]: {
        choice: 'correctness',
        probabilities: { correctness: 0.9, completeness: 0.4 },
        prediction_set: ['correctness'],
        route: 'auto',
        answer_confidence: 0.9,
        ...overrides,
      },
    },
  };
}

test('judge routes through fake Vega gateway, sends model:vega + rubric criteria, computes weighted score from probabilities', async (t) => {
  const srv = await startFakeVega(t, {
    systemone: ({ res, body }) => jsonResponse(res, 200, answerFor('judge')),
  });
  usePort(t, srv.port);
  guardLocalFetch(t);

  const result = await judgeWithRubric({ rubric: RUBRIC, task: 'TASK-ALPHA', output: 'OUTPUT-BETA' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.model, 'vega');
  assert.equal(result.rubricId, 'judge-rubric');
  assert.equal(result.rubricVersion, '1.0');
  assert.ok(Math.abs(result.score - 0.525) < 1e-12, `expected weighted score 0.525, got ${result.score}`);
  assert.equal(result.scorePercent, 52.5);
  assert.equal(result.confidence, 0.9);
  assert.equal(result.choice, 'correctness');
  assert.equal(result.perCriterion.length, 2);
  assert.equal(result.perCriterion.find((c) => c.id === 'correctness').score, 0.9);
  assert.equal(result.perCriterion.find((c) => c.id === 'completeness').score, 0.4);
  assert.match(result.explanation, /correctness/);
  assert.match(result.explanation, /0\.5250/);

  const sysReq = srv.requests.find((r) => r.url === '/v1/systemone');
  assert.ok(sysReq, 'judge must POST to /v1/systemone');
  assert.equal(sysReq.method, 'POST');
  assert.equal(sysReq.body.model, 'vega');
  const q = sysReq.body.questions.judge;
  assert.ok(q, 'request must carry the judge question');
  assert.deepEqual(Object.keys(q.criteria).sort(), ['completeness', 'correctness']);
  assert.match(q.criteria.correctness, /factually correct/);
  assert.match(q.criteria.completeness, /covers all required parts/);
  assert.match(sysReq.body.state.new_message.text, /TASK-ALPHA/);
  assert.match(sysReq.body.state.new_message.text, /OUTPUT-BETA/);
  assert.ok(srv.requests.some((r) => r.url === '/health'), 'health preflight must hit the gateway');
});

test('injectable ask + LLMJudge class keep compatible shape and compute score without HTTP', async () => {
  const captured = [];
  const ask = async (args) => {
    captured.push(args);
    return {
      choice: 'completeness',
      probabilities: { correctness: 0.2, completeness: 0.8 },
      predictionSet: ['completeness'],
      route: 'auto',
      confidence: 0.8,
      abstain: false,
      unbound: false,
    };
  };
  const judge = new LLMJudge({ rubric: RUBRIC, ask });
  const result = await judge.judge({ description: 'do the task', name: 'case-1' }, { output: 'the output' });
  assert.equal(result.ok, true);
  assert.equal(result.judgeModel, 'vega');
  assert.equal(result.model, 'vega');
  assert.ok(Math.abs(result.score - 0.65) < 1e-12, `expected (1*0.2 + 3*0.8)/4 = 0.65, got ${result.score}`);
  assert.equal(result.reasoning, result.explanation);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].model, 'vega');
  assert.deepEqual(Object.keys(captured[0].criteria).sort(), ['completeness', 'correctness']);
  assert.match(captured[0].stateText, /do the task/);
  assert.match(captured[0].stateText, /the output/);
});

test('fail closed when Vega server is down: no score', async (t) => {
  const srv = await startFakeVega(t);
  const deadPort = srv.port;
  await srv.close();
  usePort(t, deadPort);
  guardLocalFetch(t);

  const result = await judgeWithRubric({ rubric: RUBRIC, task: 't', output: 'o' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'unverifiable');
  assert.match(result.reason, /vega-unavailable/);
  assert.equal('score' in result, false, 'fail-closed result must never carry a score');
  assert.equal(result.score, undefined);
});

test('fail closed when /health loads only classic (no vega): no systemone call, no score', async (t) => {
  const srv = await startFakeVega(t, { health: { status: 'ok', loaded: ['classic'] } });
  usePort(t, srv.port);
  guardLocalFetch(t);

  const health = await checkVegaHealth();
  assert.equal(health.ok, false);
  assert.match(health.reason, /vega-not-loaded/);

  const result = await judgeWithRubric({ rubric: RUBRIC, task: 't', output: 'o' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'unverifiable');
  assert.match(result.reason, /vega-not-loaded/);
  assert.equal('score' in result, false);
  assert.equal(srv.requests.filter((r) => r.url === '/v1/systemone').length, 0, 'must not judge without Vega loaded');
});

test('fail closed on abstain, unbound, review route and non-singleton prediction set', async (t) => {
  let mode = 'abstain';
  const srv = await startFakeVega(t, {
    systemone: ({ res }) => {
      const overrides = mode === 'abstain' ? { abstain: true }
        : mode === 'unbound' ? { unbound: true }
        : mode === 'review' ? { route: 'review' }
        : { prediction_set: ['correctness', 'completeness'] };
      jsonResponse(res, 200, answerFor('judge', overrides));
    },
  });
  usePort(t, srv.port);
  guardLocalFetch(t);

  const expectations = [
    ['abstain', /abstain/],
    ['unbound', /unbound/],
    ['review', /vega-gated \(route-review\)/],
    ['multi', /prediction-set-not-singleton/],
  ];
  for (const [m, pattern] of expectations) {
    mode = m;
    const result = await judgeWithRubric({ rubric: RUBRIC, task: 't', output: 'o' });
    assert.equal(result.ok, false, `${m} must fail closed`);
    assert.equal(result.error, 'unverifiable');
    assert.match(result.reason, pattern);
    assert.equal('score' in result, false, `${m} must not carry a score`);
  }
});

test('fail closed on HTTP 500, malformed JSON, and missing probabilities', async (t) => {
  let mode = '500';
  const srv = await startFakeVega(t, {
    systemone: ({ res, body }) => {
      if (mode === '500') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('boom');
        return;
      }
      if (mode === 'malformed') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{not json');
        return;
      }
      if (mode === 'missing-probs') {
        jsonResponse(res, 200, { model: 'vega', answers: { judge: { choice: 'correctness', prediction_set: ['correctness'], route: 'auto', answer_confidence: 0.9 } } });
        return;
      }
      jsonResponse(res, 200, defaultAnswer(body));
    },
  });
  usePort(t, srv.port);
  guardLocalFetch(t);

  for (const [m, pattern] of [
    ['500', /HTTP 500|transport error/],
    ['malformed', /transport error|vega/],
    ['missing-probs', /probabilities missing/],
  ]) {
    mode = m;
    const result = await judgeWithRubric({ rubric: RUBRIC, task: 't', output: 'o' });
    assert.equal(result.ok, false, `${m} must fail closed`);
    assert.equal(result.error, 'unverifiable');
    assert.match(result.reason, pattern);
    assert.equal('score' in result, false, `${m} must never return a score`);
  }
});

test('invalid rubrics fail closed without calling the gateway (no silent defaults)', async () => {
  const badRubrics = [
    null,
    {},
    { id: 'r' },
    { id: 'r', criteria: [] },
    { criteria: [{ id: 'a', description: 'd', weight: 1 }] },
    { id: 'r', criteria: [{ id: 'a', description: 'd', weight: 0 }] },
    { id: 'r', criteria: [{ id: 'a', description: 'd', weight: -1 }] },
    { id: 'r', criteria: [{ id: 'a', description: 'd', weight: Number.NaN }] },
    { id: 'r', criteria: [{ id: 'a', description: 'd' }] },
    { id: 'r', criteria: [{ id: 'a', description: 'd', weight: 1 }, { id: 'a', description: 'dup', weight: 2 }] },
    { id: 'r', criteria: [{ id: 'a', weight: 1 }] },
    { id: 'r', criteria: [{ id: '', description: 'd', weight: 1 }] },
  ];
  let askCalls = 0;
  const ask = async () => {
    askCalls += 1;
    return answerFor('judge').answers.judge;
  };
  for (const rubric of badRubrics) {
    assert.equal(validateRubric(rubric).ok, false, `rubric should be invalid: ${JSON.stringify(rubric)}`);
    const result = await judgeWithRubric({ rubric, task: 't', output: 'o', ask });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'invalid-rubric');
    assert.ok(result.reason);
    assert.equal('score' in result, false);
  }
  assert.equal(askCalls, 0, 'invalid rubric must be rejected before any Vega call');
  assert.equal(validateRubric(RUBRIC).ok, true);
});

test('explainScore: contributions sum to total, failed checks contribute 0, judge path works', () => {
  const fromChecks = explainScore({
    rubric: RUBRIC,
    checks: [
      { id: 'correctness', passed: true },
      { id: 'completeness', passed: false, score: 0.9 },
    ],
  });
  assert.equal(fromChecks.ok, true);
  assert.equal(fromChecks.total, 0.25);
  assert.equal(fromChecks.contributions.length, 2);
  const failed = fromChecks.contributions.find((c) => c.id === 'completeness');
  assert.equal(failed.score, 0, 'a failed check contributes 0 even if a score is attached');
  assert.equal(failed.delta, 0);
  const sumChecks = fromChecks.contributions.reduce((s, c) => s + c.delta, 0);
  assert.equal(sumChecks, fromChecks.total, 'contributions must sum exactly to total');
  assert.ok(fromChecks.lines.length >= 3);

  const fromJudge = explainScore({
    rubric: RUBRIC,
    judge: {
      ok: true,
      perCriterion: [
        { id: 'correctness', score: 0.5 },
        { id: 'completeness', score: 1 },
      ],
    },
  });
  assert.equal(fromJudge.ok, true);
  assert.equal(fromJudge.total, 0.875);
  const sumJudge = fromJudge.contributions.reduce((s, c) => s + c.delta, 0);
  assert.equal(sumJudge, fromJudge.total, 'judge contributions must sum exactly to total');

  const missingCriterion = explainScore({
    rubric: RUBRIC,
    judge: { ok: true, perCriterion: [{ id: 'correctness', score: 1 }] },
  });
  assert.equal(missingCriterion.total, 0.25);
  assert.equal(missingCriterion.contributions.find((c) => c.id === 'completeness').delta, 0);

  const unverifiableJudge = explainScore({
    rubric: RUBRIC,
    judge: { ok: false, error: 'unverifiable', reason: 'vega abstained' },
  });
  assert.equal(unverifiableJudge.ok, false);
  assert.equal(unverifiableJudge.error, 'unverifiable');
  assert.equal(unverifiableJudge.total, null);
  assert.deepEqual(unverifiableJudge.contributions, []);

  const invalid = explainScore({ rubric: { id: 'r', criteria: [] }, checks: [] });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, 'invalid-rubric');
});

test('explainCodeEval: deterministic pass/fail breakdown, failed contributes 0, total matches verification', () => {
  const contract = {
    checks: [
      { id: 'tests', run: 'npm test' },
      { id: 'lint', run: 'npm run lint' },
      { id: 'build', run: 'npm run build' },
    ],
  };
  const passReport = {
    verdict: 'DONE_PASS',
    results: contract.checks.map((c) => ({ id: c.id, status: 'pass', detail: 'ok' })),
  };
  const pass = explainCodeEval({ contract, verifyReport: passReport });
  assert.equal(pass.ok, true);
  assert.equal(pass.verdict, 'PASS');
  assert.equal(pass.total, 1);
  assert.equal(pass.passed, 3);
  assert.equal(pass.contributions.reduce((s, c) => s + c.delta, 0), pass.total);

  const failReport = {
    verdict: 'DONE_FAIL',
    results: [
      { id: 'tests', status: 'pass', detail: 'exited 0' },
      { id: 'lint', status: 'fail', detail: 'lint error' },
      { id: 'build', status: 'pass', detail: 'exited 0' },
    ],
  };
  const fail = explainCodeEval({ contract, verifyReport: failReport });
  assert.equal(fail.ok, true);
  assert.equal(fail.verdict, 'FAIL');
  assert.equal(fail.passed, 2);
  assert.equal(fail.totalChecks, 3);
  assert.equal(fail.total, 2 / 3, 'total must equal deterministic verification score exactly');
  const lint = fail.contributions.find((c) => c.id === 'lint');
  assert.equal(lint.score, 0);
  assert.equal(lint.delta, 0);
  assert.equal(lint.passed, false);
  assert.equal(fail.contributions.reduce((s, c) => s + c.delta, 0), fail.total);
  assert.ok(fail.lines.some((l) => /✗.*lint/.test(l)));

  const checksShape = explainCodeEval({
    contract,
    verifyReport: {
      checks: [
        { name: 'contract-json-parses', passed: true, detail: 'ok' },
        { name: 'contract-normalizes', passed: false, detail: 'bad check' },
      ],
    },
  });
  assert.equal(checksShape.verdict, 'FAIL');
  assert.equal(checksShape.total, 0.5);
  assert.equal(checksShape.contributions.find((c) => c.id === 'contract-normalizes').delta, 0);

  const unverifiable = explainCodeEval({
    contract,
    verifyReport: { results: [{ id: 'tests', status: 'unverifiable', detail: 'no browser' }] },
  });
  assert.equal(unverifiable.verdict, 'FAIL');
  assert.equal(unverifiable.total, 0);
  assert.equal(unverifiable.contributions[0].delta, 0);

  const empty = explainCodeEval({ contract, verifyReport: { results: [] } });
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'unverifiable');
  assert.equal(empty.total, null);

  assert.equal(runCodeExplainCli({ contract, verifyReport: passReport }).exitCode, 0);
  const cliFail = runCodeExplainCli({ contract, verifyReport: failReport, json: true });
  assert.equal(cliFail.exitCode, 1);
  assert.equal(JSON.parse(cliFail.stdout).total, 2 / 3);
  assert.equal(runCodeExplainCli({ contract, verifyReport: { results: [] } }).exitCode, 3);
});

test('runLLMJudgeCli: missing args exits 3 unverifiable; judged run exits 0 with --json/--explain; classic fails closed', async (t) => {
  const noArgs = await runLLMJudgeCli([]);
  assert.equal(noArgs.exitCode, 3);
  assert.match(noArgs.stderr, /unverifiable/i);
  assert.equal(noArgs.stdout, '');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-judge-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rubricPath = path.join(dir, 'rubric.json');
  fs.writeFileSync(rubricPath, JSON.stringify(RUBRIC));

  const healthState = { value: { status: 'ok', loaded: ['vega'] } };
  const srv = await startFakeVega(t, {
    health: () => healthState.value,
    systemone: ({ res }) => jsonResponse(res, 200, answerFor('judge')),
  });
  usePort(t, srv.port);
  guardLocalFetch(t);

  const plain = await runLLMJudgeCli(['--rubric', rubricPath, '--task', 'T', '--output', 'O']);
  assert.equal(plain.exitCode, 0, plain.stderr);
  assert.match(plain.stdout, /score 0\.5250/);
  assert.match(plain.stdout, /vega/);

  const asJson = await runLLMJudgeCli(['--rubric', rubricPath, '--task', 'T', '--output', 'O', '--json']);
  assert.equal(asJson.exitCode, 0, asJson.stderr);
  const parsed = JSON.parse(asJson.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.model, 'vega');
  assert.ok(Math.abs(parsed.score - 0.525) < 1e-12);

  const explained = await runLLMJudgeCli(['--rubric', rubricPath, '--task', 'T', '--output', 'O', '--explain']);
  assert.equal(explained.exitCode, 0, explained.stderr);
  assert.match(explained.stdout, /total 0\.5250\/1\.0000/);

  healthState.value = { status: 'ok', loaded: ['classic'] };
  const classic = await runLLMJudgeCli(['--rubric', rubricPath, '--task', 'T', '--output', 'O']);
  assert.equal(classic.exitCode, 3);
  assert.match(classic.stderr, /unverifiable/i);
  assert.match(classic.stderr, /vega-not-loaded/);
});

test('judge sources reference only localhost and no external provider key path', () => {
  for (const file of ['llm-judge.mjs', 'score-explain.mjs']) {
    const src = fs.readFileSync(path.join(HERE, file), 'utf8');
    for (const m of src.matchAll(/https?:\/\/[^\s'"`)]+/g)) {
      assert.match(m[0], /^http:\/\/127\.0\.0\.1/, `${file} references non-local URL ${m[0]}`);
    }
    assert.ok(!/https:\/\//.test(src), `${file} must not reference external HTTPS endpoints`);
    assert.ok(!/process\.env\.(OPENAI|ANTHROPIC|GEMINI|AZURE|COHERE|MISTRAL)/.test(src), `${file} must not read provider API keys`);
    assert.ok(!/sk-[a-zA-Z0-9]{16,}/.test(src), `${file} must not embed provider keys`);
  }
});
