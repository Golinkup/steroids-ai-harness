// dual-engine.test.mjs — LLM-proposes + Vega-decides contract (v0.1.4).
//
// Deterministic, hermetic: fake HTTP servers on ephemeral ports, fake brain
// CLI stubs, no live model, no network beyond 127.0.0.1, no repo writes
// outside os.tmpdir(). Pins:
//   [1] normalizeVegaAnswer / vegaWithheld keep every Vega signal and withhold
//       on abstain/unbound/non-auto route/multi conformal set/low confidence.
//   [2] askChoice/askLaya send literal model:'vega' and preserve rich verdicts.
//   [3] decideNextAction records proposal + full vega verdict + uncertain,
//       retries withheld verdicts (bounded), never invents a done verdict.
//   [4] laya-ab preserves rich Vega fields and forwards explicit model.
//   [5] brain.mjs opt-in BRAIN_VEGA gate: A deliver / B retry / C reject /
//       withheld non-strict honest metadata / strict fail-closed / default
//       path byte-identical.
//   [6] laya-reasoner combineDecision matrix + byte-identical plugin mirrors.
//   [7] ensemble decide hook runs only on all-fail and degrades honestly.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Redirect HOME before importing laya-core (it captures HOME for check-ins).
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dual-engine-home-'));
process.env.HOME = TMP_HOME;
process.on('exit', () => { try { fs.rmSync(TMP_HOME, { recursive: true, force: true }); } catch {} });

const {
  normalizeVegaAnswer, vegaWithheld, askChoice, askLaya,
} = await import('../harness/core/laya-core.mjs');
const {
  buildEvidencePacket, decideNextAction, orchestratorLine, resetOrchestratorBreaker,
} = await import('../harness/core/orchestrator-core.mjs');
const { askBackend, runAb } = await import('../harness/core/laya-ab.mjs');
const { runBestOfK, deterministicEnsembleDecision } = await import('../scripts/ensemble.mjs');
const reasoner = await import('../harness/plugins/laya-reasoner.js');

// ── helpers ────────────────────────────────────────────────────────────────
function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw || '{}'); } catch {}
      requests.push({ url: req.url, method: req.method, body });
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        return;
      }
      Promise.resolve(handler(req, res, body, requests.length))
        .catch((e) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e?.message || e) })); });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

const vegaAnswer = (over = {}) => ({
  type: 'choice',
  choice: 'B',
  probabilities: { A: 0.08, B: 0.82, C: 0.06, D: 0.04 },
  answer_confidence: 0.82,
  confidence: 0.21,
  route: 'auto',
  route_reason: 'conformal singleton, not abstaining',
  abstain: false,
  unbound: false,
  prediction_set: ['B'],
  settle_steps: 12,
  readout: 'engine',
  energy: -1.9,
  ...over,
});

function sendVega(res, question, answer, extra = {}) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    routing: { model: 'vega', reason: "explicit model='vega'" },
    answers: { [question]: answer },
    ...extra,
  }));
}

const withPort = async (t, srv) => {
  const prev = process.env.LOCAL_JEV_PORT;
  process.env.LOCAL_JEV_PORT = String(srv.port);
  t.after(async () => {
    if (prev === undefined) delete process.env.LOCAL_JEV_PORT;
    else process.env.LOCAL_JEV_PORT = prev;
    await srv.close();
  });
};

const freshDir = (t, prefix = 'dual-engine-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
};
const rmTree = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };

// ===========================================================================
// [1] rich verdict normalization + withholding rules
// ===========================================================================
test('normalizeVegaAnswer preserves all Vega fields; vegaWithheld gates every unsettled flag', () => {
  const raw = vegaAnswer({
    choice: 'B',
    answer_confidence: 0.77,
    confidence: 0.33,
    prediction_set: ['B'],
    route_reason: 'conformal singleton, not abstaining',
    settle_steps: 12,
    scores: { A: -3.1, B: 1.4 },
    scores_source: 'logits',
  });
  const v = normalizeVegaAnswer(raw, { model: 'vega-x', routing: { model: 'vega' } });
  assert.equal(v.choice, 'B');
  assert.equal(v.confidence, 0.77, 'answer_confidence wins over entropy confidence');
  assert.deepEqual(v.probabilities, raw.probabilities);
  assert.deepEqual(v.scores, { A: -3.1, B: 1.4 });
  assert.equal(v.scoresSource, 'logits');
  assert.equal(v.route, 'auto');
  assert.equal(v.routeReason, 'conformal singleton, not abstaining');
  assert.equal(v.abstain, false);
  assert.equal(v.unbound, false);
  assert.deepEqual(v.predictionSet, ['B']);
  assert.equal(v.settleSteps, 12);
  assert.equal(v.readout, 'engine');
  assert.equal(v.model, 'vega-x');
  assert.deepEqual(v.routing, { model: 'vega' });

  // Confidence falls back to top probability when neither confidence key exists.
  const fromProbs = normalizeVegaAnswer({ choice: 'A', probabilities: { A: 0.6, B: 0.4 }, route: 'auto' });
  assert.equal(fromProbs.confidence, 0.6);
  assert.equal(fromProbs.scores, null, 'scores are never fabricated from probabilities');
  assert.equal(fromProbs.scoresSource, null);

  // Settled accepted verdict.
  assert.equal(vegaWithheld(v, { minConfidence: 0.6 }), false);
  // Every unsettled signal withholds, even with high confidence.
  const base = { ...v, confidence: 0.99 };
  assert.equal(vegaWithheld({ ...base, abstain: true }), true);
  assert.equal(vegaWithheld({ ...base, unbound: true }), true);
  assert.equal(vegaWithheld({ ...base, route: 'review' }), true);
  assert.equal(vegaWithheld({ ...base, predictionSet: ['B', 'A'] }), true);
  assert.equal(vegaWithheld({ ...base, predictionSet: ['A'] }), true);
  assert.equal(vegaWithheld({ ...base, route: null }), true, 'classic route-less shape is withheld');
  assert.equal(vegaWithheld({ ...base, confidence: 0.4 }), true);
  assert.equal(vegaWithheld({ ...base, error: 'down' }), true);
  assert.equal(vegaWithheld({ ...base, predictionSet: null }), false, 'head-served auto answer without set stays settled');
});

// ===========================================================================
// [2] askChoice / askLaya: model:'vega' wire pin + rich returns
// ===========================================================================
test('askChoice sends model:\'vega\' and returns rich verdict fields', async (t) => {
  let mode = 'rich';
  const srv = await startServer((req, res, body) => {
    if (mode === 'rich') {
      return sendVega(res, 'next', vegaAnswer({
        choice: 'B', answer_confidence: 0.77, prediction_set: ['B'], settle_steps: 12,
        scores: { B: 2.2, A: 0.4 }, scores_source: 'head',
      }));
    }
    if (mode === 'classic') return sendVega(res, 'next', { choice: 'A', probabilities: { A: 0.9, B: 0.1 }, answer_confidence: 0.9 });
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'boom' }));
  });
  await withPort(t, srv);

  const r = await askChoice({
    stateText: 'failing check output', instructions: 'pick next', criteria: { A: 'a', B: 'b' }, question: 'next',
  });
  const post = srv.requests.find((x) => x.url === '/v1/systemone');
  assert.equal(post.body.model, 'vega', 'wire body pins model:vega');
  assert.equal(post.body.questions.next.type, 'choice');
  assert.equal(r.choice, 'B');
  assert.equal(r.confidence, 0.77);
  assert.equal(r.route, 'auto');
  assert.equal(r.routeReason, 'conformal singleton, not abstaining');
  assert.equal(r.abstain, false);
  assert.equal(r.unbound, false);
  assert.deepEqual(r.predictionSet, ['B']);
  assert.equal(r.settleSteps, 12);
  assert.deepEqual(r.scores, { B: 2.2, A: 0.4 });
  assert.equal(r.scoresSource, 'head');
  assert.equal(r.readout, 'engine');
  assert.equal(r.routing.model, 'vega');
  assert.equal(typeof r.elapsedMs, 'number');
  assert.equal(vegaWithheld(r, { minConfidence: 0.6 }), false);

  // Classic/no-route reply stays honest: null Vega fields, withheld by the gate.
  mode = 'classic';
  const c = await askChoice({ stateText: 'x', criteria: { A: 'a' }, question: 'next' });
  assert.equal(c.choice, 'A');
  assert.equal(c.route, null);
  assert.equal(c.predictionSet, null);
  assert.equal(vegaWithheld(c, { minConfidence: 0.6 }), true);

  // Transport/HTTP error shape keeps null rich fields and the error string.
  mode = 'error';
  const e = await askChoice({ stateText: 'x', criteria: { A: 'a' }, question: 'next' });
  assert.equal(e.choice, null);
  assert.equal(e.error, 'HTTP 500');
  assert.equal(e.route, null);
  assert.equal(e.abstain, null);
  assert.equal(e.predictionSet, null);
  assert.equal(vegaWithheld(e), true);
});

test('askLaya sends model:\'vega\', preserves rich fields, escalates on withheld verdicts', async (t) => {
  let answer = vegaAnswer({ choice: 'B', answer_confidence: 0.85, prediction_set: ['B'] });
  const srv = await startServer((req, res) => sendVega(res, 'next', answer));
  await withPort(t, srv);

  let r = await askLaya('before', { tool: 'bash', input: { command: 'ls' } }, { taskDesc: 'run ls', contextText: 'listing files' });
  const post = srv.requests.find((x) => x.url === '/v1/systemone');
  assert.equal(post.body.model, 'vega');
  assert.equal(r.choice, 'B');
  assert.equal(r.escalated, false);
  assert.equal(r.route, 'auto');
  assert.equal(r.settleSteps, 12);
  assert.deepEqual(r.predictionSet, ['B']);
  assert.ok(Array.isArray(r.memory));
  assert.equal(typeof r.picked, 'string');

  // High top-prob but abstaining/review -> withheld => escalated.
  answer = vegaAnswer({
    choice: 'A', answer_confidence: 0.9, route: 'review', abstain: true,
    route_reason: 'the engine abstains at risk 0.1', prediction_set: ['A', 'B'],
  });
  r = await askLaya('after', { tool: 'bash', input: { command: 'ls' } }, { taskDesc: 'run ls', contextText: 'done' });
  assert.equal(r.escalated, true, 'abstain/review escalates even with high top probability');
  assert.equal(r.route, 'review');
  assert.equal(r.abstain, true);
  assert.deepEqual(r.predictionSet, ['A', 'B']);
  assert.equal(r.routeReason, 'the engine abstains at risk 0.1');
});

// ===========================================================================
// [3] orchestrator dual-engine decision record + bounded retries
// ===========================================================================
const packet = (over = {}) => buildEvidencePacket({
  taskId: 'queue-dual', score: 50, threshold: 90, passed: 1, total: 2,
  failures: [{ name: 'cmd: node --test evals/x.test.mjs', exitCode: 1 }],
  waitingOnHuman: [], rejected: [], round: 2, maxRounds: 8, same: 1,
  failedTrend: [1], budgetExceeded: false, ...over,
});

test('decideNextAction records LLM proposal + rich vega verdict + uncertain on fallback', async () => {
  resetOrchestratorBreaker();
  const seen = [];
  const askAccepted = async (args) => {
    seen.push(args);
    return {
      // askChoice-shaped verdict (normalized camelCase confidence/predictionSet).
      choice: 'B', confidence: 0.62, route: 'auto',
      routeReason: 'conformal singleton, not abstaining',
      abstain: false, unbound: false, predictionSet: ['B'], settleSteps: 12,
      probabilities: { B: 0.62, A: 0.38 }, scores: { B: 1.1 },
      model: null, routing: { model: 'vega' },
    };
  };
  const proposal = { choice: 'A', source: 'model', confidence: 0.9 };
  const d = await decideNextAction(packet(), { ask: askAccepted, proposal });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].model, 'vega', 'ask call names the engine');
  assert.equal(d.action, 'change-strategy');
  assert.equal(d.source, 'vega');
  assert.deepEqual(d.proposal, proposal, 'LLM side preserved');
  assert.equal(d.uncertain, false);
  assert.equal(d.vega.accepted, true);
  assert.equal(d.vega.why, 'route-auto-singleton');
  assert.equal(d.vega.choice, 'B');
  assert.equal(d.vega.route, 'auto');
  assert.equal(d.vega.predictionSet[0], 'B');
  assert.equal(d.vega.settleSteps, 12);
  assert.deepEqual(d.vega.scores, { B: 1.1 });
  assert.equal(d.vega.routing.model, 'vega');
  const line = orchestratorLine(d, 90);
  assert.match(line, /Orchestrator: change-strategy \(vega, Vega B conf=62%/);
  assert.doesNotMatch(line, /uncertain/);

  // Withheld verdict -> deterministic fallback but full honest record + marker.
  const askAbstain = async () => ({
    choice: 'B', confidence: 0.9, route: 'review', abstain: true, unbound: false,
    predictionSet: ['B', 'A'], settleSteps: 12, probabilities: { B: 0.9 },
    routeReason: 'the engine abstains at risk 0.1', scores: { B: 0.2 },
  });
  const w = await decideNextAction(packet(), { ask: askAbstain, proposal });
  assert.equal(w.action, 'continue-fix');
  assert.equal(w.source, 'deterministic-fallback');
  assert.equal(w.why, 'abstain');
  assert.equal(w.uncertain, true);
  assert.deepEqual(w.proposal, proposal);
  assert.equal(w.vega.accepted, false);
  assert.equal(w.vega.abstain, true);
  assert.equal(w.vega.route, 'review');
  assert.deepEqual(w.vega.predictionSet, ['B', 'A']);
  assert.equal(w.vega.settleSteps, 12);
  assert.match(orchestratorLine(w, 90), /Orchestrator: continue-fix \(deterministic-fallback, Vega B conf=90%, abstain, uncertain\)/);

  // Short-circuits still carry proposal/vega(null)/uncertain:false honestly.
  const off = await decideNextAction(packet(), { enabled: false, proposal, ask: async () => { throw new Error('must not call'); } });
  assert.equal(off.source, 'deterministic');
  assert.equal(off.uncertain, false);
  assert.equal(off.vega, null);
  assert.deepEqual(off.proposal, proposal);
});

test('decideNextAction retries withheld verdicts only when opts.retries is set (bounded)', async () => {
  resetOrchestratorBreaker();
  let calls = 0;
  const firstWithheldThenAccepted = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        choice: 'A', confidence: 0.9, route: 'review', abstain: true, unbound: false,
        predictionSet: ['A', 'B'], routeReason: 'the engine abstains at risk 0.1',
      };
    }
    return {
      choice: 'B', confidence: 0.8, route: 'auto', abstain: false, unbound: false,
      predictionSet: ['B'], routeReason: 'conformal singleton, not abstaining',
    };
  };
  let d = await decideNextAction(packet(), { ask: firstWithheldThenAccepted });
  assert.equal(calls, 1, 'default retries=0 -> one ask');
  assert.equal(d.source, 'deterministic-fallback');
  assert.equal(d.uncertain, true);

  calls = 0;
  d = await decideNextAction(packet(), { ask: firstWithheldThenAccepted, retries: 1, proposal: { choice: 'A' } });
  assert.equal(calls, 2, 'one retry allowed');
  assert.equal(d.source, 'vega');
  assert.equal(d.action, 'change-strategy');
  assert.equal(d.uncertain, false);
  assert.equal(d.vega.accepted, true);

  // Retry budget is clamped: huge values never exceed 3 retries (4 asks).
  calls = 0;
  const alwaysWithheld = async () => {
    calls += 1;
    return {
      choice: 'A', confidence: 0.9, route: 'review', abstain: true, unbound: false,
      predictionSet: ['A', 'B'], routeReason: 'the engine abstains at risk 0.1',
    };
  };
  d = await decideNextAction(packet(), { ask: alwaysWithheld, retries: 99 });
  assert.equal(calls, 4, '1 attempt + max 3 retries');
  assert.equal(d.uncertain, true);
  assert.equal(d.source, 'deterministic-fallback');
});

// ===========================================================================
// [4] laya-ab rich fields + explicit model
// ===========================================================================
test('laya-ab askBackend/runAb forward model:vega and keep rich Vega fields in mismatches', async (t) => {
  const real = await startServer((req, res, body) => sendVega(res, 'next', vegaAnswer({
    choice: 'A', answer_confidence: 0.88, prediction_set: ['A'], settle_steps: 12,
    scores: { A: 3.3 }, scores_source: 'head',
  })));
  const standin = await startServer((req, res, body) => sendVega(res, 'next', vegaAnswer({
    choice: 'B', answer_confidence: 0.66, route: 'review', abstain: true,
    route_reason: 'the engine abstains at risk 0.1', prediction_set: ['B', 'C'], settle_steps: 9,
    scores: { B: 1.2 }, scores_source: 'logits',
  })));
  t.after(async () => { await real.close(); await standin.close(); });

  const one = await askBackend(real.url, { question: 'next', stateText: 'x', instructions: 'pick', criteria: { A: 'a', B: 'b' } });
  assert.equal(real.requests[0].body.model, 'vega');
  assert.equal(one.route, 'auto');
  assert.equal(one.routeReason, 'conformal singleton, not abstaining');
  assert.equal(one.abstain, false);
  assert.equal(one.unbound, false);
  assert.deepEqual(one.predictionSet, ['A']);
  assert.equal(one.settleSteps, 12);
  assert.deepEqual(one.scores, { A: 3.3 });
  assert.equal(one.scoresSource, 'head');
  assert.equal(one.routing.model, 'vega');

  const ab = await runAb({
    realUrl: real.url, standinUrl: standin.url, model: 'vega',
    questions: [{ question: 'next', stateText: 'x', instructions: 'pick', criteria: { A: 'a', B: 'b' } }],
  });
  assert.equal(ab.compared, 1);
  assert.equal(ab.agreed, 0);
  assert.equal(ab.agreement, 0);
  assert.equal(ab.mismatches.length, 1);
  const m = ab.mismatches[0];
  assert.equal(m.real.choice, 'A');
  assert.equal(m.real.route, 'auto');
  assert.deepEqual(m.real.predictionSet, ['A']);
  assert.equal(m.real.settleSteps, 12);
  assert.deepEqual(m.real.scores, { A: 3.3 });
  assert.equal(m.standin.choice, 'B');
  assert.equal(m.standin.route, 'review');
  assert.equal(m.standin.abstain, true);
  assert.equal(m.standin.routeReason, 'the engine abstains at risk 0.1');
  assert.deepEqual(m.standin.predictionSet, ['B', 'C']);
  assert.equal(m.standin.settleSteps, 9);
  assert.deepEqual(m.standin.scores, { B: 1.2 });
  assert.equal(m.standin.scoresSource, 'logits');
  assert.equal(standin.requests[0].body.model, 'vega');
});

// ===========================================================================
// [5] brain.mjs opt-in Vega proposal gate
// ===========================================================================
const BRAIN = path.join(ROOT, 'scripts', 'brain.mjs');

function makeStub(dir, text = 'PROPOSAL BODY') {
  const p = path.join(dir, 'stub-opencode.sh');
  fs.writeFileSync(p, `#!/bin/sh
printf 'x\\n' >> "$STUB_CALLS_FILE"
printf '%s\\n' '${JSON.stringify({ part: { type: 'text', text } })}'
exit 0
`, { mode: 0o755 });
  return p;
}

function runBrain(dir, env = {}) {
  const out = path.join(dir, 'out.json');
  const callsFile = path.join(dir, 'calls.txt');
  // Async spawn so the in-process fake Vega HTTP server can serve requests
  // while the child brain runs (spawnSync would block the event loop).
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRAIN, 'chat', '-p', 'build the thing', '-t', '-o', out], {
      env: {
        ...process.env, HOME: dir, BRAIN_PROVIDER: 'opencode',
        BRAIN_OPENCODE_BIN: makeStub(dir), STUB_CALLS_FILE: callsFile, ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 30000);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      let calls = 0;
      try { calls = fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).length; } catch {}
      let envelope = null;
      const outExists = fs.existsSync(out);
      if (outExists) { try { envelope = JSON.parse(fs.readFileSync(out, 'utf8')); } catch {} }
      resolve({ status, signal, stdout, stderr, calls, envelope, outExists });
    });
  });
}

test('brain.mjs default path (no BRAIN_VEGA) is byte-identical and network-free', async (t) => {
  const dir = freshDir(t);
  const r = await runBrain(dir, { BRAIN_VEGA: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls, 1);
  assert.deepEqual(Object.keys(r.envelope), ['choices']);
  assert.equal(r.envelope.choices[0].message.content, 'PROPOSAL BODY');
  assert.equal(JSON.stringify(r.envelope), JSON.stringify({ choices: [{ message: { content: 'PROPOSAL BODY' } }] }));
});

test('brain.mjs BRAIN_VEGA=1: A delivers, B retries LLM, C fails closed', async (t) => {
  const acceptedA = vegaAnswer({ choice: 'A', answer_confidence: 0.9, prediction_set: ['A'] });
  const acceptedB = vegaAnswer({ choice: 'B', answer_confidence: 0.8, prediction_set: ['B'] });
  const acceptedC = vegaAnswer({ choice: 'C', answer_confidence: 0.85, prediction_set: ['C'] });
  const servers = [];
  const track = (s) => { servers.push(s); t.after(() => s.close()); return s; };

  // A -> delivered with additive metadata.
  const aSrv = track(await startServer((req, res, body) => sendVega(res, 'brain_proposal', acceptedA)));
  let dir = freshDir(t);
  let r = await runBrain(dir, { BRAIN_VEGA: '1', BRAIN_VEGA_URL: `${aSrv.url}/v1/systemone` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls, 1);
  assert.equal(r.envelope.choices[0].message.content, 'PROPOSAL BODY');
  assert.equal(r.envelope.vega.accepted, true);
  assert.equal(r.envelope.vega.choice, 'A');
  assert.equal(r.envelope.vega.uncertain, false);
  assert.equal(r.envelope.uncertain, false);
  assert.equal(r.envelope.proposal.attempts, 1);
  const post = aSrv.requests.find((x) => x.url === '/v1/systemone');
  assert.equal(post.body.model, 'vega');
  assert.equal(post.body.questions.brain_proposal.type, 'choice');
  assert.ok(post.body.questions.brain_proposal.criteria.A && post.body.questions.brain_proposal.criteria.B && post.body.questions.brain_proposal.criteria.C);
  assert.match(post.body.state.new_message.text, /PROPOSAL BODY/);

  // B then A -> retries LLM (2 stub calls, no backoff delay).
  let n = 0;
  const bSrv = track(await startServer((req, res) => {
    n += 1;
    return sendVega(res, 'brain_proposal', n === 1 ? acceptedB : acceptedA);
  }));
  dir = freshDir(t);
  const started = Date.now();
  r = await runBrain(dir, { BRAIN_VEGA: '1', BRAIN_VEGA_URL: `${bSrv.url}/v1/systemone` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls, 2, 'B verdict triggers a fresh LLM attempt');
  assert.equal(r.envelope.proposal.attempts, 2);
  assert.equal(r.envelope.vega.choice, 'A');
  assert.ok(Date.now() - started < 2500, 'B retry skips exponential backoff');

  // C -> reject and fail closed, single LLM call, no out file.
  const cSrv = track(await startServer((req, res) => sendVega(res, 'brain_proposal', acceptedC)));
  dir = freshDir(t);
  r = await runBrain(dir, { BRAIN_VEGA: '1', BRAIN_VEGA_URL: `${cSrv.url}/v1/systemone` });
  assert.equal(r.status, 1);
  assert.equal(r.calls, 1);
  assert.equal(r.outExists, false, 'reject leaves no stale/delivered out file');
  assert.match(r.stderr, /vega rejected proposal/);
});

test('brain.mjs BRAIN_VEGA=1: withheld verdict is honest non-strict, fail-closed strict', async (t) => {
  const withheld = vegaAnswer({
    choice: 'A', answer_confidence: 0.95, route: 'review', abstain: true,
    route_reason: 'the engine abstains at risk 0.1', prediction_set: ['A', 'B'],
  });
  const servers = [];
  const track = (s) => { servers.push(s); t.after(() => s.close()); return s; };
  const wSrv = track(await startServer((req, res) => sendVega(res, 'brain_proposal', withheld)));

  // Non-strict: deliver with honest uncertain metadata + full Vega verdict.
  let dir = freshDir(t);
  let r = await runBrain(dir, { BRAIN_VEGA: '1', BRAIN_VEGA_URL: `${wSrv.url}/v1/systemone` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.envelope.choices[0].message.content, 'PROPOSAL BODY');
  assert.equal(r.envelope.uncertain, true);
  assert.equal(r.envelope.vega.accepted, false);
  assert.equal(r.envelope.vega.abstain, true);
  assert.equal(r.envelope.vega.route, 'review');
  assert.deepEqual(r.envelope.vega.predictionSet, ['A', 'B']);
  assert.equal(r.envelope.vega.uncertain, true);
  assert.equal(r.envelope.vega.why, 'abstain');

  // Strict: fail closed exit 1, no out file.
  dir = freshDir(t);
  r = await runBrain(dir, { BRAIN_VEGA: '1', BRAIN_VEGA_STRICT: '1', BRAIN_VEGA_URL: `${wSrv.url}/v1/systemone` });
  assert.equal(r.status, 1);
  assert.equal(r.outExists, false);
  assert.match(r.stderr, /withheld/);

  // Transport error = withheld: strict fails closed, non-strict subtracts honestly.
  const eSrv = track(await startServer((req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"down"}'); }));
  dir = freshDir(t);
  r = await runBrain(dir, { BRAIN_VEGA: '1', BRAIN_VEGA_URL: `${eSrv.url}/v1/systemone` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.envelope.uncertain, true);
  assert.equal(r.envelope.vega.accepted, false);
  assert.match(String(r.envelope.vega.error), /HTTP 500/);
  dir = freshDir(t);
  r = await runBrain(dir, { BRAIN_VEGA: '1', BRAIN_VEGA_STRICT: '1', BRAIN_VEGA_URL: `${eSrv.url}/v1/systemone` });
  assert.equal(r.status, 1);
  assert.equal(r.outExists, false);
});

// ===========================================================================
// [6] laya-reasoner combineDecision + mirror parity
// ===========================================================================
test('laya-reasoner: combineDecision matrix (Vega wins accepted, honest uncertain fallback, 502 path)', () => {
  assert.equal(typeof reasoner.combineDecision, 'function');
  assert.equal(typeof reasoner.parseAnswer, 'function');
  const options = ['keep fixing', 'change approach', 'escalate'];

  const parsed = reasoner.parseAnswer('{"choice":"B","confidence":0.8,"reason":"stuck"}', options.length);
  assert.equal(parsed.choice, 'B');
  assert.equal(parsed.index, 1);
  assert.equal(parsed.confidence, 0.8);
  assert.equal(parsed.reason, 'stuck');
  assert.equal(reasoner.parseAnswer('{"choice":"D","confidence":0.9}', 3), null, 'out-of-range option rejected');
  assert.equal(reasoner.parseAnswer('C because reasons', 3).choice, 'C');

  const proposal = { choice: 'A', index: 0, confidence: 0.91, reason: 'model says fix' };
  const vegaOk = vegaAnswer({ choice: 'B', answer_confidence: 0.83, prediction_set: ['B'] });
  let c = reasoner.combineDecision(proposal, vegaOk, { options });
  assert.equal(c.source, 'vega');
  assert.equal(c.choice, 'B');
  assert.equal(c.picked, 'change approach');
  assert.equal(c.confidence, 0.83);
  assert.equal(c.uncertain, false);
  assert.equal(c.vega.accepted, true);
  assert.equal(c.vega.route, 'auto');
  assert.equal(c.vega.settleSteps, 12);
  assert.deepEqual(c.proposal, { choice: 'A', picked: 'keep fixing', confidence: 0.91, reason: 'model says fix' });

  // Withheld Vega (abstain/review/multi set) -> model proposal wins but marked uncertain.
  const vegaWithheldRaw = vegaAnswer({
    choice: 'B', answer_confidence: 0.95, route: 'review', abstain: true,
    route_reason: 'the engine abstains at risk 0.1', prediction_set: ['A', 'B'],
  });
  c = reasoner.combineDecision(proposal, vegaWithheldRaw, { options });
  assert.equal(c.source, 'model');
  assert.equal(c.choice, 'A');
  assert.equal(c.picked, 'keep fixing');
  assert.equal(c.uncertain, true);
  assert.equal(c.why, 'abstain');
  assert.equal(c.vega.accepted, false);
  assert.equal(c.vega.abstain, true);
  assert.deepEqual(c.vega.predictionSet, ['A', 'B']);
  assert.equal(c.proposal.choice, 'A');

  // Classic/route-less Vega reply never steers (no-route-fields) -> fallback uncertain.
  c = reasoner.combineDecision(proposal, { choice: 'C', answer_confidence: 0.99, probabilities: { C: 0.99 } }, { options });
  assert.equal(c.source, 'model');
  assert.equal(c.uncertain, true);
  assert.equal(c.why, 'no-route-fields');

  // No LLM proposal but accepted Vega -> Vega still decides.
  c = reasoner.combineDecision(null, vegaOk, { options });
  assert.equal(c.source, 'vega');
  assert.equal(c.choice, 'B');
  assert.equal(c.proposal, null);

  // Neither side usable -> no choice (server maps this to 502 as before).
  c = reasoner.combineDecision(null, { ...vegaOk, error: 'down' }, { options });
  assert.equal(c.source, 'none');
  assert.equal(c.choice, null);
  assert.equal(c.uncertain, true);
  assert.match(String(c.error), /down|no proposal/);
});

test('laya-reasoner mirror copies stay byte-identical and wire the Vega gate', () => {
  const a = read('harness/plugins/laya-reasoner.js');
  const b = read('plugins/opencode/laya-reasoner.js');
  assert.equal(a, b, 'harness/plugins and plugins/opencode mirrors must stay byte-identical');
  for (const src of [a, b]) {
    assert.match(src, /from '\.\.\/\.\.\/harness\/core\/laya-core\.mjs'/);
    assert.match(src, /from '\.\.\/\.\.\/harness\/core\/orchestrator-core\.mjs'/);
    assert.match(src, /export function combineDecision/);
    assert.match(src, /export function parseAnswer/);
    assert.match(src, /askChoice\(/);
    assert.match(src, /uncertain/);
    assert.match(src, /proposal/);
  }
  // laya-core itself names the engine on every decision fetch (vega-only).
  const core = read('harness/core/laya-core.mjs');
  const blocks = core.split(/fetch\s*\(/).slice(1).filter((x) => x.includes('apiUrl()'));
  assert.equal(blocks.length, 2);
  for (const block of blocks) assert.match(block, /model:\s*['"]vega['"]/);
});

// ===========================================================================
// [7] ensemble decide hook
// ===========================================================================
const makeWorkdir = (t, files = {}) => {
  const dir = freshDir(t, 'dual-ens-');
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
};
const fakeBrain = (writes = {}) => (dir, promptText, n) => {
  for (const [rel, content] of Object.entries(writes[n] || {})) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return { status: 0, stderr: '', stdout: '' };
};
const checksOn = (...files) => async (dir) => files.map((f) => ({
  name: `check ${f}`, pass: fs.existsSync(path.join(dir, f)), output: '',
}));
const ensOpts = (over = {}) => ({
  workdir: over.workdir, k: over.k ?? 2, prevFailures: [],
  buildPrompt: (framing, prev) => [framing, 'Goal: G', `prev:${prev.length}`].filter(Boolean).join('\n'),
  spawnBrain: over.spawnBrain, executeChecks: over.executeChecks,
  scratchDir: over.scratchDir, decide: over.decide,
});

test('ensemble decide hook: all-fail only, records proposal+verdict, throwing hook degrades honestly', async (t) => {
  // All-fail -> hook called with attempt summaries; decision recorded.
  let seen = null;
  let calls = 0;
  const dir = makeWorkdir(t, { 'base.txt': 'BASE' });
  const decision = {
    action: 'change-strategy', source: 'vega',
    proposal: { choice: 'B', source: 'model' },
    vega: { accepted: true, choice: 'B', route: 'auto', predictionSet: ['B'], settleSteps: 12 },
    uncertain: false,
  };
  const res = await runBestOfK(ensOpts({
    workdir: dir, k: 2,
    spawnBrain: fakeBrain({ 1: { 'a.txt': 'one' }, 2: { 'a.txt': 'two' } }),
    executeChecks: checksOn('a.txt', 'missing.txt'),
    decide: async (payload) => { calls += 1; seen = payload; return decision; },
  }));
  assert.equal(res.adopted, false);
  assert.equal(calls, 1, 'decide hook runs once on all-fail');
  assert.equal(seen.attempts.length, 2);
  assert.equal(seen.best.total, 2);
  assert.ok(seen.attempts.every((a) => typeof a.n === 'number' && 'passed' in a && 'framing' in a));
  assert.deepEqual(res.decision, decision);

  // Success -> executed checks win, decide hook never called, no decision field.
  calls = 0;
  const dir2 = makeWorkdir(t, {});
  const ok = await runBestOfK(ensOpts({
    workdir: dir2, k: 1,
    spawnBrain: fakeBrain({ 1: { 'ok.txt': 'OK' } }),
    executeChecks: checksOn('ok.txt'),
    decide: async () => { calls += 1; return decision; },
  }));
  assert.equal(ok.adopted, true);
  assert.equal(calls, 0, 'hook is never consulted when checks pass');
  assert.equal('decision' in ok, false);

  // Throwing hook -> honest deterministic fallback, never throws.
  const dir3 = makeWorkdir(t, {});
  const bad = await runBestOfK(ensOpts({
    workdir: dir3, k: 1,
    spawnBrain: fakeBrain({ 1: {} }),
    executeChecks: checksOn('nope.txt'),
    decide: async () => { throw new Error('vega transport exploded'); },
  }));
  assert.equal(bad.adopted, false);
  assert.equal(bad.decision.source, 'deterministic-fallback');
  assert.equal(bad.decision.uncertain, true);
  assert.equal(bad.decision.action, 'escalate-human');
  assert.match(bad.decision.why, /decide-hook-error/);
  assert.equal(bad.decision.proposal, null);
  assert.equal(bad.decision.vega, null);
  assert.ok(['continue-fix', 'change-strategy', 'escalate-human'].includes(bad.decision.action));

  // No hook -> default result has no decision key (byte-compatible rollback).
  const dir4 = makeWorkdir(t, {});
  const plain = await runBestOfK(ensOpts({
    workdir: dir4, k: 1,
    spawnBrain: fakeBrain({ 1: {} }),
    executeChecks: checksOn('nope.txt'),
  }));
  assert.equal('decision' in plain, false);

  // Helper is deterministic and never returns a done verdict.
  const fb = deterministicEnsembleDecision({ passed: 1, total: 2 }, 'why');
  assert.equal(fb.action, 'continue-fix');
  assert.equal(fb.uncertain, true);
  const fb0 = deterministicEnsembleDecision(null, 'why');
  assert.equal(fb0.action, 'escalate-human');
});
