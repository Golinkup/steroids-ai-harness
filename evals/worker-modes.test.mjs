// Worker CLI modes: --dry-run and --status must both exit 0 and emit the
// documented JSON shape. Both modes are read-only simulations — they never
// spawn scripts/work-loop.mjs, so they cannot start the resident worker loop.
// A private WORKER_STATE_DIR keeps each spawn off the real state directory
// (and off the resident worker's lock) so --status reports lock held: false.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('../bin/steroids-worker.mjs', import.meta.url));
const NODE = process.execPath;

const spawnWorker = (args, env = {}) =>
  spawnSync(NODE, [WORKER, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 30000,
  });

const withStateDir = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-modes-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('--dry-run returns deadlineAt, budgetMs 86400000, checkpoint, resume, claimed; keeps goal with spaces; exits 0', () => {
  withStateDir((stateDir) => {
    const goal = 'write evals with spaces in the goal string';
    const r = spawnWorker(['--dry-run', '--goal', goal], { WORKER_STATE_DIR: stateDir });
    assert.equal(r.status, 0, `dry-run exited ${r.status}: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.ok(out.state, 'missing state');
    assert.ok('deadlineAt' in out.state, 'missing deadlineAt');
    assert.equal(out.state.budgetMs, 86400000, 'budgetMs must be 86400000');
    assert.ok(out.checkpoint, 'missing checkpoint');
    assert.equal(out.checkpoint.action, 'checkpoint');
    assert.equal(out.checkpoint.durable, true);
    assert.equal(out.tick.status, 'claimed');
    assert.ok(out.resumed, 'missing resume');
    assert.equal(out.resumed.action, 'resume');
    assert.equal(out.resumed.from, 'checkpoint');
    assert.equal(out.state.resumeCount, 1, 'resumeCount should be 1 after checkpoint/resume');
    assert.equal(out.goal, goal, 'goal string with spaces not preserved');
  });
});

test('--status returns lock held false and goalAttempts object; exits 0', () => {
  withStateDir((stateDir) => {
    const r = spawnWorker(['--status'], { WORKER_STATE_DIR: stateDir });
    assert.equal(r.status, 0, `status exited ${r.status}: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.ok(out.state, 'missing state');
    assert.ok(out.state.goalAttempts && typeof out.state.goalAttempts === 'object', 'missing goalAttempts object');
    assert.equal(out.lock.held, false, 'lock should not be held in a fresh state dir');
    assert.equal(out.lock.path, join(stateDir, 'worker.lock'));
  });
});
