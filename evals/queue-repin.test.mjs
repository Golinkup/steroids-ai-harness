// The repin command, hermetically.
//
//   A HUMAN re-pins goal/checks on an approved task. The fingerprint is the
//   pin, so it must be recomputed after every repin — a stale fingerprint
//   would re-pin the old inputs against the new goal.
//
// Everything runs with HOME=<mkdtempSync> so the real
// ~/.local/state/steroids-247/queue.json is never touched. Only repin/list
// (read-only or isolated) are ever spawned; tick/serve/approve/ack/add stay
// untouched.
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
const OLD_APPROVED = '2026-01-01T00:00:00.000Z';

// ---- hermiticity guard ----
// wave-46 (class C, eval hygiene): this file used to snapshot the LIVE
// ~/.local/state/steroids-247/queue.json at import time and compare it in the
// guard test below. The resident worker legitimately rewrites that file on
// state transitions, so the comparison raced a live service (red-team
// wave-46). The guard is now structural + fixture-backed (see the guard
// test): the live file is never read, so the suite is hermetic with or
// without a worker running.

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qrepin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seed(dir, items) {
  const state = path.join(dir, '.local/state/steroids-247');
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, 'queue.json'), `${JSON.stringify({ nextId: items.length + 1, items }, null, 2)}\n`);
}

function spawn(dir, args) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HOME: dir, FREEQUEUE_ALLOW_NONTTY: '1', HARNESS_DIR: path.join(REPO, 'harness') },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const readQueue = (dir) => JSON.parse(readFileSync(path.join(dir, '.local/state/steroids-247/queue.json'), 'utf8'));

function latestHistoryEvent(dir, event) {
  const file = path.join(dir, '.local/state/steroids-247/queue-history.jsonl');
  if (!existsSync(file)) return null;
  const rows = readFileSync(file, 'utf8').trim().split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return rows.filter((r) => r.event === event).pop() ?? null;
}

function walkFiles(dir, ext) {
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (ext && e.name.endsWith(ext)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

const PENDING_ITEM = {
  id: 'queue-1',
  goal: 'Fix the flaky login test',
  checks: [
    'cmd: npm test -- --runInBand login',
    'cmd: npm run lint',
    'cmd: node --test evals/smoke.test.mjs',
  ],
  workdir: '/tmp/workdir-a',
  threshold: 90,
  parityThreshold: 95,
  requireEvidence: false,
  requireParity: false,
  fingerprint: 'staleHex0000000000000000000000000000000000000000000000000000000000',
  status: 'pending',
  approvedAt: OLD_APPROVED,
  createdAt: OLD_APPROVED,
};
const PROPOSED_ITEM = {
  id: 'queue-2',
  goal: 'Unapproved task',
  checks: ['cmd: npm test'],
  threshold: 90,
  status: 'proposed',
  createdAt: OLD_APPROVED,
};
const DONE_ITEM = {
  id: 'queue-3',
  goal: 'Finished task',
  checks: ['cmd: npm test'],
  threshold: 90,
  status: 'done',
  approvedAt: OLD_APPROVED,
  createdAt: OLD_APPROVED,
};
const STALLED_ITEM = {
  id: 'queue-4',
  goal: 'Stalled task',
  checks: ['cmd: npm test -- --runInBand stalled'],
  threshold: 90,
  status: 'stalled',
  sessionID: 'ses_queue_stalled',
  claimedAt: '2026-01-01T00:00:00.000Z',
  startedAt: '2026-01-01T00:00:00.000Z',
  approvedAt: OLD_APPROVED,
  createdAt: OLD_APPROVED,
};
const PROSE_ITEM = {
  id: 'queue-5',
  goal: 'Human-only checklist',
  checks: ['write a summary', 'review the diff'],
  threshold: 90,
  status: 'pending',
  approvedAt: OLD_APPROVED,
  createdAt: OLD_APPROVED,
};

test('repin recomputes the fingerprint, updates goal/checks/workdir, keeps policy, and sets status pending', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PENDING_ITEM), structuredClone(PROPOSED_ITEM), structuredClone(DONE_ITEM)]);
  const pre = readQueue(dir).items.find((i) => i.id === 'queue-1');
  const preFingerprint = pre.fingerprint;

  const r = spawn(dir, ['repin', 'queue-1',
    '--goal', 'Fix the flaky login test and add regression coverage',
    '--checks', 'cmd: npm test -- --runInBand login', 'cmd: node --test evals/smoke.test.mjs',
    '--workdir', '/tmp/workdir-b']);
  assert.equal(r.status, 0, r.out);

  const after = readQueue(dir).items.find((i) => i.id === 'queue-1');
  const newGoal = 'Fix the flaky login test and add regression coverage';
  const newChecks = ['cmd: npm test -- --runInBand login', 'cmd: node --test evals/smoke.test.mjs'];
  const expectedFingerprint = taskFingerprint(newGoal, newChecks, {
    workdir: '/tmp/workdir-b',
    ...taskPolicy(after),
  });

  // fingerprint recomputed and stored
  assert.notEqual(after.fingerprint, preFingerprint, 'fingerprint must not survive a repin unchanged');
  assert.notEqual(after.fingerprint, 'staleHex0000000000000000000000000000000000000000000000000000000000');
  assert.equal(after.fingerprint, expectedFingerprint, 'fingerprint equals the recomputed value');
  assert.notEqual(after.fingerprint, taskFingerprint(pre.goal, pre.checks, { workdir: pre.workdir, ...taskPolicy(pre) }), 'fingerprint must not be the stale input fingerprint');

  // goal/checks/workdir updated
  assert.equal(after.goal, newGoal);
  assert.deepEqual(after.checks, newChecks);
  assert.equal(after.workdir, '/tmp/workdir-b');

  // policy fields untouched
  assert.equal(after.threshold, 90);
  assert.equal(after.parityThreshold, 95);
  assert.equal(after.requireEvidence, false);
  assert.equal(after.requireParity, false);

  // status → pending
  assert.equal(after.status, 'pending');

  // fresh timestamps, different from the pre-repin approvedAt
  assert.ok(Date.parse(after.approvedAt) > Date.now() - 60 * 1000, 'approvedAt is fresh');
  assert.ok(Date.parse(after.repinnedAt) > Date.now() - 60 * 1000, 'repinnedAt is fresh');
  assert.notEqual(after.approvedAt, OLD_APPROVED);
  assert.notEqual(after.repinnedAt, OLD_APPROVED);

  // the CLI printed the approved JSON envelope with a fresh fingerprint
  const envelope = JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1));
  assert.equal(envelope.ok, true);
  assert.equal(envelope.id, 'queue-1');
  assert.equal(envelope.fingerprint, expectedFingerprint);

  // queue-history.jsonl has the repinned event for the id
  const evt = latestHistoryEvent(dir, 'repinned');
  assert.ok(evt, 'history contains a repinned event');
  assert.equal(evt.id, 'queue-1');
});

test('repin refuses unknown id (exit 1)', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PENDING_ITEM)]);
  const r = spawn(dir, ['repin', 'queue-999']);
  assert.equal(r.status, 1);
  assert.match(r.out, /no such item/);
  const after = readQueue(dir).items[0];
  assert.equal(after.status, 'pending', 'nothing changed');
});

test('repin refuses proposed and done (exit 1)', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PROPOSED_ITEM), structuredClone(DONE_ITEM)]);

  const rProposed = spawn(dir, ['repin', 'queue-2', '--goal', 'a different goal']);
  assert.equal(rProposed.status, 1, rProposed.out);
  assert.match(rProposed.out, /status is proposed/);

  const rDone = spawn(dir, ['repin', 'queue-3', '--goal', 'a different goal']);
  assert.equal(rDone.status, 1, rDone.out);
  assert.match(rDone.out, /status is done/);

  const items = readQueue(dir).items;
  assert.equal(items.find((i) => i.id === 'queue-2').status, 'proposed');
  assert.equal(items.find((i) => i.id === 'queue-3').status, 'done');
});

test('repin on a stalled item works: status → pending, sessionID/claimedAt/startedAt preserved', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(STALLED_ITEM)]);
  const r = spawn(dir, ['repin', 'queue-4', '--goal', 'Stalled task — re-pinned']);
  assert.equal(r.status, 0, r.out);

  const after = readQueue(dir).items.find((i) => i.id === 'queue-4');
  assert.equal(after.status, 'pending');
  assert.equal(after.sessionID, 'ses_queue_stalled');
  assert.equal(after.claimedAt, '2026-01-01T00:00:00.000Z', 'claimedAt survives a repin');
  assert.equal(after.startedAt, '2026-01-01T00:00:00.000Z', 'startedAt survives a repin');
  assert.ok(Date.parse(after.repinnedAt) > Date.now() - 60 * 1000);
});

test('repin refuses a prose-only task without --allow-prose (exit 1)', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PROSE_ITEM)]);
  const r = spawn(dir, ['repin', 'queue-5']);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /0 runnable/);
  const after = readQueue(dir).items.find((i) => i.id === 'queue-5');
  assert.equal(after.status, 'pending', 'the refusal must not mutate the item');
});

test('repin allows a prose-only task with --allow-prose (exit 0, allowProse=true)', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PROSE_ITEM)]);
  const r = spawn(dir, ['repin', 'queue-5', '--allow-prose']);
  assert.equal(r.status, 0, r.out);

  const after = readQueue(dir).items.find((i) => i.id === 'queue-5');
  assert.equal(after.status, 'pending');
  assert.equal(after.allowProse, true);

  const envelope = JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1));
  assert.equal(envelope.allowProse, true);
  assert.equal(envelope.ok, true);
});

test('repin never writes a task file or a pin sidecar (no HARNESS-TASKS, no .pin)', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(PENDING_ITEM)]);
  const r = spawn(dir, ['repin', 'queue-1', '--goal', 're-pin']);
  assert.equal(r.status, 0, r.out);

  assert.equal(readdirSync(dir).includes('HARNESS-TASKS'), false, 'HARNESS-TASKS must not be created by repin');
  assert.equal(existsSync(path.join(dir, 'HARNESS-TASKS')), false);
  assert.deepEqual(walkFiles(dir, '.pin'), [], 'no .pin sidecar written anywhere under tmp');
  // and the lock is gone — no lock file left behind
  assert.equal(existsSync(path.join(dir, '.local/state/steroids-247/queue.lock')), false);
});

// wave-46 guard (replaces the racy import-time live-file snapshot; same
// property, fixture-backed + structural, both race-free). [1] the queue CLI
// derives all state paths from $HOME and carries no fixed home path, so no
// spawn can write a fixed-path queue file; [2] a repin spawn writes queue
// state under its HOME fixture only — the real-shaped
// <HOME>/.local/state/steroids-247/queue.json is written, and no queue-shaped
// file appears anywhere else in the fixture tree. The live file is never read.
test('the real queue is reachable only through $HOME: CLI path derivation + fixture-backed write guard', () => {
  const src = readFileSync(CLI, 'utf8');
  assert.match(src, /const STATE = path\.join\(HOME, "\.local\/state\/steroids-247"\)/,
    'queue state must stay derived from HOME');
  assert.ok(!src.split('"/home/TWIG"').join('').includes('/home/'),
    'no fixed home path in the queue CLI (the unset-HOME /home/TWIG fallback excepted)');
  const dir = mkdtempSync(path.join(tmpdir(), 'qrepin-guard-'));
  try {
    seed(dir, [structuredClone(PENDING_ITEM)]);
    const stateDir = path.join(dir, '.local/state/steroids-247');
    const shaped = path.join(stateDir, 'queue.json');
    const before = readFileSync(shaped, 'utf8');
    const r = spawn(dir, ['repin', 'queue-1', '--goal', 'wave-46 guard probe']);
    assert.equal(r.status, 0, r.out);
    assert.notEqual(readFileSync(shaped, 'utf8'), before, 'repin wrote the queue under its HOME');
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
