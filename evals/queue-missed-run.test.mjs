// wave-18 (LETTA-DEEP finding #5): the MISSED-RUN state, hermetically.
//
// An expired claim whose worker is gone (no fresh heartbeat AND no recorded
// brain failure, or a capped release the worker will not re-adopt) parks as
// MISSED — terminal for this window — with a source=missed-park ledger row and
// a deferred retry token, instead of burning MAX_AUTO_REPINS on a process that
// is not coming back (the lease-burn treadmill). The three-way distinction:
//   dead-worker-mid-claim  -> missed + deferred token (this file, tests 1/6)
//   live-worker-slow-claim -> fresh heartbeat => untouched (test 2)
//   genuine task failure   -> recorded lastFailures => stall->repin unchanged (test 3)
// Plus: cappedIds release parks missed even with failures recorded (test 4),
// the token re-claims when due and stays missed while future (test 5), and
// double-park is idempotent (test 6).
//
// Everything runs with HOME=<mkdtempSync> so the real
// ~/.local/state/steroids-247/queue.json is never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'bin', 'steroids-queue.mjs');
const OLD = '2026-01-01T00:00:00.000Z';
const TTL_MS = 45 * 60 * 1000; // pinned: ambient env must not shift the window

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qmiss-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seed(dir, items, workerState = null) {
  const state = path.join(dir, '.local/state/steroids-247');
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, 'queue.json'), `${JSON.stringify({ nextId: items.length + 1, items }, null, 2)}\n`);
  if (workerState) writeFileSync(path.join(state, 'worker-state.json'), `${JSON.stringify(workerState, null, 2)}\n`);
}

function spawn(dir, args, env = {}) {
  const childEnv = { ...process.env, HOME: dir, HARNESS_DIR: path.join(REPO, 'harness'),
    FREEQUEUE_CLAIM_TTL_MS: String(TTL_MS), STEROIDS_QUEUE_DONE_INIT: '0', ...env };
  for (const k of ['FREEQUEUE_ALLOW_NONTTY', 'STEROIDS_QUEUE_AUTO_APPROVE',
    'FREEQUEUE_MISSED_RETRY_MS', 'FREEQUEUE_HEARTBEAT_GRACE_MS']) delete childEnv[k];
  if (env.FREEQUEUE_ALLOW_NONTTY) childEnv.FREEQUEUE_ALLOW_NONTTY = env.FREEQUEUE_ALLOW_NONTTY;
  if (env.STEROIDS_QUEUE_AUTO_APPROVE !== undefined) childEnv.STEROIDS_QUEUE_AUTO_APPROVE = env.STEROIDS_QUEUE_AUTO_APPROVE;
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, env: childEnv });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const readQueue = (dir) => JSON.parse(readFileSync(path.join(dir, '.local/state/steroids-247/queue.json'), 'utf8'));
const item = (dir, id) => readQueue(dir).items.find((i) => i.id === id);
const ledgerRows = (dir) => {
  const f = path.join(dir, '.harness-completion.jsonl');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
};
const missedRows = (dir) => ledgerRows(dir).filter((x) => x.source === 'missed-park');
function history(dir, event, id) {
  const file = path.join(dir, '.local/state/steroids-247/queue-history.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split(/\r?\n/).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean).filter((r) => r.event === event && r.id === id);
}
const envelope = (out) => JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();
const seedLedger = (dir, rows) => writeFileSync(path.join(dir, '.harness-completion.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

// An item claimed long ago whose worker left no trace behind it.
const ACTIVE_DEAD = {
  id: 'queue-1',
  goal: 'Fix the flaky login test',
  checks: ['cmd: true'],
  workdir: null,
  status: 'active',
  sessionID: 'ses_queue_queue-1',
  claimedAt: OLD,
  startedAt: OLD,
  createdAt: OLD,
  approvedAt: OLD,
  fingerprint: 'deadbeef',
};

test('dead worker mid-claim: expired lease parks MISSED with a deferred token, no repin burn', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(ACTIVE_DEAD)]);
  // A stale heartbeat (2h old) plus a stale rating row: both older than the
  // grace window, so the claim still counts as gone. No worker-state file.
  seedLedger(dir, [
    { ts: isoAgo(2 * 3600 * 1000), taskId: 'queue-1', sessionID: 'ses_queue_queue-1', source: 'worker-heartbeat', pid: 4242 },
    { ts: isoAgo(3 * 3600 * 1000), taskId: 'queue-1', source: 'auto-rate', score: 40 },
  ]);

  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'missed');
  assert.equal(after.autoRepins, undefined, 'no repin was burned');
  assert.ok(after.missedAt, 'missedAt stamped');
  const tok = after.deferred;
  assert.equal(tok.reason, 'missed-park');
  const due = Date.parse(tok.retryAt);
  assert.ok(due > Date.now() + TTL_MS - 60000 && due < Date.now() + TTL_MS + 60000,
    'retryAt = now + one claim TTL');

  const rows = missedRows(dir);
  assert.equal(rows.length, 1, 'exactly one missed-park ledger row');
  assert.equal(rows[0].taskId, 'queue-1');
  assert.equal(rows[0].sessionID, 'ses_queue_queue-1');
  assert.equal(rows[0].retryAt, tok.retryAt, 'ledger row carries the same token');
  assert.equal(history(dir, 'missed', 'queue-1').length, 1);
  assert.equal(history(dir, 'repinned', 'queue-1').length, 0, 'repin path untouched');
  assert.deepEqual(envelope(r.out).ids, ['queue-1'], 'recovered envelope reports the parked id');
});

test('live worker slow claim: a fresh heartbeat leaves the item untouched', (t) => {
  const dir = scratch(t);
  // Claim clock is 3h old, but the heartbeat is one minute old: the worker is
  // alive (its brain step is just slower than the claim age suggests).
  // Liveness comes from the heartbeat, not the claim clock.
  seed(dir, [{ ...structuredClone(ACTIVE_DEAD), claimedAt: isoAgo(3 * 3600 * 1000) }]);
  seedLedger(dir, [{ ts: isoAgo(60 * 1000), taskId: 'queue-1', sessionID: 'ses_queue_queue-1', source: 'worker-heartbeat', pid: 4242 }]);

  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'active', 'untouched: still the active claim');
  assert.equal(after.missedAt, undefined);
  assert.equal(after.deferred, undefined);
  assert.equal(missedRows(dir).length, 0);
  assert.equal(history(dir, 'missed', 'queue-1').length, 0);
  assert.equal(history(dir, 'stalled', 'queue-1').length, 0);
});

test('genuine task failure: a recorded brain failure keeps the stall->repin path', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(ACTIVE_DEAD)], {
    version: 1,
    cappedIds: {},
    lastFailures: { 'queue-1': ['exit 1 — brain step failed', 'check 2 failed'] },
  });

  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'active', 'repinned then claimed in the same tick');
  assert.equal(after.autoRepins, 1);
  assert.equal(after.approvedBy, 'harness-auto-repin');
  assert.equal(history(dir, 'repinned', 'queue-1')[0].by, 'harness-auto-repin');
  assert.equal(history(dir, 'missed', 'queue-1').length, 0, 'not parked missed');
  assert.equal(missedRows(dir).length, 0);
  assert.equal(envelope(r.out).status, 'claimed');
});

test('capped release: a released item whose lease expires parks missed, not repin-burn', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(ACTIVE_DEAD)], {
    version: 1,
    // The worker capped this item (calls/cost ceiling) and released it. Even
    // though lastFailures has entries, the worker will not re-adopt it until
    // its next window — a repin would only burn the cap budget.
    cappedIds: { 'queue-1': 'calls' },
    lastFailures: { 'queue-1': ['exit 1 — earlier attempt failed'] },
  });

  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'missed');
  assert.equal(after.autoRepins, undefined);
  assert.equal(history(dir, 'repinned', 'queue-1').length, 0);
  assert.equal(missedRows(dir).length, 1);
});

test('deferred token: re-claims when the retry window is due; stays missed while future', (t) => {
  const missed = {
    ...structuredClone(ACTIVE_DEAD),
    status: 'missed',
    missedAt: isoAgo(2 * 3600 * 1000),
    missedReason: 'lease expired: no worker heartbeat within grace, no brain failure recorded',
    deferred: { reason: 'missed-park', at: isoAgo(2 * 3600 * 1000), retryAt: isoAgo(60 * 1000) },
  };
  const dir = scratch(t);
  seed(dir, [structuredClone(missed)]);

  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'active', 'due token re-claimed in the same tick');
  assert.ok(Date.parse(after.claimedAt) > Date.now() - 60000, 'fresh claim');
  assert.ok(after.rearmedAt, 'rearm stamped');
  assert.equal(after.deferred.reason, 'missed-park', 'token kept for audit');
  assert.equal(after.autoRepins, undefined, 're-claim is not a repin');
  assert.equal(history(dir, 'rearmed', 'queue-1').length, 1);

  // Not due: stays missed (terminal for this window).
  const dir2 = scratch(t);
  seed(dir2, [{ ...structuredClone(missed),
    deferred: { ...missed.deferred, retryAt: new Date(Date.now() + TTL_MS).toISOString() } }]);
  const r2 = spawn(dir2, ['tick']);
  assert.equal(r2.status, 0, r2.out);
  assert.equal(item(dir2, 'queue-1').status, 'missed', 'future retryAt: stays missed');
});

test('double park is idempotent: one ledger row, one event, no re-park churn', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(ACTIVE_DEAD)]);
  const r1 = spawn(dir, ['tick']);
  assert.equal(r1.status, 0, r1.out);
  assert.equal(item(dir, 'queue-1').status, 'missed');

  const r2 = spawn(dir, ['tick']);
  assert.equal(r2.status, 0, r2.out);
  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'missed', 'still missed');
  assert.equal(missedRows(dir).length, 1, 'no second ledger row');
  assert.equal(history(dir, 'missed', 'queue-1').length, 1, 'no second event');
  assert.equal(after.autoRepins, undefined, 'still no repin burn');
});