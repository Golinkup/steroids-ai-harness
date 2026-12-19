// lesson-strength.test.mjs — ROADMAP M2: lesson strength scores.
// Lessons that keep predicting failures get promoted (strength rises, priority
// rises); stale lessons that stop predicting decay and weak ones expire; the
// 3-strikes loop rule now applies to every rule kind (gate, task, suite), not
// just gate fails. The consumer shapes are unchanged: { kind, text, evidence }
// plus the additive strength/state, and the renderLessons block context injects.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildLessons, recordGateFail, renderLessons,
  STALE_AFTER_DAYS, MIN_STRENGTH,
} from '../harness/lessons.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const now = () => new Date().toISOString();
const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
const fail = (taskId, reason, ts) => ({ label: 'LOCAL_FAIL', taskId, reason, ts });
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-lesson-strength-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// (a) Promotion: a lesson that keeps predicting a failure rises in strength.
test('M2: a lesson that keeps predicting failures rises in strength and is promoted', () => {
  const rows = [];
  let prev = -1;
  const states = [];
  for (let i = 1; i <= 4; i++) {
    rows.push(fail('t-promote', 'task t-promote 40/100 below threshold', now()));
    const lessons = buildLessons({ gateFails: rows });
    assert.equal(lessons.length, 1);
    assert.equal(lessons[0].kind, 'gate-fail');
    assert.ok(lessons[0].strength > prev,
      `strength must rise with each strike (got ${lessons[0].strength} at strike ${i})`);
    prev = lessons[0].strength;
    states.push(lessons[0].state);
  }
  // One or two strikes teach the fix; the third promotes the rule to BLOCKED.
  assert.deepEqual(states, ['active', 'active', 'promoted', 'promoted']);
  assert.match(buildLessons({ gateFails: rows })[0].text, /STOP\/BLOCKED/);
});

test('M2: promotion raises priority across lesson kinds', () => {
  const ledger = [1, 2, 3].map(() => ({ taskId: 't-task', score: 0, complete: false, ts: now() }));
  const gateFails = Array.from({ length: 4 }, () => fail('t-gate', 'r', now()));
  const lessons = buildLessons({ ledger, gateFails });
  assert.equal(lessons[0].kind, 'gate-fail', '4 fresh strikes outrank a 3-strike task lesson');
  assert.equal(lessons[0].state, 'promoted');
  const task = lessons.find((l) => l.kind === 'task');
  assert.ok(task, 'task lesson is still mined');
  assert.ok(lessons[0].strength > task.strength);
});

// (b) Expiry: a stale lesson that stops predicting is demoted, then expires.
test('M2: a stale lesson is demoted below fresh evidence', () => {
  const stale = [fail('t-stale', 'r', daysAgo(20)), fail('t-stale', 'r', daysAgo(20))];
  const fresh = [fail('t-fresh', 'r', now())];
  const lessons = buildLessons({ gateFails: [...stale, ...fresh] });
  assert.equal(lessons.length, 2);
  assert.equal(lessons[0].evidence.taskId, 't-fresh', 'one fresh strike outranks two quiet ones');
  const staleLesson = lessons.find((l) => l.evidence.taskId === 't-stale');
  assert.equal(staleLesson.state, 'stale');
  const expected = 2 * (STALE_AFTER_DAYS / 20); // weight × recency decay
  assert.ok(Math.abs(staleLesson.strength - expected) < 1e-9, `strength ${staleLesson.strength} != ${expected}`);
  assert.ok(staleLesson.strength < lessons[0].strength);
});

test('M2: a weak stale lesson expires while a strong one survives', () => {
  // 1 strike × 7/20 = 0.35 < MIN_STRENGTH: the lesson stopped predicting, it is gone.
  assert.equal(buildLessons({ gateFails: [fail('t-weak', 'r', daysAgo(20))] }).length, 0);
  // 3 strikes × 7/20 = 1.05 ≥ MIN_STRENGTH: strong evidence persists, still BLOCKED.
  const strong = buildLessons({ gateFails: Array.from({ length: 3 }, () => fail('t-strong', 'r', daysAgo(20))) });
  assert.equal(strong.length, 1);
  assert.equal(strong[0].state, 'promoted');
  assert.ok(strong[0].strength >= MIN_STRENGTH);
  // Undated evidence is never expired on a clock we cannot read.
  assert.equal(buildLessons({ gateFails: [fail('t-undated', 'r', undefined)] }).length, 1);
});

// (c) 3-strikes as a rule: the loop rule covers task and suite rules too.
test('M2: 3-strikes applies to task rules — third below-gate run blocks', () => {
  const row = (ts) => ({ taskId: 't-strike', score: 0, complete: false, ts });
  // Two runs is an anecdote: below MIN_TASK_RUNS nothing is mined.
  assert.equal(buildLessons({ ledger: [row(now()), row(now())] }).length, 0);
  const three = buildLessons({ ledger: [row(now()), row(now()), row(now())] });
  assert.equal(three[0].kind, 'task');
  assert.equal(three[0].state, 'promoted');
  assert.match(three[0].text, /STOP\/BLOCKED.*do not rerun identically/);
  assert.doesNotMatch(three[0].text, /rerun the gate instead/);
  // Below the strike threshold the rule keeps teaching, not blocking.
  const mixed = [row(now()), row(now()),
    { taskId: 't-strike', score: 100, complete: true, ts: now() },
    { taskId: 't-strike', score: 100, complete: true, ts: now() },
    { taskId: 't-strike', score: 100, complete: true, ts: now() }];
  const advice = buildLessons({ ledger: mixed });
  assert.equal(advice[0].state, 'active');
  assert.match(advice[0].text, /rerun the gate instead of reporting from memory/);
});

test('M2: 3-strikes applies to suite rules', () => {
  const rating = (fails) => ({ ts: now(), taskId: 'x', score: 0, suites: [{ suite: 'unit', pass: 0, fail: fails, score: 0 }] });
  const two = buildLessons({ ratings: [rating(2)] });
  assert.equal(two[0].kind, 'suite');
  assert.equal(two[0].state, 'active');
  assert.match(two[0].text, /fix this before claiming done/);
  const three = buildLessons({ ratings: [rating(3)] });
  assert.equal(three[0].state, 'promoted');
  assert.match(three[0].text, /STOP\/BLOCKED.*change approach before claiming done/);
});

// (d) No regression: consumer shapes and the context injection block are intact.
test('M2: lesson shape keeps kind/text/evidence and adds strength/state', () => {
  const lessons = buildLessons({
    gateFails: [fail('t9', 'task t9 40/100 below threshold', now()), fail('t9', 'task t9 40/100 below threshold', now())],
  });
  assert.equal(lessons.length, 1);
  const [l] = lessons;
  assert.deepEqual(Object.keys(l).sort(), ['evidence', 'kind', 'state', 'strength', 'text'].sort());
  assert.equal(typeof l.kind, 'string');
  assert.equal(typeof l.text, 'string');
  assert.equal(typeof l.evidence, 'object');
  assert.equal(typeof l.strength, 'number');
  assert.ok(['promoted', 'stale', 'active'].includes(l.state));
  // The exact text the existing regression tests pin still renders for fresh lessons.
  assert.match(l.text, /LOCAL_FAIL.*x2.*fix this reason/);
});

test('M2: renderLessons block shape is what context injects', () => {
  const lessons = buildLessons({ gateFails: Array.from({ length: 3 }, () => fail('t9', 'r', now())) });
  const lines = renderLessons(lessons).split('\n');
  assert.match(lines[0], /^HARNESS LESSONS \(mined from your own ledgers/);
  assert.equal(lines.length, lessons.length + 2); // header + one line per lesson + footer
  for (const [i, l] of lessons.entries()) assert.equal(lines[1 + i], `- ${l.text}`);
  assert.match(lines.at(-1), /Full history: node ~\/\.steroids\/harness\/run\.mjs lessons/);
  assert.equal(renderLessons([]), null);
  assert.equal(renderLessons(null), null);
});

test('M2: run.mjs still wires mined lessons into context and lessons', () => {
  const run = fs.readFileSync(path.join(ROOT, 'harness/run.mjs'), 'utf8');
  assert.match(run, /renderLessons\(minedLessons\(/, 'context/lessons inject via renderLessons');
  assert.match(run, /buildLessons\(\{/);
});

test('M2: run.mjs lessons mines a planted ledger end-to-end', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, '.steroids', 'harness', 'state', 'gate-fails.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 0; i < 3; i++) recordGateFail({ reason: 'task t-cli 40/100 below threshold', taskId: 't-cli' }, file);
  const env = { ...process.env, HOME: dir };
  const json = spawnSync(process.execPath, [path.join(ROOT, 'harness', 'run.mjs'), 'lessons', '--json'],
    { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(json.status, 0, json.stderr);
  const lessons = JSON.parse(json.stdout);
  assert.ok(Array.isArray(lessons));
  assert.equal(lessons[0].kind, 'gate-fail');
  assert.equal(lessons[0].state, 'promoted');
  const text = spawnSync(process.execPath, [path.join(ROOT, 'harness', 'run.mjs'), 'lessons'],
    { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /HARNESS LESSONS/);
  assert.match(text.stdout, /STOP\/BLOCKED/);
});