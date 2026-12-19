// wave13a-worker-lock-ownership.test.mjs — pins the wave-13a fix (LETTA-DEEP
// #2): the queue-lease heartbeat and the tick loop are gated on worker.lock
// ownership. A lock stolen mid-run (a different-pid lock written over the
// file) must STOP the loser's ledger heartbeats and exit it non-zero — not
// keep feeding a lease the thief may have inherited (split-brain).
// METHOD: the resident worker runs for real with HOME + WORKER_STATE_DIR in a
// mkdtemp dir. A seeded active queue item + seeded worker hold make every tick
// end in a harmless "tick error" (missing task file; throws before any spawn),
// so the hold survives and the 1s heartbeat interval keeps journaling
// worker-heartbeat rows. No LLM, no services; WORKER_SELF_FEED=0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('../bin/steroids-worker.mjs', import.meta.url));
const SRC = fs.readFileSync(WORKER, 'utf8');
const deadPid = () => { for (let p = 2; ; p += 1) { try { process.kill(p, 0); } catch (e) { if (e.code === 'ESRCH') return p; } } };
// Column-0 brace extraction (repo convention): marker .. first "\n}" after it.
const block = (marker) => {
  const i = SRC.indexOf(marker);
  assert.notEqual(i, -1, `${marker} missing — was it refactored/renamed?`);
  return SRC.slice(i, SRC.indexOf('\n}', i) + 2);
};

test('STRUCTURAL: heartbeat interval, tick loop and lock refresh all re-validate ownership', () => {
  assert.match(SRC, /if \(!ownsLock\(\)\) \{ lockedOut\("heartbeat-interval"\); return; \}/);
  assert.match(SRC, /if \(!ownsLock\(\)\) lockedOut\("tick-loop"\)/);
  assert.match(SRC, /if \(!heartbeat\(\)\) lockedOut\("lock-heartbeat"\)/);
  assert.match(SRC, /function heartbeat\(\) \{\s*\n\s*if \(!ownsLock\(\)\) return false;/);
});

test('UNIT: ownsLock() survives its own `at` refresh, rejects a stolen identity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wave13a-unit-'));
  try {
    const lock = join(dir, 'worker.lock');
    const { ownsLock, claim } = new Function('fs', 'LOCK',
      `${block('function readLock()')}\n${block('function lockIdentity(h)')}\nlet MY_IDENTITY = null;\n${block('function ownsLock()')}\nreturn { ownsLock, claim: () => { MY_IDENTITY = lockIdentity(JSON.parse(fs.readFileSync(LOCK, 'utf8'))); } };`)(fs, lock);
    const mine = { pid: process.pid, at: Date.now(), startedAt: 'S1' };
    writeFileSync(lock, JSON.stringify(mine));
    claim();
    assert.equal(ownsLock(), true);
    writeFileSync(lock, JSON.stringify({ ...mine, at: Date.now() + 5000 })); // own refresh: new `at`, same identity
    assert.equal(ownsLock(), true, 'the `at`-only refresh must not lock the owner out');
    writeFileSync(lock, JSON.stringify({ pid: deadPid(), at: Date.now(), startedAt: 'S1' }));
    assert.equal(ownsLock(), false, 'stolen pid');
    writeFileSync(lock, JSON.stringify({ ...mine, startedAt: 'S2' }));
    assert.equal(ownsLock(), false, 'same pid, foreign startedAt (recycled/impersonated holder)');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('BEHAVIOR: stealing worker.lock mid-run stops the heartbeats and exits non-zero', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wave13a-lock-'));
  const state = join(dir, '.local/state/steroids-247');
  fs.mkdirSync(state, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(state, 'queue.json'), JSON.stringify({ nextId: 2, items: [
    { id: 'w13-x', status: 'active', goal: 'g', checks: ['true'], sessionID: 'ses_w13', fingerprint: 'fp1', startedAt: now, claimedAt: now }] }));
  writeFileSync(join(state, 'worker-state.json'), JSON.stringify({ version: 1, startedAt: now,
    deadlineAt: new Date(Date.now() + 3600000).toISOString(), budgetMs: 3600000,
    currentTaskId: 'w13-x', currentSessionID: 'ses_w13', currentFingerprint: 'fp1', resumePending: true }));
  const ledger = join(dir, '.harness-completion.jsonl');
  const hbRows = () => (fs.existsSync(ledger) ? readFileSync(ledger, 'utf8') : '')
    .split('\n').filter((l) => l.includes('"worker-heartbeat"'));
  const child = spawn(process.execPath, [WORKER], { env: { ...process.env, HOME: dir, WORKER_STATE_DIR: state,
    WORKER_POLL_MS: '10000', FREEQUEUE_CLAIM_TTL_MS: '3000', // HEARTBEAT_MS = max(1000, TTL/3) = 1000
    WORKER_SELF_FEED: '0', STEROIDS_QUEUE_AUTO_APPROVE: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.resume();
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* already exited */ } });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const waitHb = Date.now() + 8000;
  while (hbRows().length < 2 && Date.now() < waitHb) await new Promise((r) => setTimeout(r, 100));
  assert.ok(hbRows().length >= 2, `worker never heartbeated its hold; stdout tail: ${out.slice(-400)}`);
  const stolenAt = Date.now();
  const thief = deadPid();
  writeFileSync(join(state, 'worker.lock'), JSON.stringify({ pid: thief, at: Date.now(), startedAt: new Date().toISOString() }));
  const timeout = new Promise((r) => { const h = setTimeout(() => r('TIMEOUT'), 7000); h.unref?.(); });
  const code = await Promise.race([new Promise((r) => child.on('close', r)), timeout]);
  assert.equal(code, 1, `stolen lock must exit non-zero (fail-closed), got ${code}; stdout tail: ${out.slice(-400)}`);
  assert.match(out, /"event":\s*"locked-out"/, 'a locked-out event must be journaled');
  const after = hbRows().filter((l) => Date.parse(JSON.parse(l).ts) > stolenAt + 600);
  assert.deepEqual(after, [], `heartbeats continued after the lock was stolen: ${after}`);
  assert.equal(JSON.parse(readFileSync(join(state, 'worker.lock'), 'utf8')).pid, thief, 'the thief keeps the lock');
});