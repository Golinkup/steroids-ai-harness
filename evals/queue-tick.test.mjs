// queue-tick.test.mjs — pure queue-tick decision logic, inline (no DB, no spawns).
// One tick pass over queue items decides, per item, what the runner does next:
//   claimed & still inside the claim TTL (heartbeat alive) -> "working"
//   claimed but expired with no heartbeat                -> "recover" (re-queue)
//   finished items                                        -> "done" (never re-picked)
//   fresh todo items                                      -> "pick"
// The claim window is measured from the last heartbeat, or the claim itself
// when no heartbeat was ever written.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const CLAIM_TTL_MS = 30_000;

const item = (fields) => ({
  id: 'task-a',
  state: 'todo',      // todo | claimed | done
  claimant: null,
  claimedAt: null,    // ms epoch when the claim was taken
  heartbeatAt: null,  // ms epoch of the last heartbeat (null => never beat)
  ...fields,
});

const lastBeatAt = (i) => (i.heartbeatAt !== null ? i.heartbeatAt : i.claimedAt);

// The moment a claim lapses: last activity + TTL. null when never claimed.
const claimExpiry = (i) => {
  const beat = lastBeatAt(i);
  return beat === null ? null : beat + CLAIM_TTL_MS;
};

// A claim is live only while we are strictly before its expiry, and only
// while the item is still in the claimed state.
const claimLive = (i, now) =>
  i.state === 'claimed' && claimExpiry(i) !== null && now < claimExpiry(i);

// The tick: one decision per item, in queue order.
const tick = (queue, now) =>
  queue.map((i) => {
    if (i.state === 'done') return { id: i.id, action: 'done' };
    if (claimLive(i, now)) return { id: i.id, action: 'working' };
    if (i.state === 'claimed') return { id: i.id, action: 'recover' };
    return { id: i.id, action: 'pick' };
  });

const decisions = (queue, now) => tick(queue, now).map((d) => d.action);

test('a claimed item inside the TTL returns working', () => {
  const now = 1_000_000;
  const queue = [item({ state: 'claimed', claimant: 'worker-1', claimedAt: now })];
  assert.deepEqual(decisions(queue, now + 1_000), ['working']);
  // the claim keeps it working right up to the expiry boundary
  assert.equal(claimLive(queue[0], now + CLAIM_TTL_MS - 1), true);
});

test('a heartbeat extends the claim: the worker keeps working past the original expiry', () => {
  const now = 2_000_000;
  const i = item({ state: 'claimed', claimant: 'worker-1', claimedAt: now });
  i.heartbeatAt = now + CLAIM_TTL_MS - 1_000;
  assert.deepEqual(decisions([i], now + CLAIM_TTL_MS), ['working']);
  // the boundary is measured from the heartbeat, not the original claim
  assert.equal(claimLive(i, i.heartbeatAt + CLAIM_TTL_MS - 1), true);
});

test('an expired claim with no heartbeat recovers', () => {
  const now = 3_000_000;
  const queue = [item({ state: 'claimed', claimant: 'worker-1', claimedAt: now })];
  // one ms before expiry: still the claimant's; at expiry: it is nobody's
  assert.equal(claimLive(queue[0], now + CLAIM_TTL_MS - 1), true);
  assert.equal(claimLive(queue[0], now + CLAIM_TTL_MS), false);
  assert.deepEqual(decisions(queue, now + CLAIM_TTL_MS), ['recover']);
});

test('a finished item is done, even when its old claim has lapsed', () => {
  const now = 4_000_000;
  const queue = [
    item({ id: 'task-a', state: 'done', claimant: 'worker-1', claimedAt: now }),
    item({ id: 'task-b', state: 'done', claimant: null, claimedAt: null }),
  ];
  // well past any claim TTL, a finished item must never be recovered or re-picked
  assert.deepEqual(decisions(queue, now + 10 * CLAIM_TTL_MS), ['done', 'done']);
  assert.equal(claimExpiry(queue[0]), now + CLAIM_TTL_MS);
});

test('an unclaimed todo is picked, and a tick covers every state at once', () => {
  const now = 5_000_000;
  const queue = [
    item({ id: 'task-todo', state: 'todo' }),
    item({ id: 'task-live', state: 'claimed', claimant: 'w', claimedAt: now }),
    item({ id: 'task-dead', state: 'claimed', claimant: 'w', claimedAt: now - 2 * CLAIM_TTL_MS }),
    item({ id: 'task-done', state: 'done', claimant: 'w', claimedAt: now }),
  ];
  assert.deepEqual(decisions(queue, now + CLAIM_TTL_MS / 2), [
    'pick',    // never claimed
    'working', // claim still live
    'recover', // claim expired, no heartbeat
    'done',    // finished: terminal, never re-queued
  ]);
  // without any claimed items there is nothing to recover
  assert.deepEqual(decisions([item({ state: 'todo' })], now), ['pick']);
});

test('a claim with a heartbeat but a lapsed expiry still expires', () => {
  const now = 6_000_000;
  const i = item({ state: 'claimed', claimant: 'w', claimedAt: now, heartbeatAt: now });
  // the heartbeat only refreshed the window at the time it was written
  assert.deepEqual(decisions([i], i.heartbeatAt + CLAIM_TTL_MS), ['recover']);
});