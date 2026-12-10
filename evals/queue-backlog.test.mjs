// The self-feeding queue, as regression tests.
//
//   Finishing a task queues the next one.
//
// Covers scripts/queue-backlog.mjs (where the next task comes from) and
// scripts/runner-lock.mjs (one runner owns the queue at a time).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueueNext, listBacklog } from '../scripts/queue-backlog.mjs';
import { acquire, heartbeat, release, DEFAULT_MAX_AGE_MS } from '../scripts/runner-lock.mjs';
import { loadStatus, saveStatus, transition, TODO, IN_PROGRESS, DONE } from '../scripts/queue-state.mjs';

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'qbacklog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// A minimal task spec. `where` is '' for the queue itself, 'backlog' for the
// backlog.
function spec(queueDir, where, name, { contract = true } = {}) {
  const dir = join(queueDir, where, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'task.md'), `# Task: ${name}\n`);
  if (contract) writeFileSync(join(dir, 'steroids.contract.json'), '{}');
  return dir;
}

test('finishing a task queues the next one: every verifier_pass pulls the next backlog task in', (t) => {
  const queueDir = join(scratch(t), 'queue');
  spec(queueDir, '', '01-a');
  spec(queueDir, 'backlog', '02-b');
  spec(queueDir, 'backlog', '03-c');
  const queuedAfterEach = [];
  for (const name of ['01-a', '02-b', '03-c']) {
    const dir = join(queueDir, name);
    saveStatus(dir, transition(loadStatus(dir), { type: 'pickup' }));
    assert.equal(loadStatus(dir).status, IN_PROGRESS);
    saveStatus(dir, transition(loadStatus(dir), { type: 'verifier_pass' }));
    assert.equal(loadStatus(dir).status, DONE);
    const next = enqueueNext(queueDir, `after ${name} passed`);
    queuedAfterEach.push(next?.id ?? null);
    if (next) {
      const fresh = loadStatus(join(queueDir, next.id));
      assert.equal(fresh.status, TODO); // a fresh todo, never pre-done
      assert.equal(fresh.attempts, 0);
    }
  }
  assert.deepEqual(queuedAfterEach, ['02-b', '03-c', null]); // the last pass has nothing left to queue
  assert.deepEqual(listBacklog(queueDir), []);
});

test('an empty backlog leaves the queue alone', (t) => {
  const queueDir = join(scratch(t), 'queue');
  spec(queueDir, '', '01-a');
  assert.equal(enqueueNext(queueDir, 'after 01-a passed'), null);
  assert.equal(existsSync(join(queueDir, '01-a', 'status.json')), false);
});

test('a backlog task missing its contract throws and does not enter the queue', (t) => {
  const queueDir = join(scratch(t), 'queue');
  spec(queueDir, 'backlog', '02-bad', { contract: false });
  assert.throws(() => enqueueNext(queueDir, 'r'), /missing steroids\.contract\.json/);
  assert.equal(existsSync(join(queueDir, '02-bad')), false);
  assert.deepEqual(listBacklog(queueDir), ['02-bad']); // still where it was
});

test('a backlog task whose name is already taken in the queue throws', (t) => {
  const queueDir = join(scratch(t), 'queue');
  spec(queueDir, '', '01-a');
  spec(queueDir, 'backlog', '01-a');
  assert.throws(() => enqueueNext(queueDir, 'r'), /already has a task named 01-a/);
  assert.ok(existsSync(join(queueDir, 'backlog', '01-a')));
});

test('a live lock is respected: a second runner defers', (t) => {
  const lock = join(scratch(t), '.runner-lock');
  const now = Date.now();
  assert.equal(acquire(lock, { pid: 1, now, isAlive: () => true }).held, true);
  const second = acquire(lock, { pid: 2, now, isAlive: () => true });
  assert.equal(second.held, false);
  assert.equal(second.holder.pid, 1);
});

test('a stale lock is taken over: holder gone, silent too long, or malformed', (t) => {
  const lock = join(scratch(t), '.runner-lock');
  const now = Date.now();
  writeFileSync(lock, JSON.stringify({ pid: 1, at: now }));
  assert.equal(acquire(lock, { pid: 2, now, isAlive: () => false }).held, true); // holder is gone
  writeFileSync(lock, JSON.stringify({ pid: 7, at: now - DEFAULT_MAX_AGE_MS - 1000 }));
  assert.equal(acquire(lock, { pid: 2, now, isAlive: () => true }).held, true); // silent past the max age
  writeFileSync(lock, 'not json');
  assert.equal(acquire(lock, { pid: 3, now, isAlive: () => true }).held, true); // malformed
});

test('only the holder heartbeats and releases', (t) => {
  const lock = join(scratch(t), '.runner-lock');
  const now = Date.now();
  assert.equal(acquire(lock, { pid: 1, now, isAlive: () => true }).held, true);
  assert.equal(heartbeat(lock, 2, now + 1000), false);
  assert.equal(release(lock, 2), false);
  assert.ok(existsSync(lock));
  assert.equal(heartbeat(lock, 1, now + 1000), true);
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).at, now + 1000);
  assert.equal(release(lock, 1), true);
  assert.equal(existsSync(lock), false);
});
