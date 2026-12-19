// Hermetic tests for process-identity locking (wave-13b, LETTA-DEEP #1).
//
//   pid alone is not identity: a reused pid makes a stale lock look alive
//   (dead worker holds the lock forever) or a live lock look stealable.
//   Locks carry { pid, startTicks, bootId }; acquire/heartbeat/release must
//   validate all three. No services, no network, no LLM: only this process's
//   own /proc entry and temp-dir lock files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquire, heartbeat, release } from '../scripts/runner-lock.mjs';
import { identity, startTicks, bootId } from '../scripts/lock-identity.mjs';

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'lockid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, '.runner-lock');
}

const ME = process.pid;
const OTHER = 999999; // never a real holder; isAlive is injected

test('identity: this process has a readable { pid, startTicks, bootId }', () => {
  const id = identity(ME);
  assert.ok(id, 'identity() must read this process');
  assert.equal(id.pid, ME);
  assert.ok(Number.isInteger(startTicks(ME)));
  assert.ok(bootId());
});

test('lock with an alive pid but wrong startTicks is treated stale (PID reuse)', (t) => {
  const lock = scratch(t);
  const now = Date.now();
  writeFileSync(lock, JSON.stringify({ pid: ME, at: now, startTicks: startTicks(ME) + 4242, bootId: bootId() }));
  const got = acquire(lock, { pid: OTHER, now, isAlive: () => true }); // pid "alive"
  assert.equal(got.held, true); // ...but identity mismatch => stale => takeover
  const reap = JSON.parse(readFileSync(`${lock}.reaped`, 'utf8')); // marker retained
  assert.equal(reap.prev.startTicks, startTicks(ME) + 4242);
});

test('lock with correct identity is not stealable', (t) => {
  const lock = scratch(t);
  const now = Date.now();
  writeFileSync(lock, JSON.stringify({ pid: ME, at: now, ...identity(ME) }));
  const got = acquire(lock, { pid: OTHER, now, isAlive: () => true });
  assert.equal(got.held, false);
  assert.equal(got.holder.pid, ME);
});

test('a changed boot_id invalidates the lock (reboot)', (t) => {
  const lock = scratch(t);
  const now = Date.now();
  // Correct ticks, but recorded under a different boot: post-reboot, stale.
  writeFileSync(lock, JSON.stringify({ pid: ME, at: now, startTicks: startTicks(ME), bootId: 'rebooted-away' }));
  assert.equal(acquire(lock, { pid: OTHER, now, isAlive: () => true }).held, true);
});

test('heartbeat/release consume the same identity (W13a gate)', (t) => {
  const lock = scratch(t);
  const now = Date.now();
  writeFileSync(lock, JSON.stringify({ pid: ME, at: now, ...identity(ME) }));
  assert.equal(heartbeat(lock, ME, now + 1000), true); // real identity renews
  writeFileSync(lock, JSON.stringify({ pid: ME, at: now, startTicks: startTicks(ME) + 1, bootId: bootId() }));
  assert.equal(heartbeat(lock, ME, now + 2000), false); // reused pid cannot renew
  assert.equal(release(lock, ME), false);
  assert.ok(existsSync(lock));
});
