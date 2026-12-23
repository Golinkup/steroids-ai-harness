// task-fingerprint.test.mjs - pure fingerprint helper, tested inline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export function fingerprint(goal, checks) {
  return createHash('sha256').update(JSON.stringify({ goal, checks })).digest('hex');
}
export const taskFingerprint = fingerprint;

const GOAL = 'build the thing well';
const CHECKS = [
  { id: 'a', run: 'node --test a.mjs' },
  { id: 'b', run: 'node --test b.mjs' },
];

test('fingerprint: identical inputs give identical hashes', () => {
  assert.equal(taskFingerprint(GOAL, CHECKS), taskFingerprint(GOAL, CHECKS.map((c) => ({ ...c }))));
});

test('fingerprint: changing any check changes the hash', () => {
  const base = taskFingerprint(GOAL, CHECKS);
  for (let i = 0; i < CHECKS.length; i++) {
    const mutated = CHECKS.map((c, j) => (j === i ? { ...c, run: c.run + ' --extra' } : { ...c }));
    assert.notEqual(taskFingerprint(GOAL, mutated), base);
  }
  assert.notEqual(taskFingerprint(GOAL, CHECKS.slice(0, 1)), base);
});

test('fingerprint: changing goal word order changes the hash', () => {
  assert.notEqual(taskFingerprint('well build thing the', CHECKS), taskFingerprint(GOAL, CHECKS));
});

test('fingerprint: hash is 64 hex chars', () => {
  const hash = taskFingerprint(GOAL, CHECKS);
  assert.equal(hash.length, 64);
  assert.match(hash, /^[0-9a-f]{64}$/);
});
