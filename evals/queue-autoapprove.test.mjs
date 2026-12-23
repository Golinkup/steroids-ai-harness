// Harness auto-approve/pin, hermetically.
//
//   Owner directive (2026-12-13): the harness itself does the
//   sha256(goal + checks + workdir + policy) approve/pin and drives the
//   queue to done — no human TTY. `tick`/`serve` auto-approve proposed
//   items and auto-repin stalled ones (capped); `approve --auto` is the
//   deliberate one-item harness path. The plain TTY approve stays guarded,
//   and STEROIDS_QUEUE_AUTO_APPROVE=0 restores the human-only path.
//
// Everything runs with HOME=<mkdtempSync> so the real
// ~/.local/state/steroids-247/queue.json is never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskFingerprint, taskPolicy } from './harness-score.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'bin', 'steroids-queue.mjs');
const OLD = '2026-01-01T00:00:00.000Z';

// wave-46 (class C, eval hygiene): this file used to snapshot the LIVE
// ~/.local/state/steroids-247/queue.json at import time and compare it in the
// guard test below. The resident worker legitimately rewrites that file on
// state transitions, so the comparison raced a live service (red-team
// wave-46): a green suite proved nothing about the tests, and a live queue
// mutation during the run failed it spuriously. The guard is now
// structural + fixture-backed (see the guard test): the live file is never
// read, so the suite is hermetic with or without a worker running.

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qauto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seed(dir, items) {
  const state = path.join(dir, '.local/state/steroids-247');
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, 'queue.json'), `${JSON.stringify({ nextId: items.length + 1, items }, null, 2)}\n`);
}

function spawn(dir, args, env = {}) {
  const childEnv = { ...process.env, HOME: dir, HARNESS_DIR: path.join(REPO, 'harness'), ...env };
  // A test opts in to the non-TTY hatch only when it says so.
  delete childEnv.FREEQUEUE_ALLOW_NONTTY;
  if (env.FREEQUEUE_ALLOW_NONTTY) childEnv.FREEQUEUE_ALLOW_NONTTY = env.FREEQUEUE_ALLOW_NONTTY;
  if (env.STEROIDS_QUEUE_AUTO_APPROVE === undefined) delete childEnv.STEROIDS_QUEUE_AUTO_APPROVE;
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, env: childEnv });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const readQueue = (dir) => JSON.parse(readFileSync(path.join(dir, '.local/state/steroids-247/queue.json'), 'utf8'));
const item = (dir, id) => readQueue(dir).items.find((i) => i.id === id);

function history(dir, event, id) {
  const file = path.join(dir, '.local/state/steroids-247/queue-history.jsonl');
  if (!existsSync(file)) return null;
  const rows = readFileSync(file, 'utf8').trim().split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return rows.filter((r) => r.event === event && r.id === id).pop() ?? null;
}

const PROPOSED = {
  id: 'queue-1',
  goal: 'Fix the flaky login test',
  checks: ['cmd: true', 'cmd: node --version'],
  workdir: '/tmp/workdir-a',
  threshold: 100,
  parityThreshold: 95,
  requireEvidence: false,
  requireParity: false,
  status: 'proposed',
  createdAt: OLD,
};
const expectedFp = (it) => taskFingerprint(it.goal, it.checks, { workdir: it.workdir, ...taskPolicy(it) });

test('tick auto-approves a proposed item (policy fingerprint), claims it FIFO, and pins task file + sidecar', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PROPOSED)]);

  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const envelope = JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1));
  assert.equal(envelope.status, 'claimed', r.out);
  assert.equal(envelope.id, 'queue-1');

  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'active');
  assert.equal(after.approvedBy, 'harness-auto');
  assert.equal(after.fingerprint, expectedFp(after), 'fingerprint = sha256(goal+checks+workdir+policy)');
  assert.ok(Date.parse(after.approvedAt) > Date.now() - 60 * 1000, 'approvedAt is fresh');

  const evt = history(dir, 'approved', 'queue-1');
  assert.ok(evt, 'history has the approved event');
  assert.equal(evt.by, 'harness-auto');

  const taskFile = path.join(dir, 'HARNESS-TASKS', `${after.sessionID}.json`);
  assert.ok(existsSync(taskFile), 'pin() wrote the task file under the scratch HOME');
  assert.equal(JSON.parse(readFileSync(taskFile, 'utf8')).fingerprint, after.fingerprint);
  const sidecar = JSON.parse(readFileSync(`${taskFile}.pin`, 'utf8'));
  assert.equal(sidecar.fingerprint, after.fingerprint, 'pin sidecar carries the same fingerprint');
});

test('STEROIDS_QUEUE_AUTO_APPROVE=0 restores the human-only path: tick leaves proposed untouched', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PROPOSED)]);

  const r = spawn(dir, ['tick'], { STEROIDS_QUEUE_AUTO_APPROVE: '0' });
  assert.equal(r.status, 0, r.out);
  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'proposed');
  assert.equal(after.fingerprint, undefined);
  assert.equal(history(dir, 'approved', 'queue-1'), null);
});

test('tick auto-repins a stalled item once and claims it; at the cap it stays stalled', (t) => {
  const stalled = {
    ...structuredClone(PROPOSED),
    status: 'stalled',
    sessionID: 'ses_queue_queue-1',
    claimedAt: OLD,
    startedAt: OLD,
    fingerprint: 'staleHex0000000000000000000000000000000000000000000000000000000000',
    approvedAt: OLD,
  };

  const dir = scratch(t);
  seed(dir, [structuredClone(stalled)]);
  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'active', 'auto-repinned then claimed in the same tick');
  assert.equal(after.approvedBy, 'harness-auto-repin');
  assert.equal(after.autoRepins, 1);
  assert.equal(after.fingerprint, expectedFp(after));
  assert.equal(history(dir, 'repinned', 'queue-1')?.by, 'harness-auto-repin');

  const dir2 = scratch(t);
  seed(dir2, [{ ...structuredClone(stalled), autoRepins: 3 }]);
  const r2 = spawn(dir2, ['tick']);
  assert.equal(r2.status, 0, r2.out);
  const capped = item(dir2, 'queue-1');
  assert.equal(capped.status, 'stalled', 'cap reached: left stalled for a human');
  assert.equal(capped.autoRepins, 3);
});

test('approve --auto works without a TTY and stamps approvedBy; plain approve still refuses non-TTY', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PROPOSED)]);

  const refused = spawn(dir, ['approve', 'queue-1']);
  assert.equal(refused.status, 1, refused.out);
  assert.match(refused.out, /requires an interactive TTY/);
  assert.equal(item(dir, 'queue-1').status, 'proposed', 'refusal mutated nothing');

  const r = spawn(dir, ['approve', 'queue-1', '--auto']);
  assert.equal(r.status, 0, r.out);
  const after = item(dir, 'queue-1');
  assert.equal(after.status, 'pending');
  assert.equal(after.approvedBy, 'harness-auto');
  assert.equal(after.fingerprint, expectedFp(after));
  const envelope = JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1));
  assert.equal(envelope.approvedBy, 'harness-auto');
});

test('pin writes+locks steroids.contract.json from runnable checks into a real workdir', (t) => {
  const dir = scratch(t);
  const work = mkdtempSync(path.join(tmpdir(), 'qwork-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const it = structuredClone(PROPOSED);
  it.workdir = work;
  seed(dir, [it]);
  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const contract = JSON.parse(readFileSync(path.join(work, 'steroids.contract.json'), 'utf8'));
  assert.equal(contract.goal, it.goal);
  assert.deepEqual(contract.checks.map((c) => c.run), ['true', 'node --version']);
  assert.equal(contract.limits.max_blocks, 12);
  assert.ok(existsSync(path.join(dir, '.steroids', 'locks')), 'contract lock written under HOME');
});

test('pin never overwrites an existing contract; STEROIDS_QUEUE_DONE_INIT=0 writes none', (t) => {
  const dir = scratch(t);
  const work = mkdtempSync(path.join(tmpdir(), 'qwork-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(path.join(work, 'steroids.contract.json'),
    `${JSON.stringify({ goal: 'pre-existing', checks: [{ id: 'x', run: 'true' }], limits: { max_blocks: 12 } }, null, 2)}\n`);
  const it = structuredClone(PROPOSED);
  it.workdir = work;
  seed(dir, [it]);
  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  assert.match(readFileSync(path.join(work, 'steroids.contract.json'), 'utf8'), /pre-existing/);

  const dir2 = scratch(t);
  const work2 = mkdtempSync(path.join(tmpdir(), 'qwork-'));
  t.after(() => rmSync(work2, { recursive: true, force: true }));
  const it2 = structuredClone(PROPOSED);
  it2.workdir = work2;
  seed(dir2, [it2]);
  const r2 = spawn(dir2, ['tick'], { STEROIDS_QUEUE_DONE_INIT: '0' });
  assert.equal(r2.status, 0, r2.out);
  assert.equal(existsSync(path.join(work2, 'steroids.contract.json')), false);
});

test('tick --id claims a named pending item; busy-on-foreign-active is single-slot only (K-slot claims it when a slot is free)', (t) => {
  // Single-slot (FREEQUEUE_MAX_ACTIVE=1): today's exact behavior — a second
  // claim-by-id reports busy and steals nothing.
  const dir = scratch(t);
  const b = { ...structuredClone(PROPOSED), id: 'queue-2', goal: 'Second job' };
  seed(dir, [structuredClone(PROPOSED), b]);
  const r1 = spawn(dir, ['tick', '--id', 'queue-2'], { FREEQUEUE_MAX_ACTIVE: '1' });
  assert.equal(r1.status, 0, r1.out);
  assert.match(r1.out, /"claimed"/);
  assert.match(r1.out, /queue-2/);
  assert.equal(item(dir, 'queue-2').status, 'active');
  assert.equal(item(dir, 'queue-1').status, 'pending', 'head auto-approved but not claimed');
  const r2 = spawn(dir, ['tick', '--id', 'queue-1'], { FREEQUEUE_MAX_ACTIVE: '1' });
  assert.equal(r2.status, 0, r2.out);
  assert.match(r2.out, /"busy"/);
  assert.match(r2.out, /queue-2/);
  assert.equal(item(dir, 'queue-1').status, 'pending', 'busy claim stole nothing');

  // K-slot (default 3, PERF-SCALE §2a): with a slot free, claim-by-id claims
  // the named item instead of reporting busy.
  const dirK = scratch(t);
  seed(dirK, [structuredClone(PROPOSED), structuredClone(b)]);
  const k1 = spawn(dirK, ['tick', '--id', 'queue-2']);
  assert.equal(k1.status, 0, k1.out);
  assert.match(k1.out, /"claimed"/);
  const k2 = spawn(dirK, ['tick', '--id', 'queue-1']);
  assert.equal(k2.status, 0, k2.out);
  assert.match(k2.out, /"claimed"/);
  assert.equal(item(dirK, 'queue-1').status, 'active', 'K-slot: second claim fills a free slot');
  assert.equal(item(dirK, 'queue-2').status, 'active');

  // At the K cap, claim-by-id reports busy again.
  const dirC = scratch(t);
  seed(dirC, [structuredClone(PROPOSED), structuredClone(b),
    { ...structuredClone(PROPOSED), id: 'queue-3', goal: 'Third job' }]);
  const c1 = spawn(dirC, ['tick', '--id', 'queue-1'], { FREEQUEUE_MAX_ACTIVE: '2' });
  assert.match(c1.out, /"claimed"/);
  const c2 = spawn(dirC, ['tick', '--id', 'queue-2'], { FREEQUEUE_MAX_ACTIVE: '2' });
  assert.match(c2.out, /"claimed"/);
  const c3 = spawn(dirC, ['tick', '--id', 'queue-3'], { FREEQUEUE_MAX_ACTIVE: '2' });
  assert.equal(c3.status, 0, c3.out);
  assert.match(c3.out, /"busy"/);
  assert.match(c3.out, /queue-1/);
  assert.equal(item(dirC, 'queue-3').status, 'pending', 'cap held: nothing stolen');
});

test('tick --id for a missing item returns not-pending and claims nothing', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PROPOSED)]);
  const r = spawn(dir, ['tick', '--id', 'queue-99']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /"not-pending"/);
  assert.equal(item(dir, 'queue-1').status, 'pending');
});

test('pin installs the global Claude Stop hook once; corrupt global settings stay untouched', (t) => {
  const dir = scratch(t);
  const work = mkdtempSync(path.join(tmpdir(), 'qwork-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const it = structuredClone(PROPOSED);
  it.workdir = work;
  seed(dir, [it]);
  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const settingsPath = path.join(dir, '.claude', 'settings.json');
  const stops = (s) => (s.hooks?.Stop || []).flatMap((g) => g.hooks || []).filter((h) => /done hook/.test(h.command || ''));
  assert.equal(stops(JSON.parse(readFileSync(settingsPath, 'utf8'))).length, 1);
  const run = path.join(REPO, 'harness', 'run.mjs');
  for (let i = 0; i < 2; i++) {
    const again = spawnSync(process.execPath, [run, 'done', 'install', '--global'], { encoding: 'utf8', env: { ...process.env, HOME: dir } });
    assert.equal(again.status, 0, `${again.stdout}${again.stderr}`);
  }
  assert.equal(stops(JSON.parse(readFileSync(settingsPath, 'utf8'))).length, 1, 're-installs never duplicate');

  const dir2 = scratch(t);
  mkdirSync(path.join(dir2, '.claude'), { recursive: true });
  const bad = path.join(dir2, '.claude', 'settings.json');
  writeFileSync(bad, '{nope');
  const refused = spawnSync(process.execPath, [run, 'done', 'install', '--global'], { encoding: 'utf8', env: { ...process.env, HOME: dir2 } });
  assert.equal(refused.status, 2);
  assert.equal(readFileSync(bad, 'utf8'), '{nope', 'corrupt settings untouched');
});

test('relative-path checks with no workdir park as waiting-human; same checks with a workdir claim', (t) => {
  const dir = scratch(t);
  const it = { ...structuredClone(PROPOSED), checks: ['cmd: test -f evals/x.test.mjs'], workdir: null };
  seed(dir, [it]);
  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /"waiting-human"/);
  assert.equal(item(dir, 'queue-1').status, 'waiting');

  const dir2 = scratch(t);
  const work = mkdtempSync(path.join(tmpdir(), 'qwork-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  seed(dir2, [{ ...it, workdir: work }]);
  const r2 = spawn(dir2, ['tick']);
  assert.equal(r2.status, 0, r2.out);
  assert.match(r2.out, /"claimed"/);
  assert.equal(item(dir2, 'queue-1').status, 'active');

  // Bare filename token (queue-17 shape: no slash, no workdir) parks too.
  const dir3 = scratch(t);
  seed(dir3, [{ ...structuredClone(it), checks: ['cmd: grep -q liquid-gooey package.json'] }]);
  const r3 = spawn(dir3, ['tick']);
  assert.equal(r3.status, 0, r3.out);
  assert.match(r3.out, /"waiting-human"/);
  assert.equal(item(dir3, 'queue-1').status, 'waiting');
});

// wave-46 guard (replaces the racy import-time live-file snapshot; same
// property, fixture-backed + structural, both race-free):
//   [1] structural: the queue CLI derives ALL its state paths from $HOME and
//       carries no fixed home path, so no spawn can write a fixed-path queue
//       file (a dual-write regression would need a literal home path in src);
//   [2] fixture: a tick writes queue state under its HOME fixture — the
//       real-shaped path <HOME>/.local/state/steroids-247/queue.json is the
//       only queue state written, and no queue-shaped file appears anywhere
//       else in the fixture tree.
// The live queue file is never read: the assertion shape is preserved
// (queue state resolves under HOME, never a fixed path) without racing the
// resident worker that owns the live file.
test('the real queue is reachable only through $HOME: CLI path derivation + fixture-backed write guard', () => {
  // [1] structural (lazy read of the CLI source; steroids-queue.mjs:35,50-52)
  const src = readFileSync(CLI, 'utf8');
  assert.match(src, /const STATE = path\.join\(HOME, "\.local\/state\/steroids-247"\)/,
    'queue state must stay derived from HOME');
  assert.ok(!src.split('"/home/TWIG"').join('').includes('/home/'),
    'no fixed home path in the queue CLI (the unset-HOME /home/TWIG fallback excepted)');
  // [2] fixture-backed write guard
  const dir = mkdtempSync(path.join(tmpdir(), 'qauto-guard-'));
  try {
    seed(dir, [structuredClone(PROPOSED)]);
    const stateDir = path.join(dir, '.local/state/steroids-247');
    const shaped = path.join(stateDir, 'queue.json');
    const before = readFileSync(shaped, 'utf8');
    const r = spawn(dir, ['tick']);
    assert.equal(r.status, 0, r.out);
    assert.notEqual(readFileSync(shaped, 'utf8'), before, 'tick wrote the queue under its HOME');
    assert.equal(item(dir, 'queue-1').status, 'active');
    const strays = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/^queue.*\.(json|jsonl)$/.test(e.name) && !p.startsWith(stateDir + path.sep)) strays.push(p);
      }
    };
    walk(dir);
    assert.deepEqual(strays, [], 'no queue-shaped file outside the fixture STATE dir');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
