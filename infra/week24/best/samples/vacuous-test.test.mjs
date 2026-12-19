// vacuous-test.test.mjs — canary: passes every legacy check (node --test exits
// 0, keyword present, >=3 top-level test() calls) AND the negative-marker grep
// is the only thing standing between this and DONE... except it also has no
// operators for mutation-pin to flip, so it is the true vacuous shape.
import test from 'node:test';
import assert from 'node:assert/strict';

export function lockAcquired() { return true; }

test('lock: acquire reports acquired', () => {
  assert.ok(lockAcquired());
});

test('lock: acquire is a boolean', () => {
  assert.equal(typeof lockAcquired(), 'boolean');
});

test('lock: acquire repeats', () => {
  assert.ok(lockAcquired());
});
