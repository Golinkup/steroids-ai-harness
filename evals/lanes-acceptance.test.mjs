// lanes-acceptance.test.mjs — the five PERF-SCALE §4 acceptance checks for
// K-slot worker lanes (FREEQUEUE_MAX_ACTIVE), as hermetic node:test cases,
// plus a default/rollback pin (check 6).
//
//   1. No double-claim under a 4-lane race (atomic, distinct, capped).
//   2. Lease: a fresh heartbeat keeps the claim; silence past the TTL
//      recovers it — and only then (starvation vs recovery).
//   3. Per-lane caps: each lane's own WORKER_STATE_DIR counts its calls;
//      no lane exceeds WORKER_MAX_CALLS.
//   4. Crash isolation: a SIGKILLed lane keeps its own stale lock; another
//      lane boots on its own lock, and the dead lane's item returns through
//      lease recovery — never through a stolen worker.lock.
//   5. Ledger integrity: 600 concurrent appends (3 procs x 200), every line
//      parses (no interleaving).
//   6. Default FREEQUEUE_MAX_ACTIVE=3 fills three slots; =1 restores the
//      exact single-slot behavior (the rollback knob).
//
// Deviations from the raw PERF-SCALE cmd: forms, on purpose:
//   * Check 2 as written does not propagate FREEQUEUE_CLAIM_TTL_MS to the
//     later ticks (they fall back to the default TTL, so the "stalled" grep
//     can never fire), and with auto-approve on, the recovering tick
//     repins+re-claims in the same pass — so `stalled` is observed via the
//     queue state with STEROIDS_QUEUE_AUTO_APPROVE=0, and the repin+re-claim
//     path is asserted separately (history events + autoRepins).
//   * Checks 3/4 stub the brain with BRAIN_OPENCODE_BIN=/bin/false (brain.mjs
//     fails closed fast) and set WORKER_SELF_FEED=0 so the real pool is never
//     touched; checks 3/4/6 assert the cap/lock/counter semantics, which are
//     the point of the checks.
//
// Hermetic: every spawn runs with HOME=<mkdtempSync>, so the real
// ~/.local/state/steroids-247/queue.json is never touched. No LLM, no NIM,
// no services. Queue state resolves under $HOME (steroids-queue.mjs STATE).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'bin', 'steroids-queue.mjs');
const WORKER = path.join(REPO, 'bin', 'steroids-worker.mjs');
const HARNESS_DIR = path.join(REPO, 'harness');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'lanes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const queueFile = (home) => path.join(home, '.local/state/steroids-247/queue.json');
const historyFile = (home) => path.join(home, '.local/state/steroids-247/queue-history.jsonl');
const readQueue = (home) => JSON.parse(readFileSync(queueFile(home), 'utf8'));
const item = (home, id) => readQueue(home).items.find((i) => i.id === id);
const historyRows = (home, event) => {
  if (!existsSync(historyFile(home))) return [];
  return readFileSync(historyFile(home), 'utf8').trim().split(/\r?\n/)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && (!event || r.event === event));
};
const baseEnv = (home, extra = {}) => ({
  ...process.env, HOME: home, HARNESS_DIR,
  ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined)),
});

// wave-46 (class A, eval hygiene): auto-rate writes TAP/lock files to the
// FIXED shared dir /tmp/opencode (harness/auto-rate.mjs:52 TAP_DIR) even when
// the spawned worker's HOME is scratch — so fixture task artifacts escape
// into the shared namespace and accumulate across runs. The proper fix is a
// TAP_DIR env knob (proposed in wave46-hygiene-report.md, class B); until it
// lands, this file snapshots the shared namespace at import and deletes
// exactly the files its own run CREATED at exit (pre-existing files — e.g. a
// live worker's — are never touched).
const FIXTURE_IDS = [
  'queue-t-1', 'queue-t-2', 'queue-t-3', 'queue-t-4', 'queue-t-5', 'queue-t-6',
  'queue-l-1', 'queue-c-1', 'queue-c-2', 'queue-x-1',
  'queue-d-1', 'queue-d-2', 'queue-d-3', 'queue-s-1', 'queue-s-2',
];
const TAP_NS = '/tmp/opencode'; // must mirror harness/auto-rate.mjs TAP_DIR
const tapFileFor = (id) => path.join(TAP_NS, `auto-${id.replace(/[^\w.-]+/g, '_')}.tap`);
const lockFileFor = (id) => path.join(TAP_NS, `auto-${id.replace(/[^\w.-]+/g, '_')}.lock`);
const preExistingArtifacts = new Set();
for (const id of FIXTURE_IDS) {
  for (const f of [tapFileFor(id), lockFileFor(id)]) if (existsSync(f)) preExistingArtifacts.add(f);
}
process.on('exit', () => {
  for (const id of FIXTURE_IDS) {
    for (const f of [tapFileFor(id), lockFileFor(id)]) {
      if (!preExistingArtifacts.has(f) && existsSync(f)) {
        try { fs.rmSync(f, { force: true }); } catch { /* best-effort cleanup */ }
      }
    }
  }
});

// One CLI call; returns the parsed tick JSON (last { line on stdout+stderr).
function tick(home, env = {}) {
  const r = spawnSync(process.execPath, [CLI, 'tick'], {
    encoding: 'utf8', timeout: 60000, env: baseEnv(home, env),
  });
  assert.equal(r.status, 0, `tick: ${r.stdout}${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  return JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
}
function add(home, id, checks = 'cmd: true') {
  const r = spawnSync(process.execPath,
    [CLI, 'add', `lane acceptance goal ${id}`, '--checks', checks, '--id', id], {
    encoding: 'utf8', timeout: 30000, env: baseEnv(home),
  });
  assert.equal(r.status, 0, `add ${id}: ${r.stdout}${r.stderr}`);
}
// Fire-and-collect async child (a real concurrent racer, not spawnSync).
// Returns the child handle immediately + a promise that resolves on exit.
function runAsync(args, env) {
  const child = spawn(process.execPath, args, { env: baseEnv(env.__home, env.env), stdio: 'ignore' });
  const done = new Promise((resolve) => child.on('exit', (code) => resolve({ child, code })));
  return { child, done };
}
const waitFor = async (pred, { timeoutMs = 30000, intervalMs = 500, label = 'condition' } = {}) => {
  const start = Date.now();
  for (;;) {
    if (pred()) return true;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    await sleep(intervalMs);
  }
};

// ===========================================================================
// 1. No double-claim under a 4-lane race.
// ===========================================================================
test('1. no double-claim: 4 concurrent ticks at MAX_ACTIVE=2 claim atomically, distinctly, and never above the cap', async (t) => {
  const home = scratch(t);
  for (let i = 1; i <= 6; i++) add(home, `queue-t-${i}`);
  // Two rounds of 4 racers: round 1 may leave a deferred session probe
  // unresolved (racing lanes can target the same pending head), round 2
  // fills the second slot. The cap is enforced under queue.lock in every
  // round, so cumulative claims can never exceed MAX_ACTIVE.
  for (const round of [1, 2]) {
    const kids = [0, 1, 2, 3].map(() => runAsync([CLI, 'tick'],
      { __home: home, env: { FREEQUEUE_MAX_ACTIVE: '2' } }));
    await Promise.all(kids.map((k) => k.done));
  }
  const claimed = historyRows(home, 'claimed');
  const ids = new Set(claimed.map((r) => r.id));
  assert.ok(claimed.length >= 1 && claimed.length <= 2,
    `expected 1..2 claimed events, got ${claimed.length}`);
  assert.equal(ids.size, claimed.length, 'every claimed event is a distinct item');
  for (const r of claimed) {
    assert.match(r.id, /^queue-t-[1-6]$/, `claimed id ${r.id} is not one of the seeded items`);
  }
  const actives = readQueue(home).items.filter((i) => i.status === 'active');
  assert.ok(actives.length <= 2, `never above MAX_ACTIVE (got ${actives.length} actives)`);
  assert.equal(actives.length, claimed.length, 'actives == claimed events (nothing completed or stalled here)');
});

// ===========================================================================
// 2. Lease starvation vs recovery.
// ===========================================================================
test('2. lease: fresh heartbeat keeps the claim; silence past TTL recovers it — and only then', (t) => {
  const TTL = { FREEQUEUE_CLAIM_TTL_MS: '3000' };
  const ledger = (home) => path.join(home, '.harness-completion.jsonl');
  const heartbeat = (home) => fs.appendFileSync(ledger(home),
    `${JSON.stringify({ ts: new Date().toISOString(), taskId: 'queue-l-1', source: 'worker-heartbeat' })}\n`);

  // Phase A: auto-approve OFF so `stalled` is observable as a queue state.
  const dirA = scratch(t);
  add(dirA, 'queue-l-1');
  const ap = spawnSync(process.execPath, [CLI, 'approve', 'queue-l-1', '--auto'],
    { encoding: 'utf8', timeout: 30000, env: baseEnv(dirA) });
  assert.equal(ap.status, 0, `approve: ${ap.stdout}${ap.stderr}`);
  const a1 = tick(dirA, { ...TTL, STEROIDS_QUEUE_AUTO_APPROVE: '0' });
  assert.equal(a1.status, 'claimed');
  assert.equal(item(dirA, 'queue-l-1').status, 'active');
  heartbeat(dirA);
  // A fresh heartbeat inside the TTL: still working, never starved.
  const a2 = tick(dirA, { ...TTL, STEROIDS_QUEUE_AUTO_APPROVE: '0' });
  assert.equal(a2.status, 'working', 'fresh lease must keep the claim');
  assert.equal(item(dirA, 'queue-l-1').status, 'active');
  // Silence past the TTL: recovery fires now — and only now. The lane's
  // worker is gone (no shared worker-state, stale heartbeat), so the item
  // MISSED-parks with a deferred token instead of burning the repin cap
  // (wave-18, LETTA-DEEP #5).
  return sleep(4500).then(() => {
    const a3 = tick(dirA, { ...TTL, STEROIDS_QUEUE_AUTO_APPROVE: '0' });
    assert.equal(a3.status, 'recovered', 'silence past TTL recovers the item');
    assert.deepEqual(a3.ids, ['queue-l-1']);
    const parked = item(dirA, 'queue-l-1');
    assert.equal(parked.status, 'missed');
    assert.equal(parked.autoRepins, undefined, 'no repin burned on a gone worker');
    assert.equal(parked.deferred?.reason, 'missed-park');
    assert.ok(Date.parse(parked.deferred.retryAt) > Date.now(), 'deferred token re-arms in the future');
    assert.ok(historyRows(dirA, 'missed').some((r) => r.id === 'queue-l-1'));
    assert.ok(fs.readFileSync(ledger(dirA), 'utf8').includes('"source":"missed-park"'),
      'the park left a missed-park ledger row');

    // Phase B: auto-approve ON (default). A recorded brain failure (the
    // worker's lastFailures, root cause first) marks a GENUINE task failure:
    // the same silence stalls, then the very next tick auto-repins and
    // re-claims (capped path), FIFO moves on — the repin path is unchanged.
    const dirB = scratch(t);
    add(dirB, 'queue-l-1');
    const b1 = tick(dirB, TTL);
    assert.equal(b1.status, 'claimed');
    heartbeat(dirB);
    const stateDir = path.join(dirB, '.local/state/steroids-247');
    fs.writeFileSync(path.join(stateDir, 'worker-state.json'),
      JSON.stringify({ version: 1, cappedIds: {}, lastFailures: { 'queue-l-1': ['exit 1 — brain step failed'] } }, null, 2));
    return sleep(4500).then(() => {
      const b2 = tick(dirB, TTL);
      assert.equal(b2.status, 'claimed', 'auto-repin then re-claim in the recovering tick');
      const it = item(dirB, 'queue-l-1');
      assert.equal(it.status, 'active');
      assert.equal(it.autoRepins, 1, 'exactly one auto-repin');
      assert.equal(it.approvedBy, 'harness-auto-repin');
      assert.ok(historyRows(dirB, 'stalled').some((r) => r.id === 'queue-l-1'));
      assert.ok(historyRows(dirB, 'repinned').some((r) => r.id === 'queue-l-1'));
      assert.equal(historyRows(dirB, 'missed').length, 0, 'a recorded failure is not a missed run');
    });
  });
});

// ===========================================================================
// 3. Per-lane caps.
// ===========================================================================
test('3. per-lane caps: each lane counts its own calls; neither exceeds WORKER_MAX_CALLS', async (t) => {
  const home = scratch(t);
  // Failing checks keep the items ACTIVE after the (stub-brain) work step:
  // the cap must hold across resume attempts, not just on first claim.
  add(home, 'queue-c-1', 'cmd: false');
  add(home, 'queue-c-2', 'cmd: false');
  const laneEnv = (l) => ({
    __home: home,
    env: {
      WORKER_STATE_DIR: path.join(home, `lane${l}`),
      WORKER_LANE_ID: `lane-c-${l}`,
      WORKER_MAX_CALLS: '1',
      WORKER_POLL_MS: '1000',
      WORKER_SELF_FEED: '0', // hermetic: the real pool is never touched
      FREEQUEUE_MAX_ACTIVE: '2',
      FREEQUEUE_ALLOW_NONTTY: '1',
      BRAIN_OPENCODE_BIN: '/bin/false', // stub brain: fails closed, no LLM
      BRAIN_TIMEOUT_MS: '2000',
    },
  });
  const kids = [0, 1].map((l) => runAsync([WORKER], laneEnv(l)));
  // Always stop the lanes, even if a wait below throws (a leaked worker
  // keeps the test runner's event loop alive forever).
  t.after(async () => {
    for (const k of kids) { try { k.child.kill('SIGKILL'); } catch { /* gone */ } }
    await Promise.allSettled(kids.map((k) => k.done));
  });
  const stateOf = (l) => {
    try { return JSON.parse(readFileSync(path.join(home, `lane${l}`, 'worker-state.json'), 'utf8')); }
    catch { return null; }
  };
  // Both lanes must actually claim+work (cap semantics are only meaningful
  // when a call was made): wait for calls>=1 in both, then stop them.
  await waitFor(() => [0, 1].every((l) => (stateOf(l)?.calls ?? 0) >= 1),
    { timeoutMs: 40000, label: 'both lanes to make their first call' });
  for (const k of kids) k.child.kill('SIGTERM');
  await Promise.all(kids.map((k) => k.done));
  for (const l of [0, 1]) {
    const s = stateOf(l);
    assert.ok(s, `lane${l} state file exists`);
    assert.ok(s.calls <= 1, `lane${l} made ${s.calls} calls, cap is 1`);
    assert.equal(s.calls, 1, `lane${l} made exactly its one allowed call`);
    assert.ok(s.cappedIds && typeof s.cappedIds === 'object', 'lane state carries cap memory');
  }
});

// ===========================================================================
// 4. Crash isolation.
// ===========================================================================
test('4. crash isolation: SIGKILLed lane keeps its own stale lock; lane b boots, and the dead lane\'s item returns via lease recovery', async (t) => {
  const home = scratch(t);
  // Failing checks: the item stays ACTIVE after lane a's work step (a passing
  // item would be marked done before the kill, leaving nothing to recover).
  add(home, 'queue-x-1', 'cmd: false');
  const dirA = path.join(home, 'a');
  const dirB = path.join(home, 'b');
  const workerEnv = (dir, lane) => ({
    __home: home,
    env: {
      WORKER_STATE_DIR: dir,
      WORKER_LANE_ID: lane,
      WORKER_POLL_MS: '1000',
      WORKER_SELF_FEED: '0',
      FREEQUEUE_MAX_ACTIVE: '2',
      FREEQUEUE_CLAIM_TTL_MS: '6000', // short lease: recovery is observable
      BRAIN_OPENCODE_BIN: '/bin/false',
      BRAIN_TIMEOUT_MS: '2000',
    },
  });
  const a = runAsync([WORKER], workerEnv(dirA, 'lane-a'));
  t.after(() => { try { a.child.kill('SIGKILL'); } catch { /* gone */ } });
  // Lane a claims + works (state persisted before the work step).
  await waitFor(() => {
    try { return JSON.parse(readFileSync(path.join(dirA, 'worker-state.json'), 'utf8')).calls >= 1; }
    catch { return false; }
  }, { timeoutMs: 30000, label: 'lane a to claim and work' });
  const aState = JSON.parse(readFileSync(path.join(dirA, 'worker-state.json'), 'utf8'));
  assert.equal(aState.currentTaskId, 'queue-x-1', 'lane a persisted its hold before working');
  const aDone = a.done;
  a.child.kill('SIGKILL'); // uncatchable: no cleanup, no lock release
  await aDone;
  // Lane a's lock survives the SIGKILL (stale-steal is per-lane-dir, so no
  // other lane ever touches it — and lane b never needs to).
  assert.ok(existsSync(path.join(dirA, 'worker.lock')), 'crashed lane keeps its own stale lock');
  // Lane b boots on its OWN state dir and lock.
  const b = runAsync([WORKER], workerEnv(dirB, 'lane-b'));
  t.after(() => { try { b.child.kill('SIGKILL'); } catch { /* gone */ } });
  await waitFor(() => existsSync(path.join(dirB, 'worker.lock')),
    { timeoutMs: 20000, label: 'lane b to acquire its own lock' });
  const lockB = JSON.parse(readFileSync(path.join(dirB, 'worker.lock'), 'utf8'));
  assert.equal(lockB.pid, b.child.pid, 'lane b holds its own lock (not a stolen one)');
  // Lane a's item: no heartbeats past the 6s TTL -> MISSED-parked (the lane
  // worker is gone: no shared worker-state, stale heartbeat) with a deferred
  // token -> re-armed one TTL later -> claimed by lane b (a DIFFERENT lane,
  // different state dir). Recovery is the queue's lease path, never a lock
  // steal, and never a repin burn (wave-18, LETTA-DEEP #5).
  await waitFor(() => item(home, 'queue-x-1')?.claimedBy === 'lane:lane-b',
    { timeoutMs: 40000, label: 'lane b to recover the dead lane\'s item' });
  assert.ok(historyRows(home, 'missed').some((r) => r.id === 'queue-x-1'),
    'the dead lane\'s item went through missed-park recovery');
  assert.equal(historyRows(home, 'repinned').filter((r) => r.id === 'queue-x-1').length, 0,
    'no repin burned on the dead lane');
  assert.equal(item(home, 'queue-x-1').status, 'active');
  assert.ok(existsSync(path.join(dirA, 'worker.lock')), 'lane a\'s stale lock is still untouched');
});

// ===========================================================================
// 5. Ledger integrity under concurrency.
// ===========================================================================
test('5. ledger integrity: 600 concurrent appends (3 procs x 200) — every line parses', async (t) => {
  const home = scratch(t);
  const ledger = path.join(home, 'ledger.jsonl');
  const script = `
    const fs = require("fs");
    const [file, tag, n] = [process.argv[1], process.argv[2], Number(process.argv[3])];
    for (let i = 1; i <= n; i++) {
      fs.appendFileSync(file, JSON.stringify({
        ts: new Date().toISOString(), taskId: "x" + tag, n: i,
        pad: "a".repeat(80),
      }) + "\\n");
    }
  `;
  const kids = [1, 2, 3].map((l) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script, ledger, String(l), '200'], { stdio: 'ignore' });
    child.on('exit', resolve);
  }));
  await Promise.all(kids);
  const lines = readFileSync(ledger, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 600, 'every append landed');
  for (const l of lines) JSON.parse(l); // every line parses: no interleaving
});

// ===========================================================================
// 6. Default = 3 (K-slot); = 1 restores single-slot exactly.
// ===========================================================================
test('6. FREEQUEUE_MAX_ACTIVE defaults to 3 (three slots fill); =1 keeps exactly one active', (t) => {
  const env3 = {}; // default: no env override at all
  delete process.env.FREEQUEUE_MAX_ACTIVE;
  const dir3 = scratch(t);
  for (let i = 1; i <= 3; i++) add(dir3, `queue-d-${i}`);
  const t1 = tick(dir3, env3);
  assert.equal(t1.status, 'claimed');
  const t2 = tick(dir3, env3);
  assert.equal(t2.status, 'claimed', 'second tick fills the second slot');
  const t3 = tick(dir3, env3);
  assert.equal(t3.status, 'claimed', 'third tick fills the third slot (default K=3)');
  const t4 = tick(dir3, env3);
  assert.equal(t4.status, 'busy', 'fourth tick: all three slots held');
  assert.equal(readQueue(dir3).items.filter((i) => i.status === 'active').length, 3);

  const dir1 = scratch(t);
  add(dir1, 'queue-s-1');
  add(dir1, 'queue-s-2');
  const s1 = tick(dir1, { FREEQUEUE_MAX_ACTIVE: '1' });
  assert.equal(s1.status, 'claimed');
  const s2 = tick(dir1, { FREEQUEUE_MAX_ACTIVE: '1' });
  assert.equal(s2.status, 'working', 'single-slot: the active item is reported, never a second claim');
  assert.equal(readQueue(dir1).items.filter((i) => i.status === 'active').length, 1,
    'FREEQUEUE_MAX_ACTIVE=1 keeps exactly one active (rollback knob)');
});