// cap-autorelease.test.mjs — wave-15 M1: policy-gated auto-release on the
// goal-attempts cap. Hermetic: no LLM, no services, no real queue/ledger/state.
// Three layers, mirroring the repo's existing test idioms:
//   [1] pure policy module (harness/failure-cause.mjs) — imported directly;
//   [2] worker cap-branch hook — extracted from bin/steroids-worker.mjs source
//       with new Function + injected stubs (worker-semantics.test.mjs pattern);
//   [3] queue `autorepin` path — spawned with HOME=<mkdtemp> (queue-autoapprove
//       pattern), incl. the real-queue-untouched guard.
// Structural pins fail loudly if the cap ladder or the autorepin guard move.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyCause, classifyDetail, decideAutoRelease, isStrengthened } from '../harness/failure-cause.mjs';
import { taskFingerprint, taskPolicy } from './harness-score.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = path.join(REPO, 'bin', 'steroids-worker.mjs');
const QUEUE = path.join(REPO, 'bin', 'steroids-queue.mjs');
const WORKER_SRC = fs.readFileSync(WORKER, 'utf8');
const QUEUE_SRC = fs.readFileSync(QUEUE, 'utf8');
const OLD = '2026-01-01T00:00:00.000Z';
const INFRA_TAIL = 'exit null signal SIGTERM — brain killed at 420s';
const TASK_FAILURE = 'cmd: grep -qi gate docs/x.md — exit 1: no match';

// --- source extraction (string/comment aware; same helper as worker-semantics)
function extractBlock(src, startMarker, label) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `cannot find ${label} in source — was it refactored/renamed?`);
  let i = src.indexOf('{', start);
  assert.notEqual(i, -1, `no opening brace for ${label}`);
  let depth = 0;
  let str = null;
  let lineComment = false;
  let blockComment = false;
  for (; i < src.length; i += 1) {
    const c = src[i];
    const n = src[i + 1];
    if (str) {
      if (c === '\\') { i += 1; continue; }
      if (c === str) str = null;
      continue;
    }
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (blockComment) { if (c === '*' && n === '/') { blockComment = false; i += 1; } continue; }
    if (c === '"' || c === "'" || c === '`') { str = c; continue; }
    if (c === '/' && n === '/') { lineComment = true; i += 1; }
    if (c === '/' && n === '*') { blockComment = true; i += 1; }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces extracting ${label}`);
}

// [2] the REAL autoReleaseOnCap(), with every closure reference injected.
const hookSrc = extractBlock(WORKER_SRC, 'function autoReleaseOnCap(state, id)', 'autoReleaseOnCap()');
function makeHook({ failures, used = 0, maxAutoRelease = 2, propose = () => ({ ok: true, id: 'queue-99' }) } = {}) {
  const rows = [];
  const saves = [];
  const state = {
    lastFailures: failures === undefined ? {} : { t1: failures },
    autoReleases: used ? { t1: used } : {},
    goalAttempts: { t1: 40, other: 3 },
  };
  const fn = new Function('decideAutoRelease', 'MAX_AUTO_RELEASE', 'proposeAutorepin',
    'appendAutoReleaseRow', 'saveState', 'redactSecrets', // redaction pinned elsewhere (denylist.test.mjs)
    `${hookSrc}\nreturn autoReleaseOnCap;`)(
    decideAutoRelease, maxAutoRelease, propose,
    (...args) => rows.push(args), (s) => saves.push(s), (s) => s);
  return { fn, state, rows, saves };
}

// ===========================================================================
// [1] pure policy module
// ===========================================================================
test('classifyCause: infra signatures map to infra with the matching pattern', () => {
  assert.equal(classifyCause([INFRA_TAIL]), 'infra');
  assert.equal(classifyDetail([INFRA_TAIL]).pattern, 'timeout-kill');
  assert.equal(classifyDetail(['Error: 429 Too Many Requests']).pattern, 'rate-quota');
  assert.equal(classifyDetail(['brain: quota exceeded for model step-5']).pattern, 'rate-quota');
  assert.equal(classifyDetail(['fetch failed: ECONNREFUSED 127.0.0.1:4000 (proxy)']).pattern, 'network-down');
  assert.equal(classifyDetail(['ETIMEDOUT connecting to upstream']).pattern, 'network-down');
  assert.equal(classifyDetail(['HTTP 503 service unavailable']).pattern, 'upstream-5xx');
  assert.equal(classifyDetail([INFRA_TAIL, TASK_FAILURE]).cause, 'infra', 'root cause first: infra head wins over check failures');
});

test('classifyCause: content failures are task, empty memory is unknown (fail closed)', () => {
  assert.equal(classifyCause([TASK_FAILURE]), 'task');
  assert.equal(classifyDetail([TASK_FAILURE]).pattern, null);
  assert.equal(classifyCause(['check failed: expected 40 lines, got 12']), 'task');
  assert.equal(classifyCause([]), 'unknown');
  assert.equal(classifyCause(undefined), 'unknown');
  assert.equal(classifyCause(['', '  ']), 'unknown');
  assert.equal(classifyCause('not an array but a string'), 'task', 'non-array strings degrade gracefully');
});

test('decideAutoRelease: only infra + under ceiling releases; task/unknown/ceiling/kill-switch park', () => {
  assert.deepEqual(decideAutoRelease([INFRA_TAIL], 0, 2), { release: true, cause: 'infra', pattern: 'timeout-kill' });
  assert.equal(decideAutoRelease([TASK_FAILURE], 0, 2).release, false, 'task cause never releases');
  assert.equal(decideAutoRelease([], 0, 2).release, false, 'unknown never releases');
  assert.equal(decideAutoRelease([INFRA_TAIL], 2, 2).reason, 'ceiling');
  assert.equal(decideAutoRelease([INFRA_TAIL], 5, 2).release, false);
  assert.equal(decideAutoRelease([INFRA_TAIL], 0, 0).reason, 'disabled', 'WORKER_MAX_AUTORELEASE=0 is the kill switch');
  assert.equal(decideAutoRelease([INFRA_TAIL], 0, undefined).release, false);
});

test('isStrengthened: identical/superset pass; any dropped or altered check is weakening', () => {
  const base = ['cmd: true', 'cmd: node --version'];
  assert.equal(isStrengthened(base, [...base]), true, 'identical set is a valid (non-weakening) re-pin');
  assert.equal(isStrengthened(base, [...base, 'cmd: test -f docs/x.md']), true, 'superset = strengthened');
  assert.equal(isStrengthened(base, [base[1], base[0]]), true, 'order-insensitive');
  assert.equal(isStrengthened([' cmd: true ', base[1]], base), true, 'trim-normalized');
  assert.equal(isStrengthened(base, [base[0]]), false, 'dropped check = weakening -> refuse');
  assert.equal(isStrengthened(base, ['cmd: true']), false);
  assert.equal(isStrengthened(base, ['cmd: true', 'cmd: node -v']), false, 'altered check = weakening -> refuse');
  assert.equal(isStrengthened(base, []), false);
});

// ===========================================================================
// [2] worker cap-branch hook (extracted REAL source, injected stubs)
// ===========================================================================
test('infra-cause cap under ceiling: release + fresh budget + repin + audit row', () => {
  const { fn, state, rows, saves } = makeHook({ failures: [INFRA_TAIL] });
  const out = fn(state, 't1');
  assert.deepEqual(out, { cause: 'infra', pattern: 'timeout-kill', repin: 'queue-99', at: 1 });
  assert.equal(state.autoReleases.t1, 1, 'ceiling counter incremented');
  assert.equal('t1' in state.goalAttempts, false, 'goalAttempts reset: the release is real');
  assert.equal(state.goalAttempts.other, 3, 'other ids untouched');
  assert.equal(saves.length, 1, 'state persisted exactly once');
  const [taskId, decision, used, evidence, repin] = rows[0];
  assert.equal(taskId, 't1');
  assert.equal(decision.cause, 'infra');
  assert.equal(used, 1);
  assert.equal(evidence, INFRA_TAIL, 'ledger evidence = root-cause head, capped');
  assert.equal(repin, 'queue-99', 'audit row names the proposed repin');
});

test('task-cause cap parks: no release, no repin, no audit row, budget untouched', () => {
  const { fn, state, rows, saves } = makeHook({ failures: [TASK_FAILURE] });
  assert.equal(fn(state, 't1'), null);
  assert.deepEqual(state.autoReleases, {});
  assert.equal(state.goalAttempts.t1, 40, 'capped item keeps its (exhausted) budget');
  assert.deepEqual(rows, []);
  assert.equal(saves.length, 0);
});

test('unknown cause (no failure memory) parks — fail closed', () => {
  const { fn, state, rows } = makeHook({});
  assert.equal(fn(state, 't1'), null);
  assert.deepEqual(rows, []);
});

test('ceiling respected: MAX=1 -> second infra cap parks; MAX=2 -> second releases, third parks', () => {
  // MAX=1 (the "second cap parks" reading): release once, then park.
  const one = makeHook({ failures: [INFRA_TAIL], maxAutoRelease: 1 });
  assert.equal(one.fn(one.state, 't1')?.at, 1);
  one.state.goalAttempts.t1 = 40; // re-capped after the release
  assert.equal(one.fn(one.state, 't1'), null, 'ceiling reached: the second cap parks');
  assert.equal(one.state.autoReleases.t1, 1);
  assert.equal(one.rows.length, 1, 'no audit row for a parked cap');

  // MAX=2 (the drop-in value): caps 1+2 release, cap 3 parks.
  const two = makeHook({ failures: [INFRA_TAIL] });
  assert.equal(two.fn(two.state, 't1')?.at, 1);
  two.state.goalAttempts.t1 = 40;
  assert.equal(two.fn(two.state, 't1')?.at, 2);
  two.state.goalAttempts.t1 = 40;
  assert.equal(two.fn(two.state, 't1'), null);
  assert.equal(two.state.autoReleases.t1, 2);
  assert.equal(two.rows.length, 2, 'exactly one audit row per release');
});

test('fail closed: a refused or unreachable autorepin path leaves state untouched', () => {
  // proposeAutorepin itself swallows spawn errors and returns null (source pin
  // below), so the hook only ever sees {ok:false} or null — the two real shapes.
  for (const propose of [() => ({ ok: false, reason: 'no such item' }), () => null]) {
    const { fn, state, rows, saves } = makeHook({ failures: [INFRA_TAIL], propose });
    assert.equal(fn(state, 't1'), null);
    assert.deepEqual(state.autoReleases, {}, 'no ceiling burn on failure');
    assert.equal(state.goalAttempts.t1, 40);
    assert.deepEqual(rows, []);
    assert.equal(saves.length, 0);
  }
});

test('STRUCTURAL: cap ladder gates on the policy BEFORE the park fallback; audit row is source=auto-release', () => {
  const tickSrc = extractBlock(WORKER_SRC, 'async function executeTick(state)', 'executeTick()');
  const iCap = tickSrc.indexOf('attempts >= MAX_GOAL_ATTEMPTS');
  const iGate = tickSrc.indexOf('autoReleaseOnCap(state, d.run)');
  const iPark = tickSrc.indexOf('release("goal-attempts")');
  const iCalls = tickSrc.indexOf('state.calls >= MAX_CALLS');
  assert.ok(iCap > -1 && iGate > -1 && iPark > -1 && iCalls > -1, 'cap-ladder markers missing — source moved?');
  assert.ok(iCap < iGate && iGate < iPark && iPark < iCalls,
    'order must be: attempts cap -> policy gate -> park fallback -> calls/cost caps');
  assert.match(WORKER_SRC, /source: "auto-release"/, 'the audit ledger row must carry source=auto-release');
  assert.match(WORKER_SRC, /WORKER_MAX_AUTORELEASE/, 'the ceiling must be env-pinned');
  const proposeSrc = extractBlock(WORKER_SRC, 'function proposeAutorepin(id, decision, evidence)', 'proposeAutorepin()');
  assert.match(proposeSrc, /catch \{ return null; \}/, 'a dead queue CLI must degrade to null (park), never throw');
  const rowSrc = extractBlock(WORKER_SRC, 'function appendAutoReleaseRow(taskId, decision, used, evidence, repinId)', 'appendAutoReleaseRow()');
  assert.match(rowSrc, /appendChained\(LEDGER, \[row\]\)/, 'the audit row must be chain-linked like every ledger writer');
  const freshSrc = extractBlock(WORKER_SRC, 'function freshState()', 'freshState()');
  assert.match(freshSrc, /autoReleases: \{\}/, 'the per-window ceiling counter must reset on window renewal');
});

// ===========================================================================
// [3] queue `autorepin` path (spawned, scratch HOME)
// ===========================================================================
const REAL_QUEUE = path.join(process.env.HOME || '/home/twigrapper', '.local/state/steroids-247/queue.json');
function realQueueSnapshot() {
  try { return { content: readFileSync(REAL_QUEUE, 'utf8'), mtimeMs: statSync(REAL_QUEUE).mtimeMs }; }
  catch { return null; }
}
const realBefore = realQueueSnapshot();

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'capauto-'));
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
  delete childEnv.FREEQUEUE_ALLOW_NONTTY;
  const r = spawnSync(process.execPath, [QUEUE, ...args], { encoding: 'utf8', timeout: 30000, env: childEnv });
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
const ACTIVE = {
  id: 'queue-1',
  goal: 'Create docs/x.md: explain the widget',
  checks: ['cmd: true', 'cmd: node --version'],
  workdir: '/tmp/workdir-a',
  threshold: 100, parityThreshold: 95, requireEvidence: false, requireParity: false,
  status: 'active', sessionID: 'ses_queue_queue-1', fingerprint: 'a'.repeat(32),
  approvedAt: OLD, approvedBy: 'harness-auto', createdAt: OLD, startedAt: OLD, claimedAt: OLD,
};
const autorepinArgs = ['autorepin', 'queue-1', '--cause', 'infra', '--pattern', 'timeout-kill', '--evidence', INFRA_TAIL];

test('autorepin: parks the capped item and creates ONE proposed item with the same checks + failure context', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(ACTIVE)]);
  const r = spawn(dir, autorepinArgs);
  assert.equal(r.status, 0, r.out);
  const envelope = JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1));
  assert.deepEqual({ ok: envelope.ok, id: envelope.id, parked: envelope.parked, checks: envelope.checks },
    { ok: true, id: 'queue-2', parked: 'queue-1', checks: 2 });

  const parked = item(dir, 'queue-1');
  assert.equal(parked.status, 'waiting', 'the capped item parks with its replacement named');
  assert.match(parked.waitingOn[0], /queue-2/);
  assert.equal(parked.fingerprint, ACTIVE.fingerprint, 'the original fingerprint is NEVER touched');

  const repin = item(dir, 'queue-2');
  assert.equal(repin.status, 'proposed');
  assert.deepEqual(repin.checks, ACTIVE.checks, 'same checks — strengthening only, never weakened');
  assert.equal(repin.provenance.source, 'auto-release');
  assert.equal(repin.provenance.parent, 'queue-1');
  assert.equal(repin.provenance.cause, 'infra');
  assert.equal(repin.provenance.pattern, 'timeout-kill');
  assert.match(repin.goal, /auto-repin after infra cap \(timeout-kill\)/);
  assert.match(repin.goal, /SIGTERM/, 'failure context rides in the goal for the brain prompt');
  assert.equal(repin.failureContext, INFRA_TAIL);
  assert.equal(repin.threshold, ACTIVE.threshold, 'policy inherited verbatim (lowering it would be weakening)');

  assert.equal(history(dir, 'autorepinned', 'queue-1')?.repin, 'queue-2');
});

test('the proposed repin drains through the normal approve flow with a FRESH fingerprint', (t) => {
  const dir = scratch(t);
  seed(dir, [structuredClone(ACTIVE)]);
  assert.equal(spawn(dir, autorepinArgs).status, 0);
  const r = spawn(dir, ['tick']);
  assert.equal(r.status, 0, r.out);
  const envelope = JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1));
  assert.equal(envelope.status, 'claimed', r.out);
  assert.equal(envelope.id, 'queue-2', 'the repin claims; the parked original does not');
  const after = item(dir, 'queue-2');
  assert.equal(after.status, 'active');
  assert.equal(after.approvedBy, 'harness-auto', 'approved through the existing auto path');
  const expectedFp = taskFingerprint(after.goal, after.checks, { workdir: after.workdir, ...taskPolicy(after) });
  assert.equal(after.fingerprint, expectedFp, 'fingerprint pinned by the approve flow, fresh for the re-pin');
  assert.notEqual(after.fingerprint, ACTIVE.fingerprint);
  assert.equal(item(dir, 'queue-1').status, 'waiting');
});

test('autorepin refusals: proposed/done/waiting items, missing id, missing arg — nothing mutated', (t) => {
  const dir = scratch(t);
  seed(dir, [
    { ...structuredClone(ACTIVE), id: 'queue-1', status: 'proposed' },
    { ...structuredClone(ACTIVE), id: 'queue-2', status: 'done' },
    { ...structuredClone(ACTIVE), id: 'queue-3', status: 'waiting' },
  ]);
  for (const [id, want] of [['queue-1', /only active\/stalled/], ['queue-2', /only active\/stalled/], ['queue-3', /only active\/stalled/], ['queue-9', /no such item/]]) {
    const r = spawn(dir, ['autorepin', id]);
    assert.equal(r.status, 1, `${id}: ${r.out}`);
    assert.match(r.out, want);
  }
  const noArg = spawn(dir, ['autorepin']);
  assert.equal(noArg.status, 64);
  assert.deepEqual(readQueue(dir).items.map((i) => i.status), ['proposed', 'done', 'waiting'], 'refusals mutated nothing');
  assert.equal(history(dir, 'autorepinned', 'queue-1'), null);
});

test('STRUCTURAL: the autorepin path routes through the strengthen-only guard', () => {
  const branch = extractBlock(QUEUE_SRC, '} else if (cmd === "autorepin") {', 'autorepin branch').replace(/^} else if \(cmd === "autorepin"\) \{/, '');
  assert.match(branch, /isStrengthened\(it\.checks, it\.checks\)/, 'the guard must run on the path itself');
  assert.match(branch, /status: "proposed"/, 'the re-pin is a NEW proposed item, never an in-place repin');
  assert.match(branch, /provenance/, 'the re-pin carries provenance back to the parent');
});

test('the real ~/.local/state/steroids-247/queue.json is not touched by any spawn', () => {
  const after = realQueueSnapshot();
  if (realBefore === null) {
    assert.equal(after, null, 'the real queue file must not have been created by the tests');
  } else {
    assert.deepEqual(after.content, realBefore.content, 'the real queue file must be unchanged');
    assert.equal(after.mtimeMs, realBefore.mtimeMs, 'the real queue file mtime must be unchanged');
  }
});
