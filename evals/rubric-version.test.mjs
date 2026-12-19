// rubric-version.test.mjs — ROADMAP V3: abc-checklist items carry a rubric
// version, and a session pins the version it was scored with, so re-scoring
// an old session uses the pinned items — not whatever the checklist moved
// to. These tests pin all three acceptance halves: (a) items carry a
// version, (b) a session pinned to v1 re-scores with v1 items even after the
// checklist moves to v2, (c) an unpinned/legacy session keeps the current
// (pre-versioning) behaviour. The registry is class state, so the tests run
// in order: v1 first, then a v2 registration simulates the checklist moving.

import test from 'node:test';
import assert from 'node:assert/strict';
import { ABCChecklist } from './abc-checklist.mjs';

// Deterministic benchmarks: `{}` is no evidence (every check fails, like
// `run.mjs eval abc` with a missing profile); `partial` evidences exactly the
// two fields eval-cli.test.mjs uses, so 2/29 pass.
const empty = () => ({});
const partial = () => ({ semanticEquivalence: true, acknowledgesWeaknesses: true });

// A session is anything that stores the rubric version it was scored with;
// the scored report hands it over via report.rubricVersion.
const sessionFor = (report, id = 'session-1') => ({ id, rubricVersion: report.rubricVersion });

// v2 = the frozen v1 sections plus one new outcome-validity item. Registering
// it is exactly how the checklist "moves to v2"; the registry API is the
// mechanism, and v1 stays resolvable for pinned sessions.
const v2Sections = (benchmark) => ({
  outcomeValidity: [
    ...ABCChecklist.checkOutcomeValidity(benchmark),
    { check: 'O.h.1', name: 'v2-only extra check', passed: false, evidence: undefined },
  ],
  taskValidity: ABCChecklist.checkTaskValidity(benchmark),
  reporting: ABCChecklist.checkReporting(benchmark),
});

// ===== (a) items carry a version; the scored report keeps its legacy shape =====

test('v1 is the current rubric and every scored item carries its version', () => {
  assert.equal(ABCChecklist.currentRubricVersion, 1, 'a fresh module starts on v1');
  const report = ABCChecklist.runFullChecklist(empty());
  assert.equal(report.rubricVersion, 1);
  assert.equal(report.totalChecks, 29);
  assert.equal(report.outcomeValidity.total, 17);
  assert.equal(report.taskValidity.total, 9);
  assert.equal(report.reporting.total, 3);
  assert.equal(report.passedChecks, 0);
  assert.equal(report.verdict, 'FAIL');
  assert.ok(report.details.length === 29);
  assert.ok(report.details.every((item) => item.version === 1), 'every item is stamped version 1');
  // The keys `run.mjs eval abc` and eval-cli.test.mjs consume are untouched.
  for (const key of ['totalChecks', 'passedChecks', 'failedChecks', 'passRate', 'outcomeValidity', 'taskValidity', 'reporting', 'details', 'verdict']) {
    assert.ok(key in report, `legacy report key missing: ${key}`);
  }
});

test('partial evidence scores 2/29 under v1, items stamped', () => {
  const report = ABCChecklist.runFullChecklist(partial());
  assert.equal(report.passedChecks, 2);
  assert.equal(report.outcomeValidity.passed, 1);
  assert.equal(report.reporting.passed, 1);
  assert.ok(report.details.every((item) => item.version === 1));
});

// Snapshot of the unpinned v1 score, taken while v1 is current. Test (b)
// compares a pinned re-score against it; test (c) compares the unpinned path
// against it for API-shape stability. Kept as the live object (no JSON
// round-trip): nothing mutates it, and items with `evidence: undefined` must
// keep that key for the strict deep-equal below.
const baseline = ABCChecklist.runFullChecklist(partial());

// ===== the checklist moves to v2 =====

test('registering v2 makes it current; published versions are immutable', () => {
  ABCChecklist.registerRubricVersion(2, v2Sections, 'adds O.h.1');
  assert.equal(ABCChecklist.currentRubricVersion, 2);
  assert.throws(() => ABCChecklist.registerRubricVersion(1, v2Sections), /immutable/);
  assert.throws(() => ABCChecklist.registerRubricVersion(2, v2Sections), /immutable/);
  assert.throws(() => ABCChecklist.registerRubricVersion(0, v2Sections), /positive integer/);
  assert.throws(() => ABCChecklist.registerRubricVersion(1.5, v2Sections), /positive integer/);
  assert.throws(() => ABCChecklist.registerRubricVersion(3), /sections function/);
});

// ===== (b) a session pinned to v1 re-scores with v1 items after the move =====

test('a session pinned to v1 re-scores with the exact v1 items, not v2', () => {
  const session = sessionFor(baseline, 'old-session');
  assert.equal(session.rubricVersion, 1);
  const rescored = ABCChecklist.runFullChecklist(partial(), { rubricVersion: session.rubricVersion });
  assert.equal(rescored.rubricVersion, 1);
  assert.equal(rescored.totalChecks, 29, 'v2-only items are not in a v1 re-score');
  assert.ok(!rescored.details.some((item) => item.check === 'O.h.1'));
  assert.ok(rescored.details.every((item) => item.version === 1), 're-scored items stay version 1');
  assert.deepEqual(rescored, baseline, 'pinned re-score is identical to the original v1 scoring');
});

test('a string pin resolves to the same rubric as the numeric pin', () => {
  const rescored = ABCChecklist.runFullChecklist(partial(), { rubricVersion: '1' });
  assert.equal(rescored.rubricVersion, 1);
  assert.equal(rescored.totalChecks, 29);
  assert.deepEqual(rescored.details, baseline.details);
});

test('a pin to an unknown version fails closed instead of using the latest', () => {
  assert.throws(
    () => ABCChecklist.runFullChecklist(partial(), { rubricVersion: 99 }),
    /unknown rubric version 99/,
  );
});

// ===== (c) unpinned/legacy sessions keep the current behaviour =====

test('an unpinned session scores with the current rubric, API shape unchanged', () => {
  const legacy = ABCChecklist.runFullChecklist(partial());
  assert.equal(legacy.rubricVersion, 2, 'no pin = whatever the checklist is on now');
  assert.equal(legacy.totalChecks, 30);
  assert.ok(legacy.details.some((item) => item.check === 'O.h.1'), 'the v2 addition is scored');
  assert.ok(legacy.details.every((item) => item.version === 2), 'current items carry the current version');
  assert.equal(legacy.passedChecks, baseline.passedChecks, 'v2 item fails, so the pass count is unchanged');
  // Same key set as the v1 report (rubricVersion included): legacy callers
  // reading any pre-versioning key keep working.
  assert.deepEqual(Object.keys(legacy).sort(), Object.keys(baseline).sort());
});

test('an empty opts object and a null benchmark behave like the legacy path', () => {
  const viaOpts = ABCChecklist.runFullChecklist(partial(), {});
  assert.equal(viaOpts.rubricVersion, 2);
  assert.equal(viaOpts.totalChecks, 30);
  // No evidence at all still fails honestly under the current rubric.
  const noEvidence = ABCChecklist.runFullChecklist(empty());
  assert.equal(noEvidence.passedChecks, 0);
  assert.equal(noEvidence.verdict, 'FAIL');
});