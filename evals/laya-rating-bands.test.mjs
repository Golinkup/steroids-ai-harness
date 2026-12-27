// laya-rating-bands.test.mjs — LA10: TAP score bands + advisory text are
// exported from laya-rate.mjs for the gate to print. Advisory never decides
// done: executed checks + the gate decide, and Laya/Vega can never authorize
// a stop below the threshold. Hermetic (import + pure functions only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { SCORE_BANDS, scoreBand, scoreAdvisory, ratingDecision } from '../laya-rate.mjs';

test('SCORE_BANDS defines the 0-59 / 60-79 / 80+ advisory bands', () => {
  assert.deepEqual(SCORE_BANDS.map((b) => [b.id, b.min, b.max]), [
    ['low', 0, 59],
    ['mid', 60, 79],
    ['high', 80, 100],
  ]);
  for (const band of SCORE_BANDS) {
    assert.ok(band.advisory.length > 0);
    assert.equal(typeof band.label, 'string');
  }
});

test('scoreBand maps boundaries and clamps invalid/out-of-range scores', () => {
  const cases = [
    [0, 'low'], [1, 'low'], [59, 'low'], [59.9, 'low'],
    [60, 'mid'], [70, 'mid'], [79, 'mid'], [79.9, 'mid'],
    [80, 'high'], [90, 'high'], [100, 'high'],
    [-5, 'low'], [150, 'high'], [Number.NaN, 'low'], [undefined, 'low'], ['not-a-number', 'low'],
  ];
  for (const [score, expected] of cases) {
    assert.equal(scoreBand(score).id, expected, `score ${String(score)} -> ${expected}`);
  }
});

test('scoreAdvisory returns band-specific advisory text, never a done verdict', () => {
  const low = scoreAdvisory(40);
  const mid = scoreAdvisory(70);
  const high = scoreAdvisory(85);
  assert.notEqual(low, mid);
  assert.notEqual(mid, high);
  assert.match(low, /ADVISORY \(0-59, 40\/90 below target\)/);
  assert.match(mid, /ADVISORY \(60-79, 70\/90 below target\)/);
  assert.match(high, /ADVISORY \(80\+, 85\/90 below target\)/);
  assert.match(scoreAdvisory(95), /ADVISORY \(80\+, 95\/90 at\/above target\)/);
  for (const text of [low, mid, high, scoreAdvisory(95), scoreAdvisory(0, { threshold: 80 })]) {
    assert.match(text, /advisory|ADVISORY/);
    assert.match(text, /executed checks \+ gate decide done/);
    assert.match(text, /Vega never flips it/);
  }
});

test('ratingDecision: executed-check score decides; Laya can never authorize a stop below threshold', () => {
  const layaStop = { choice: 'A', picked: 'stop', confidence: 1, escalated: false };
  const below = ratingDecision(40, layaStop);
  assert.equal(below.complete, false);
  assert.equal(below.decision, 'fix failing checks and rerun');
  assert.notEqual(below.decision, 'stop');

  const edge = ratingDecision(89, layaStop);
  assert.equal(edge.complete, false);
  assert.equal(edge.decision, 'fix failing checks and rerun');

  const atThreshold = ratingDecision(90, { picked: 'fix failing checks and rerun' });
  assert.equal(atThreshold.complete, true);
  assert.equal(atThreshold.decision, 'stop');

  const above = ratingDecision(100, { picked: 'stop' });
  assert.equal(above.complete, true);
  assert.equal(above.decision, 'stop');

  // A non-stop advisory action survives only while incomplete.
  assert.deepEqual(ratingDecision(70, { picked: 'capture screenshot evidence' }), {
    complete: false,
    decision: 'capture screenshot evidence',
  });
  assert.equal(ratingDecision(70, {}).decision, 'fix failing checks and rerun');
  assert.equal(ratingDecision(80, layaStop, { threshold: 80 }).complete, true);
});
