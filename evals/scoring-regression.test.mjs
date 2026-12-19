import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseProof, proofOf, taskFingerprint } from './harness-score.mjs';
import { readGateCache, describeGate, localGateOpen, localVerdict, vmVerdict } from '../harness/gate-cache.mjs';
import { buildLessons, mineGateFails, recordGateFail, readJsonl } from '../harness/lessons.mjs';
import { loadScoreFixtures, checkScoreFixtures, bumpScoreFixtures, validateFixture, FIXTURE_FILE } from './score-fixtures.mjs';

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

// ===== V2: score regression fixtures (ROADMAP) =====
// The snapshot is the contract: recorded (input -> score) pairs in
// evals/score-fixtures.json. Live scoring that drifts more than the fixture
// tolerance fails here, so a scoring change cannot slip through CI unnoticed.

test('score fixtures: recorded scores match live scoring within tolerance', () => {
  const { fixture, errors } = loadScoreFixtures(FIXTURE_FILE);
  assert.deepEqual(errors, []);
  const report = checkScoreFixtures(fixture);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.drift, [], `scoring drifted from the snapshot: ${JSON.stringify(report.drift, null, 2)}`);
  assert.ok(report.checked >= 10, `expected a meaningful fixture set, got ${report.checked} cases`);
});

test('score fixtures: a drifted score fails the gate without a bumped snapshot', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'score-fixtures.json');
  const { fixture } = loadScoreFixtures(FIXTURE_FILE);
  // What an unannounced scoring change looks like: the snapshot now expects a
  // different number than live scoring produces. The gate must reject it.
  const drifted = structuredClone(fixture);
  drifted.cases[0].score += 5;
  fs.writeFileSync(file, JSON.stringify(drifted, null, 2));
  const report = checkScoreFixtures(loadScoreFixtures(file).fixture);
  assert.equal(report.ok, false);
  assert.equal(report.drift.length, 1);
  assert.equal(report.drift[0].id, drifted.cases[0].id);
  assert.equal(report.drift[0].delta, -5);
});

test('score fixtures: drift tolerance is exactly ">1 point" — 1 passes, 2 fails', () => {
  const { fixture } = loadScoreFixtures(FIXTURE_FILE);
  assert.equal(fixture.tolerance, 1, 'the drift rule is >1 point, so the snapshot tolerance is 1');
  const atLimit = structuredClone(fixture);
  atLimit.cases[0].score += fixture.tolerance; // |delta| == tolerance still passes
  assert.deepEqual(checkScoreFixtures(atLimit).drift, []);
  const overLimit = structuredClone(fixture);
  overLimit.cases[0].score += fixture.tolerance + 1; // > tolerance fails
  assert.equal(checkScoreFixtures(overLimit).drift.length, 1);
});

test('score fixtures: unknown scorer or missing score is an error, not a silent pass', () => {
  const { fixture } = loadScoreFixtures(FIXTURE_FILE);
  const bad = structuredClone(fixture);
  bad.cases[0].fn = 'scoreNope';
  assert.match(validateFixture(bad).join('; '), /unknown fn/);
  const missing = structuredClone(fixture);
  delete missing.cases[1].score;
  assert.match(validateFixture(missing).join('; '), /score must be a number/);
});

test('score fixtures: bump re-records the snapshot deliberately and requires a reason', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'score-fixtures.json');
  fs.copyFileSync(FIXTURE_FILE, file);
  assert.throws(() => bumpScoreFixtures(file, '   '), /reason/);
  const next = bumpScoreFixtures(file, 'deliberate re-record for the test');
  assert.equal(next.version, 2);
  assert.equal(next.bumpReason, 'deliberate re-record for the test');
  assert.ok(Number.isFinite(Date.parse(next.bumpedAt)));
  assert.deepEqual(checkScoreFixtures(next).drift, []);
  assert.deepEqual(loadScoreFixtures(file).errors, [], 'the bumped snapshot must load cleanly');
  // A version > 1 without a reason is rejected: bumps must be deliberate.
  const noReason = structuredClone(loadScoreFixtures(file).fixture);
  delete noReason.bumpReason;
  fs.writeFileSync(file, JSON.stringify(noReason, null, 2));
  assert.match(loadScoreFixtures(file).errors.join('; '), /bumpReason/);
});

test('score fixtures: the CLI check mode exits 1 on a drifted file', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'score-fixtures.json');
  const { fixture } = loadScoreFixtures(FIXTURE_FILE);
  const drifted = structuredClone(fixture);
  drifted.cases[0].score += 5;
  fs.writeFileSync(file, JSON.stringify(drifted, null, 2));
  const runner = path.join(ROOT, 'evals', 'score-fixtures.mjs');
  const result = spawnSync(process.execPath, [runner, '--file', file], {
    cwd: ROOT, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 1, `expected the drift gate to fail: ${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /DRIFT: .*delta -5/);
  const clean = spawnSync(process.execPath, [runner], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
  assert.equal(clean.status, 0, clean.stderr);
  assert.ok(clean.stdout.includes(`${fixture.cases.length} case(s) within tolerance`), clean.stdout);
});
