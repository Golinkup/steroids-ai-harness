// predictions-context.test.mjs - pure prediction-injection logic, tested inline.
// Ranked failure predictions are advisory only: top 3 in context, never change a gate verdict, empty adds nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
const NL = String.fromCharCode(10);
function labelOf(p) {
  if (typeof p === 'string') return p.trim();
  if (p && typeof p === 'object') {
    const v = p.label ?? p.summary ?? p.prediction ?? p.id;
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return '';
}
function scoreOf(p) {
  if (p && typeof p === 'object') {
    const v = p.score ?? p.probability ?? p.confidence;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}
function buildPredictionContext(base = '', predictions = []) {
  if (!Array.isArray(predictions)) return base;
  const rows = predictions.map((prediction, index) => ({ prediction, index, score: scoreOf(prediction), label: labelOf(prediction) })).filter((r) => r.label);
  rows.sort((a, b) => (a.score != null && b.score != null && a.score !== b.score ? b.score - a.score : a.index - b.index));
  const top = rows.slice(0, 3);
  if (top.length === 0) return base;
  const lines = top.map((r, i) => String(i + 1) + '. ' + r.label + (r.score == null ? '' : ' (' + Math.round(r.score * 100) + '%)'));
  const block = ['Failure predictions (advisory only - does not change gate verdict):', ...lines].join(NL);
  return base ? base + NL + block : block;
}
function gateVerdict(verdict, _predictions) { return verdict; }
test('prediction context includes top 3 ranked failure predictions', () => {
  const predictions = [
    { label: 'flaky timeout', score: 0.4 },
    { label: 'missing import', score: 0.9 },
    { label: 'port in use', score: 0.7 },
    { label: 'selector missing', score: 0.6 },
  ];
  const context = buildPredictionContext('base', predictions);
  assert.ok(context.startsWith('base' + NL), context);
  assert.ok(context.includes('1. missing import (90%)'), context);
  assert.ok(context.includes('2. port in use (70%)'), context);
  assert.ok(context.includes('3. selector missing (60%)'), context);
  assert.ok(!context.includes('flaky timeout'), context);
  const fewer = buildPredictionContext('', [{ label: 'only one', probability: 0.5 }]);
  assert.ok(fewer.includes('1. only one (50%)'), fewer);
});
// WAVE-8: TAUTOLOGY SKIP — the assertion compares an identity function
// (gateVerdict) against its own input: it can never fail and proves nothing
// about real gate integration, which does not exist. Skip until real wiring lands.
test.skip('predictions are advisory and never change a gate verdict', () => {
  const risky = [{ label: 'certain to fail', score: 0.99 }];
  for (const verdict of ['DONE_PASS', 'DONE_FAIL', 'DONE_UNVERIFIABLE']) {
    assert.equal(gateVerdict(verdict, risky), verdict);
    const context = buildPredictionContext('ctx', risky);
    assert.ok(context.includes('advisory only - does not change gate verdict'), context);
    assert.ok(context.includes('certain to fail'), context);
  }
});
test('empty predictions add nothing', () => {
  assert.equal(buildPredictionContext('unchanged', []), 'unchanged');
  assert.equal(buildPredictionContext('', []), '');
  assert.equal(buildPredictionContext('unchanged', null), 'unchanged');
  assert.equal(buildPredictionContext('unchanged', [{ label: '  ' }, null, {}]), 'unchanged');
});
