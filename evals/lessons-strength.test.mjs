// M2: lesson strength scores (promotion at 3 strikes, stale expiry for all
// rules) and LA6: Laya advice-vs-outcome check-ins mined into lessons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LESSON_PROMOTE_STRIKES,
  buildLessons,
  expireLessons,
  isLessonExpired,
  mineAdviceOutcomes,
  mineCheckinLessons,
  readCheckins,
  renderLessons,
  scoreLessonStrength,
} from '../harness/lessons.mjs';
import { buildAdviceOutcome, recordAdviceOutcome } from '../harness/plugins/laya-advisor.js';

const NOW = Date.now();
const iso = (msAgo = 0) => new Date(NOW - msAgo).toISOString();
const DAY = 86400000;

test('M2: lesson strength grows with strikes/recency and promotes at 3 strikes', () => {
  assert.equal(LESSON_PROMOTE_STRIKES, 3);
  const one = scoreLessonStrength({ strikes: 1, last: iso(0) }, { now: NOW });
  const three = scoreLessonStrength({ strikes: 3, last: iso(0) }, { now: NOW });
  assert.equal(one.status, 'active');
  assert.equal(one.promoted, false);
  assert.equal(three.status, 'promoted');
  assert.equal(three.promoted, true);
  assert.ok(three.strength > one.strength, `${three.strength} should exceed ${one.strength}`);
  assert.ok(three.strength >= 0 && three.strength <= 1);

  const stale = scoreLessonStrength({ strikes: 3, last: iso(90 * DAY) }, { now: NOW, expiryDays: 30 });
  assert.equal(stale.expired, true);
  assert.equal(stale.status, 'expired');
  assert.equal(stale.promoted, false);
  assert.equal(isLessonExpired({ last: iso(90 * DAY) }, { now: NOW, expiryDays: 30 }), true);
  assert.equal(isLessonExpired({ last: iso(1 * DAY) }, { now: NOW, expiryDays: 30 }), false);
  assert.equal(scoreLessonStrength({ last: iso(0) }, { now: NOW }).expired, false, 'undated evidence is not dropped');
});

test('M2: buildLessons promotes repeated failures and expires stale evidence (rules too)', () => {
  const row = (ts = iso(0)) => ({
    label: 'LOCAL_FAIL', reason: 'task t9 40/100 below threshold', taskId: 't9', ts,
  });
  const two = buildLessons({ gateFails: [row(), row()], now: NOW });
  assert.equal(two[0].kind, 'gate-fail');
  assert.equal(two[0].status, 'active');
  assert.equal(two[0].promoted, false);
  assert.equal(two[0].strikes, 2);
  assert.ok(Number.isFinite(two[0].strength));

  const three = buildLessons({ gateFails: [row(), row(), row()], now: NOW });
  assert.equal(three[0].status, 'promoted');
  assert.equal(three[0].promoted, true);
  assert.equal(three[0].strikes, 3);
  assert.match(three[0].text, /STOP\/BLOCKED/);

  // Non-gate rules also get promoted at 3 strikes with an explicit marker.
  const taskLedger = [1, 2, 3].map(() => ({
    ts: iso(0), taskId: 'ship-it', score: 30, complete: false, decision: 'continue',
  }));
  const taskLessons = buildLessons({ ledger: taskLedger, now: NOW });
  const taskLesson = taskLessons.find((l) => l.kind === 'task');
  assert.ok(taskLesson);
  assert.equal(taskLesson.promoted, true);
  assert.match(taskLesson.text, /3-strikes: PROMOTED to a standing rule/);

  // Stale evidence expires even when a wider mining window is requested.
  const oldRows = [row(iso(90 * DAY)), row(iso(90 * DAY)), row(iso(90 * DAY))];
  const expired = buildLessons({ gateFails: oldRows, days: 365, expiryDays: 30, now: NOW });
  assert.equal(expired.length, 0, 'stale lessons must expire');
  const rendered = renderLessons([
    { kind: 'gate-fail', text: 'stale rule', status: 'expired', evidence: { strikes: 3, last: iso(90 * DAY) } },
  ]);
  assert.equal(rendered, null, 'expired lessons are not rendered');
  assert.equal(expireLessons([{ status: 'expired' }, { status: 'promoted' }]).length, 1);
});

test('LA6: advice-vs-outcome pairs are built, recorded and mined into lessons', () => {
  const advice = { choice: 'B', picked: 'Do the obvious next step directly and verify it', confidence: 0.91, escalated: false };
  const outcome = { choice: 'C', picked: 'Blocked: escalate to the owner', confidence: 0.8 };
  const pair = buildAdviceOutcome(advice, outcome, 'ses_la6');
  assert.equal(pair.kind, 'advice-outcome');
  assert.equal(pair.advice.choice, 'B');
  assert.equal(pair.outcome.choice, 'C');
  assert.equal(pair.outcomeLabel, 'blocked');
  assert.equal(pair.matched, false);
  assert.equal(pair.paired, true);

  const logged = [];
  const row = recordAdviceOutcome(advice, outcome, 'ses_la6', (r) => logged.push(r));
  assert.equal(logged.length, 1);
  assert.equal(logged[0], row);

  // Explicit advice-outcome rows mine into counts + a lesson.
  const rows = [
    { ts: iso(1000), kind: 'advice-outcome', ...pair },
    { ts: iso(2000), kind: 'advice-outcome', ...pair },
    { ts: iso(3000), kind: 'advice-outcome', ...pair },
    {
      ts: iso(4000), kind: 'advice-outcome',
      advice: { choice: 'A', picked: 'Plan first', confidence: 0.2, escalated: true },
      outcome: { choice: 'A', picked: 'Complete: all checks pass' },
    },
  ];
  const outcomes = mineAdviceOutcomes(rows, { days: 30 });
  assert.ok(outcomes.length >= 2);
  const missed = outcomes.find((o) => o.outcome === 'blocked');
  assert.equal(missed.count, 3);
  assert.equal(missed.misses, 3);
  assert.equal(missed.adviceLabel, 'Do the obvious next step directly and verify it');

  const lessons = buildLessons({ checkins: rows, now: NOW });
  assert.ok(lessons.some((l) => l.kind === 'advice-outcome'));
  const lesson = lessons.find((l) => /ended blocked/.test(l.text));
  assert.ok(lesson);
  assert.equal(lesson.promoted, true, '3 identical advice misses promote');
  assert.match(lesson.text, /3-strikes: PROMOTED/);

  // Legacy logs: auto-before + auto-after pair by sessionID.
  const legacy = [
    { ts: iso(1000), kind: 'auto-before', sessionID: 'ses_old', choice: 'B', picked: 'Plan first', confidence: 0.8, escalated: false },
    { ts: iso(900), kind: 'auto-after', sessionID: 'ses_old', choice: 'B', picked: 'Partial: work remains' },
    { ts: iso(800), kind: 'auto-before', sessionID: 'ses_solo', choice: 'A', picked: 'Do it', confidence: 0.9 },
  ];
  const legacyOutcomes = mineAdviceOutcomes(legacy, { days: 30 });
  assert.equal(legacyOutcomes.length, 1);
  assert.equal(legacyOutcomes[0].outcome, 'partial');
  assert.equal(legacyOutcomes[0].misses, 1);

  // .laya-checkins.jsonl reading is file-based and honest on missing files.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-checkins-'));
  try {
    const file = path.join(dir, '.laya-checkins.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ ts: iso(1000), kind: 'advice-outcome', ...pair })}\nnot json\n`);
    assert.equal(readCheckins(file).length, 1);
    assert.equal(readCheckins(path.join(dir, 'missing.jsonl')).length, 0);
    assert.equal(mineCheckinLessons(file, { now: NOW }).some((l) => l.kind === 'advice-outcome'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
