// watchdog-wave40.test.mjs — hermetic tests for the wave-40 M2/M8 watchdog
// checks: worker-lock age+identity (M8) and parked-items visibility (M2).
// Every case runs `watchdog.mjs --fixtures DIR` — no systemctl, no network,
// no repo state, no live queue/lock writes. Identity fixtures use the test
// process's own {pid,startTicks,bootId} (alive) or bogus/dead ones (dead),
// per scripts/lock-identity.mjs holderLive rules (wave-13b).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTicks, bootId } from '../scripts/lock-identity.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WATCHDOG = join(ROOT, 'scripts', 'watchdog.mjs');
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const STALE = 40 * 60e3; // older than the 30m lock-stale window (2x 15m heartbeat)

const baseFiles = () => ({
  'is-active.txt': 'active\n',
  'nrestarts.txt': '0\n',
  'worker-state.json': JSON.stringify({ deadlineAt: new Date(Date.now() + 3600e3).toISOString(), lastTick: ago(60e3) }),
  'completion-ledger.jsonl': JSON.stringify({ ts: ago(300e3), source: 'auto-rate', score: 100 }) + '\n',
  'feeder-status.json': JSON.stringify({ poolSize: 128, state: { nextIndex: 14 }, next: { id: 'queue-day4-15' } }),
  'brain-health.txt': '200\n',
});

// A pid that cannot exist right now (scanned down from above pid_max).
function deadPid() {
  for (let p = 4194300; p > 1; p -= 1) {
    try { process.kill(p, 0); } catch (e) { if (e.code === 'ESRCH') return p; }
  }
  throw new Error('no dead pid found');
}

const withFix = (files, fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'wdog40-'));
  try {
    for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
    fn(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

const runWatchdog = (dir) => {
  const r = spawnSync(process.execPath, [WATCHDOG, '--fixtures', dir], { encoding: 'utf8', timeout: 30000 });
  assert.ok(r.stdout, `no stdout; stderr: ${r.stderr}`);
  return { status: r.status, v: JSON.parse(r.stdout) };
};

const check = (v, name) => v.checks.find((k) => k.name === name);

// ---- M8: worker-lock age + identity ----------------------------------------

test('watchdog wave-40 M8: fresh worker.lock -> ok, healthy', () => {
  withFix({ ...baseFiles(), 'worker.lock': JSON.stringify({ pid: process.pid, at: Date.now(), startedAt: ago(60e3) }) }, (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 0);
    assert.equal(v.verdict, 'healthy');
    assert.equal(check(v, 'worker-lock').status, 'ok');
    assert.match(check(v, 'worker-lock').detail, /worker\.lock .*alive/);
  });
});

test('watchdog wave-40 M8: absent locks -> skip, healthy', () => {
  withFix(baseFiles(), (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 0);
    assert.equal(v.verdict, 'healthy');
    const c = check(v, 'worker-lock');
    assert.equal(c.status, 'skip');
    assert.match(c.detail, /worker\.lock absent/);
  });
});

test('watchdog wave-40 M8: stale + identity-dead (bogus bootId/startTicks) -> warn, degraded', () => {
  const lock = JSON.stringify({ pid: deadPid(), at: Date.now() - STALE, startTicks: 12345, bootId: '00000000-0000-0000-0000-000000000000' });
  withFix({ ...baseFiles(), 'worker.lock': lock }, (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 1);
    assert.equal(v.verdict, 'degraded');
    const c = check(v, 'worker-lock');
    assert.equal(c.status, 'warn');
    assert.match(c.detail, /STALE/);
    assert.match(c.detail, /dead\/identity-broken/);
  });
});

test('watchdog wave-40 M8: stale + legacy dead pid (no identity fields) -> warn, degraded', () => {
  const lock = JSON.stringify({ pid: deadPid(), at: Date.now() - STALE });
  withFix({ ...baseFiles(), 'worker.lock': lock }, (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 1);
    assert.equal(check(v, 'worker-lock').status, 'warn');
    assert.match(check(v, 'worker-lock').detail, /STALE/);
  });
});

test('watchdog wave-40 M8: stale but identity-alive (live pid, real startTicks+bootId) -> ok', () => {
  const lock = JSON.stringify({ pid: process.pid, at: Date.now() - STALE, startTicks: startTicks(process.pid), bootId: bootId() });
  withFix({ ...baseFiles(), 'worker.lock': lock }, (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 0, `old-but-alive must not degrade: ${JSON.stringify(v.checks)}`);
    assert.equal(v.verdict, 'healthy');
    const c = check(v, 'worker-lock');
    assert.equal(c.status, 'ok');
    assert.match(c.detail, /alive/);
  });
});

test('watchdog wave-40 M8: corrupt worker.lock -> warn, degraded (never a crash)', () => {
  withFix({ ...baseFiles(), 'worker.lock': '{oops' }, (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 1);
    assert.equal(check(v, 'worker-lock').status, 'warn');
    assert.match(check(v, 'worker-lock').detail, /unreadable/);
  });
});

// ---- M2: parked-items visibility -------------------------------------------

test('watchdog wave-40 M2: 1 waiting-human + 1 stalled -> both listed with revive commands', () => {
  const queue = { nextId: 3, items: [
    { id: 'queue-w1', status: 'waiting', waitingSince: ago(7 * 24 * 3600e3), waitingOn: ['prose'], sessionID: 'ses_x' },
    { id: 'queue-s1', status: 'stalled', stalledAt: ago(50 * 3600e3), stallReason: 'no ledger row' },
    { id: 'queue-d1', status: 'done' },
  ] };
  withFix({ ...baseFiles(), 'queue.json': JSON.stringify(queue) }, (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 1);
    assert.equal(v.verdict, 'degraded');
    const c = check(v, 'parked-items');
    assert.equal(c.status, 'warn');
    assert.match(c.detail, /^2 parked/);
    assert.match(c.detail, /queue-w1 waiting 7d revive: node ~\/bin\/steroids-queue\.mjs ack queue-w1/);
    assert.match(c.detail, /queue-s1 stalled 2d2h revive: node ~\/bin\/steroids-queue\.mjs repin queue-s1/);
    assert.doesNotMatch(c.detail, /queue-d1/, 'done items are not parked');
  });
});

test('watchdog wave-40 M2: missed item -> repin revive command', () => {
  const queue = { nextId: 2, items: [
    { id: 'queue-m1', status: 'missed', missedAt: ago(2 * 3600e3), missedReason: 'lease expired' },
  ] };
  withFix({ ...baseFiles(), 'queue.json': JSON.stringify(queue) }, (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 1);
    const c = check(v, 'parked-items');
    assert.equal(c.status, 'warn');
    assert.match(c.detail, /queue-m1 missed 2h revive: node ~\/bin\/steroids-queue\.mjs repin queue-m1/);
  });
});

test('watchdog wave-40 M2: empty queue -> skip line, not a fail', () => {
  withFix({ ...baseFiles(), 'queue.json': JSON.stringify({ nextId: 1, items: [] }) }, (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 0);
    assert.equal(v.verdict, 'healthy');
    const c = check(v, 'parked-items');
    assert.equal(c.status, 'skip');
    assert.match(c.detail, /0 parked of 0 items/);
  });
});

test('watchdog wave-40 M2: no queue fixture -> skip; corrupt queue -> error, degraded', () => {
  withFix(baseFiles(), (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 0);
    assert.equal(check(v, 'parked-items').status, 'skip');
  });
  withFix({ ...baseFiles(), 'queue.json': '{oops' }, (dir) => {
    const { status, v } = runWatchdog(dir);
    assert.equal(status, 1);
    assert.equal(check(v, 'parked-items').status, 'error');
  });
});
