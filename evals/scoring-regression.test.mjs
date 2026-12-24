import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseProof, proofOf, taskFingerprint, scoreSession, verifyScoreFixtures, SCORING_SNAPSHOT } from './harness-score.mjs';
import { readGateCache, describeGate, localGateOpen, localVerdict, vmVerdict } from '../harness/gate-cache.mjs';
import { buildLessons, mineGateFails, recordGateFail, readJsonl } from '../harness/lessons.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-score-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('JUnit errors and failures are not counted as passes', () => {
  assert.deepEqual(
    parseProof('<testsuite tests="10" failures="0" errors="1" skipped="0"/>'),
    { passed: 9, failed: 1, total: 10 },
  );
  assert.deepEqual(
    parseProof('<testsuite tests="10" failures="2" errors="1" skipped="1"/>'),
    { passed: 6, failed: 3, total: 10 },
  );
});

test('JUnit proof aggregates suites and excludes skipped tests from passes', () => {
  const xml = '<testsuites>'
    + '<testsuite tests="5" failures="1" errors="0" skipped="1"/>'
    + '<testsuite tests="4" failures="0" errors="0" skipped="0"/>'
    + '</testsuites>';
  assert.deepEqual(parseProof(xml), { passed: 7, failed: 1, total: 9 });
});

test('proofOf rejects a JUnit file containing an error', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'junit.xml');
  fs.writeFileSync(file, '<testsuite tests="10" failures="0" errors="1"/>');
  const proof = proofOf(file, 10);
  assert.equal(proof.ok, false);
  assert.match(proof.reason, /1 failing/);
  assert.deepEqual(
    { passed: proof.passed, failed: proof.failed, total: proof.total },
    { passed: 9, failed: 1, total: 10 },
  );
});

test('a generic suite-file row cannot satisfy a checked task', (t) => {
  const home = tempDir(t);
  const source = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const root = process.env.HARNESS_LIB;
    const score = await import(pathToFileURL(path.join(root, 'evals/harness-score.mjs')).href);
    const sessionID = 'ses_generic_suite_test';
    const taskFile = score.taskFileFor(sessionID);
    score.writeTask({
      id: 'generic-suite-test', goal: 'run the real check', sessionID,
      status: 'active', threshold: 100, taskFile, checks: ['cmd: false'],
    }, taskFile);
    fs.appendFileSync(score.LEDGER_FILE, JSON.stringify({
      taskId: 'generic-suite-test', sessionID, score: 100, complete: true,
      source: 'suite-file',
    }) + '\\n');
    const state = score.activeState(sessionID);
    if (state.score !== 0 || !state.below || state.latest !== null) process.exit(7);
    console.log('generic suite row ignored');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, HARNESS_LIB: ROOT },
    encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /generic suite row ignored/);
});

test('future-dated gate caches fail closed', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'gate.json');
  fs.writeFileSync(file, JSON.stringify({
    ts: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    score: 100, threshold: 90, complete: true,
  }));
  const cache = readGateCache(file);
  assert.equal(cache.stale, true);
  assert.equal(cache.future, true);
  assert.match(describeGate(cache).text, /FUTURE timestamp/);
});

test('JUnit parsing accepts single quotes and disabled-as-skipped', () => {
  assert.deepEqual(
    parseProof("<testsuite tests='8' failures='1' errors='0' skipped='1'/>"),
    { passed: 6, failed: 1, total: 8 },
  );
  // TestNG-style `disabled` is the same as skipped; it must not become a failure.
  assert.deepEqual(
    parseProof('<testsuite tests="6" failures="0" errors="0" disabled="2"/>'),
    { passed: 4, failed: 0, total: 6 },
  );
  // Reporting both skipped and disabled must not double-subtract.
  assert.deepEqual(
    parseProof('<testsuite tests="5" failures="0" errors="0" skipped="1" disabled="1"/>'),
    { passed: 4, failed: 0, total: 5 },
  );
});

test('localGateOpen opens only for a green approved task and fails closed', () => {
  const green = { task: { active: true, task: { id: 't1' }, score: 100 },
    policy: { threshold: 100 }, pin: { pinned: true, ok: true }, below: false, proseOpen: false };
  assert.deepEqual(localGateOpen(green), { open: true, taskId: 't1', score: 100, threshold: 100, evidenceOk: true, parityOk: true });
  assert.equal(localGateOpen({ ...green, below: true }).open, false);
  assert.equal(localGateOpen({ ...green, pin: { pinned: false, ok: false } }).open, false);
  assert.equal(localGateOpen({ ...green, pin: { pinned: true, ok: false, reason: 'mismatch' } }).reason, 'mismatch');
  assert.equal(localGateOpen({ ...green, proseOpen: true }).open, false);
  assert.equal(localGateOpen({ ...green, evidence: { ok: false, reason: 'gone' } }).reason, 'evidence gone');
  assert.equal(localGateOpen({ ...green, parity: { ok: true } }).open, true); // declared-but-passing stays open
  assert.equal(localGateOpen({ task: { active: false } }).reason, 'no active task');
});

test('verdict labels: stale VM is VM_UNKNOWN, no task is LOCAL_UNKNOWN, green pinned task is LOCAL_PASS', () => {
  assert.equal(vmVerdict({ stale: true, state: { score: 100, threshold: 90, complete: true } }).label, 'VM_UNKNOWN');
  assert.equal(vmVerdict({ stale: false, state: { ok: false, score: null, threshold: null } }).label, 'VM_UNKNOWN');
  assert.equal(vmVerdict({ stale: false, state: { score: 100, threshold: 90, complete: true } }).label, 'VM_PASS');
  assert.equal(vmVerdict({ stale: false, state: { score: 10, threshold: 90, complete: false } }).label, 'VM_FAIL');
  assert.equal(localVerdict({ task: { active: false } }).label, 'LOCAL_UNKNOWN');
  const green = { task: { active: true, task: { id: 't1' }, score: 100 },
    policy: { threshold: 100 }, pin: { pinned: true, ok: true }, below: false, proseOpen: false };
  assert.equal(localVerdict(green).label, 'LOCAL_PASS');
  assert.equal(localVerdict({ ...green, below: true }).label, 'LOCAL_FAIL');
});

test('Reflexion: LOCAL_FAIL rows mine into a gate lesson the next context injects', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'gate-fails.jsonl');
  recordGateFail({ reason: 'task t9 40/100 below threshold', taskId: 't9' }, file);
  recordGateFail({ reason: 'task t9 40/100 below threshold', taskId: 't9' }, file);
  const rows = readJsonl(file);
  assert.equal(rows.length, 2);
  assert.deepEqual(mineGateFails(rows), [
    { taskId: 't9', reason: 'task t9 40/100 below threshold', fails: 2, last: rows[1].ts },
  ]);
  const lessons = buildLessons({ gateFails: rows });
  assert.equal(lessons[0].kind, 'gate-fail');
  assert.match(lessons[0].text, /LOCAL_FAIL.*x2.*fix this reason/);
  assert.equal(mineGateFails([{ label: 'LOCAL_PASS', reason: 'x' }]).length, 0);
});

test('Reflexion 3-strikes: third identical LOCAL_FAIL renders STOP/BLOCKED, not retry advice', () => {
  const row = (ts) => ({ label: 'LOCAL_FAIL', reason: 'task t9 40/100 below threshold', taskId: 't9', ts });
  const now = new Date().toISOString();
  const lessons = buildLessons({ gateFails: [row(now), row(now), row(now)] });
  assert.equal(lessons[0].kind, 'gate-fail');
  assert.match(lessons[0].text, /x3.*STOP\/BLOCKED.*do not retry identically/);
});

test('taskFingerprint is deterministic and object-check key-order independent', () => {
  assert.equal(
    taskFingerprint('ship it', ['cmd: node --test x.test.mjs'], { workdir: '/repo' }),
    taskFingerprint('ship it', ['cmd: node --test x.test.mjs'], { workdir: '/repo' }),
  );
  // A check written with keys reordered is the same check, so it must hash the
  // same — otherwise a cosmetic reorder looks like a post-approval edit.
  const fp1 = taskFingerprint('g', [{ cmd: 'node x', name: 'n', timeoutMs: 5 }], '/repo');
  const fp2 = taskFingerprint('g', [{ name: 'n', timeoutMs: 5, cmd: 'node x' }], '/repo');
  assert.equal(fp1, fp2);
  // The string shorthand and { workdir } form produce the same fingerprint.
  assert.equal(taskFingerprint('g', ['cmd: npm test'], '/a'), taskFingerprint('g', ['cmd: npm test'], { workdir: '/a' }));
});

test('taskFingerprint makes workdir + policy + checks part of the approval identity', () => {
  const base = ['cmd: npm test'];
  // workdir decides which `npm test` resolves; it MUST change the identity so a
  // pinned task cannot silently re-point its run dir (the queue-4 zombie trap).
  assert.notEqual(taskFingerprint('g', base, '/a'), taskFingerprint('g', base, '/b'));
  // The four policy fields decide "what counts as done"; they are approved too.
  assert.notEqual(taskFingerprint('g', base, { workdir: '/a', requireEvidence: true }), taskFingerprint('g', base, { workdir: '/a' }));
  assert.notEqual(taskFingerprint('g', base, { workdir: '/a', threshold: 100 }), taskFingerprint('g', base, { workdir: '/a', threshold: 90 }));
  // A different check command is a different task.
  assert.notEqual(taskFingerprint('g', base, '/a'), taskFingerprint('g', ['cmd: npm run build'], '/a'));
});

test('taskFingerprint trims the goal whitespace', () => {
  assert.equal(taskFingerprint(' do it ', [], ''), taskFingerprint('do it', [], ''));
});

// V2: recorded (session -> score) fixtures. CI fails if scoring drifts more
// than 1 point without the fixture snapshot version being bumped/re-recorded.
test('score regression fixtures: recorded session scores drift at most 1 point', () => {
  const fixturePath = new URL('./fixtures/score-regression.json', import.meta.url);
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  assert.equal(fixture.scoringVersion, SCORING_SNAPSHOT);
  assert.ok(fixture.snapshot && typeof fixture.snapshot === 'string');
  assert.ok(Array.isArray(fixture.pairs) && fixture.pairs.length >= 8);
  for (const pair of fixture.pairs) {
    assert.ok(pair.session && typeof pair.session.id === 'string', 'each pair records a session id');
    assert.equal(typeof pair.score, 'number');
  }
  const result = verifyScoreFixtures(fixture);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.checked, fixture.pairs.length);
});

test('score fixtures fail on >1 point drift and on an unbumped scoring snapshot', () => {
  const session = { id: 'drift-probe', suite: [{ name: 'x', pass: true }] };
  const bumped = { scoringVersion: SCORING_SNAPSHOT, tolerance: 1, pairs: [{ session, score: 100 }] };
  assert.equal(verifyScoreFixtures(bumped).ok, true);
  // 1 point drift is inside tolerance, >1 point is a regression.
  assert.equal(verifyScoreFixtures({ ...bumped, pairs: [{ session, score: 99 }] }).ok, true);
  const drift = verifyScoreFixtures({ ...bumped, pairs: [{ session, score: 98.9 }] });
  assert.equal(drift.ok, false);
  assert.equal(drift.error, 'score-drift');
  assert.match(drift.reason, /drifted >1 point/);
  // A scoring algorithm change must bump SCORING_SNAPSHOT + fixture version.
  const stale = verifyScoreFixtures({ ...bumped, scoringVersion: SCORING_SNAPSHOT - 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'snapshot-not-bumped');
});

test('scoreSession supports suite, evidence, metrics and skills session shapes', () => {
  assert.equal(scoreSession({ suite: [{ name: 'a', pass: true }] }).score, 100);
  assert.equal(scoreSession({ suite: [{ name: 'a', pass: true }, { name: 'b', pass: false }] }).score, 0);
  assert.equal(scoreSession({ skills: { expected: ['a', 'b'], used: ['a'] } }).score, 50);
  assert.equal(scoreSession({ metrics: { taskCompletion: 1, toolCalls: { expected: ['a'], used: ['a'] }, arguments: { total: 1, correct: 1 } } }).score, 100);
  assert.throws(() => scoreSession({}), /needs suite, evidence, metrics or skills/);
});
