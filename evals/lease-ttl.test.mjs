// Lease/TTL semantics, tested inline (no DB, no mocks of semantics).
// Model: a lease row { claimant, expiresAt } on a resource.
// Live  = exists && now < expiresAt
// Recoverable = no row OR expired (row can be claimed by someone else)
// Heartbeat = re-write row with expiresAt = now + ttl (refreshes expiry)

import { test } from 'node:test';
import assert from 'node:assert/strict';

const TTL = 1000; // ms

const makeLease = () => ({ row: null });

const claim = (lease, claimant, at) => {
  if (lease.row && at < lease.row.expiresAt) return false; // already live
  lease.row = { claimant, expiresAt: at + TTL };
  return true;
};

const heartbeat = (lease, at) => {
  if (!lease.row || at >= lease.row.expiresAt) return false; // nothing live to refresh
  lease.row = { ...lease.row, expiresAt: at + TTL };
  return true;
};

const isLive = (lease, at) => lease.row !== null && at < lease.row.expiresAt;

const recoverable = (lease, at) => !isLive(lease, at);

test('a claim inside TTL is live', () => {
  const t0 = 1000;
  const lease = makeLease();
  assert.equal(claim(lease, 'worker-a', t0), true);
  assert.equal(lease.row.claimant, 'worker-a');
  assert.equal(isLive(lease, t0 + TTL - 1), true);
});

test('a claim past TTL with no heartbeat is recoverable', () => {
  const t0 = 2000;
  const lease = makeLease();
  assert.equal(claim(lease, 'worker-a', t0), true);
  // TTL elapsed, no heartbeat written: lease lapses
  assert.equal(isLive(lease, t0 + TTL), false);
  assert.equal(recoverable(lease, t0 + TTL), true);
  // recoverable means another claimant may take it
  assert.equal(claim(lease, 'worker-b', t0 + TTL), true);
  assert.equal(lease.row.claimant, 'worker-b');
});

test('a heartbeat row refreshes expiry', () => {
  const t0 = 3000;
  const lease = makeLease();
  claim(lease, 'worker-a', t0);
  const heartbeatAt = t0 + TTL - 1;
  assert.equal(heartbeat(lease, heartbeatAt), true);
  // expiry moved out a full TTL from the heartbeat time
  assert.equal(lease.row.expiresAt, heartbeatAt + TTL);
  // still live at the moment the original TTL would have lapsed
  assert.equal(isLive(lease, t0 + TTL), true);
  assert.equal(lease.row.claimant, 'worker-a');
});

test('a fresh claim blocks a second claimant', () => {
  const t0 = 4000;
  const lease = makeLease();
  assert.equal(claim(lease, 'worker-a', t0), true);
  // second claim arrives well inside the TTL
  assert.equal(claim(lease, 'worker-b', t0 + TTL / 4), false);
  assert.equal(lease.row.claimant, 'worker-a');
  assert.equal(isLive(lease, t0 + TTL / 4), true);
});