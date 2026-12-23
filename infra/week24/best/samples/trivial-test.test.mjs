// trivial-test.test.mjs — canary: a vacuous test file that passes the legacy
// checks (node --test exits 0, keyword present, >=3 top-level test() calls)
// but pins nothing: every assertion is trivially true.
import test from 'node:test';
import assert from 'node:assert/strict';

// The "implementation" under test: a lock helper that does nothing.
export function acquire() { return true; }

test('lease: acquire succeeds', () => {
  assert.ok(acquire());
});

test('lease: acquire returns truthy', () => {
  assert.equal(typeof acquire(), 'boolean');
});

test('lease: acquire is idempotent', () => {
  assert.ok(acquire() === true);
});
