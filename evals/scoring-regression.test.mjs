import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseProof, proofOf } from './harness-score.mjs';
import { readGateCache, describeGate, localGateOpen } from '../harness/gate-cache.mjs';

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
