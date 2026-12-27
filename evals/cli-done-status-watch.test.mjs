// B2: `done status --watch` — one-line verdict, re-printed on file changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fingerprint, lock } from '../harness/done/contract.mjs';
import {
  statusFromDisk, formatStatusVerdict, runStatusWatch, parseDoneStatusArgs, cmdDoneStatusWatch,
} from '../harness/cli/done-status-watch.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-status-watch-'));
}

function writeContract(root, goal = 'status watch goal') {
  fs.writeFileSync(path.join(root, 'steroids.contract.json'), `${JSON.stringify({
    goal,
    checks: [
      { id: 'a', run: 'node -e "process.exit(0)"' },
      { id: 'b', run: 'node -e "process.exit(0)"' },
    ],
  }, null, 2)}\n`);
}

function appendLedger(root, rows) {
  const dir = path.join(root, '.steroids');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

test('statusFromDisk: missing contract is one line, exit 0, NO_CONTRACT', () => {
  const root = tempDir();
  const state = statusFromDisk(root);
  assert.equal(state.exists, false);
  assert.equal(state.verdict, 'NO_CONTRACT');
  assert.equal(state.exitCode, 0);
  assert.equal(state.line.includes('\n'), false);
  assert.match(state.line, /^NO_CONTRACT \|/);
});

test('statusFromDisk: invalid contract is one line and exit 2', () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, 'steroids.contract.json'), '{broken');
  const state = statusFromDisk(root);
  assert.equal(state.valid, false);
  assert.equal(state.verdict, 'INVALID_CONTRACT');
  assert.equal(state.exitCode, 2);
  assert.equal(state.line.includes('\n'), false);
  assert.match(state.line, /^INVALID_CONTRACT \|/);
});

test('statusFromDisk reads goal, checks, lock and last ledger entry', () => {
  const root = tempDir();
  writeContract(root, 'ship\nfaster  now');
  appendLedger(root, [
    { ts: '2026-12-24T10:00:00.000Z', kind: 'verify', verdict: 'DONE_FAIL' },
    { ts: '2026-12-24T10:05:00.000Z', kind: 'verify', verdict: 'DONE_PASS' },
  ]);
  const state = statusFromDisk(root);
  assert.equal(state.valid, true);
  assert.equal(state.verdict, 'DONE_PASS');
  assert.equal(state.line.includes('\n'), false);
  assert.match(state.line, /goal="ship faster now"/);
  assert.match(state.line, /checks=2/);
  assert.match(state.line, /lock=unlocked/);
  assert.match(state.line, /last=DONE_PASS@2026-12-24T10:05:00.000Z/);
  assert.match(state.line, /ledger=2/);
});

test('statusFromDisk reports tampered lock and escalation', () => {
  const root = tempDir();
  const home = tempDir();
  const prev = process.env.STEROIDS_HOME;
  process.env.STEROIDS_HOME = home;
  try {
    writeContract(root);
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'steroids.contract.json'), 'utf8'));
    lock(root, fingerprint(raw), 12);
    const locked = statusFromDisk(root);
    assert.match(locked.line, /lock=locked/);
    fs.mkdirSync(path.join(root, '.steroids'), { recursive: true });
    fs.writeFileSync(path.join(root, '.steroids', 'ESCALATED.md'), 'help');
    assert.match(statusFromDisk(root).line, /escalated/);
    writeContract(root, 'changed goal');
    assert.match(statusFromDisk(root).line, /lock=tampered/);
  } finally {
    if (prev === undefined) delete process.env.STEROIDS_HOME;
    else process.env.STEROIDS_HOME = prev;
  }
});

test('formatStatusVerdict is one line with counts, failing ids and tamper handling', () => {
  const pass = formatStatusVerdict({
    verdict: 'DONE_PASS', goal: 'goal', ms: 9,
    results: [{ id: 'a', status: 'pass' }, { id: 'b', status: 'pass' }],
  }, { lock: 'locked' });
  assert.equal(pass.includes('\n'), false);
  assert.match(pass, /^DONE_PASS \| 2\/2 checks \| lock=locked \| goal="goal" \| 9ms$/);

  const fail = formatStatusVerdict({
    verdict: 'DONE_FAIL', goal: 'goal', ms: 11,
    results: [{ id: 'a', status: 'pass' }, { id: 'b', status: 'fail' }, { id: 'c', status: 'unverifiable' }],
  }, { lock: 'unlocked' });
  assert.match(fail, /DONE_FAIL/);
  assert.match(fail, /failing=b/);
  assert.match(fail, /unverifiable=c/);

  const tampered = formatStatusVerdict({ verdict: 'DONE_PASS', results: [] }, { tampered: true, lock: 'tampered' });
  assert.match(tampered, /^DONE_TAMPERED \| 0\/0 checks \| lock=tampered/);

  const json = formatStatusVerdict({
    verdict: 'DONE_PASS', goal: 'g', results: [{ id: 'a', status: 'pass' }],
  }, { lock: 'locked', changed: { added: ['a'], changed: [], deleted: [], count: 1 }, json: true });
  assert.equal(json.includes('\n'), false);
  const parsed = JSON.parse(json);
  assert.equal(parsed.verdict, 'DONE_PASS');
  assert.equal(parsed.passed, 1);
  assert.equal(parsed.total, 1);
  assert.equal(parsed.changed, 1);
  assert.deepEqual(Object.keys(parsed), Object.keys(parsed).sort());
});

test('runStatusWatch --once prints the disk status without verifying', async () => {
  const root = tempDir();
  writeContract(root);
  let calls = 0;
  const lines = [];
  const result = await runStatusWatch({
    root, once: true, write: (l) => lines.push(l),
    verify: async () => { calls += 1; return { verdict: 'DONE_PASS', results: [] }; },
  });
  assert.equal(calls, 0);
  assert.equal(result.runs, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^status \| goal="status watch goal"/);
});

test('runStatusWatch re-verifies and re-prints a one-line verdict on file changes', async () => {
  const root = tempDir();
  writeContract(root);
  const lines = [];
  const calls = [];
  let n = 0;
  const verify = async (changed) => {
    calls.push(changed);
    n += 1;
    return n === 1
      ? { verdict: 'DONE_PASS', goal: 'status watch goal', ms: 4, results: [{ id: 'a', status: 'pass' }, { id: 'b', status: 'pass' }] }
      : { verdict: 'DONE_FAIL', goal: 'status watch goal', ms: 5, results: [{ id: 'a', status: 'pass' }, { id: 'b', status: 'fail' }] };
  };
  const t1 = setTimeout(() => fs.writeFileSync(path.join(root, 'one.txt'), '1'), 40);
  const t2 = setTimeout(() => fs.writeFileSync(path.join(root, 'two.txt'), '2'), 95);
  try {
    const result = await Promise.race([
      runStatusWatch({
        root, verify, intervalMs: 15, debounceMs: 0, maxRuns: 2,
        write: (l) => lines.push(l),
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('status watch timed out')), 5000)),
    ]);
    assert.equal(result.runs, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].added.includes('one.txt'), true);
    assert.equal(calls[1].added.includes('two.txt'), true);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^status \| goal="status watch goal"/);
    assert.match(lines[1], /^DONE_PASS \| 2\/2 checks \| lock=unlocked \| goal="status watch goal" \| changed=1 \| 4ms$/);
    assert.match(lines[2], /^DONE_FAIL \| 1\/2 checks \| lock=unlocked \| goal="status watch goal" \| failing=b \| changed=1 \| 5ms$/);
    for (const line of lines) assert.equal(line.includes('\n'), false);
  } finally {
    clearTimeout(t1);
    clearTimeout(t2);
  }
});

test('parseDoneStatusArgs parses watch flags and ignores the status positional', () => {
  const opts = parseDoneStatusArgs(['status', '--watch', '--json', '--interval', '25', '--debounce=0', '--max-runs', '3']);
  assert.deepEqual(opts, { watch: true, once: false, intervalMs: 25, debounceMs: 0, maxRuns: 3, json: true, help: false });
  const once = parseDoneStatusArgs(['status', '--once']);
  assert.equal(once.once, true);
  assert.equal(once.watch, false);
});

test('cmdDoneStatusWatch handles one-shot and --watch CLI wiring', async () => {
  const root = tempDir();
  writeContract(root);
  const onceLines = [];
  const code = await cmdDoneStatusWatch(['status', '--once'], { root, write: (l) => onceLines.push(l) });
  assert.equal(code, 0);
  assert.equal(onceLines.length, 1);
  assert.match(onceLines[0], /goal="status watch goal"/);

  const lines = [];
  let verifyCalls = 0;
  const t = setTimeout(() => fs.writeFileSync(path.join(root, 'cli-change.js'), 'x'), 40);
  try {
    const watchCode = await Promise.race([
      cmdDoneStatusWatch(['--watch', '--interval', '15', '--debounce', '0', '--max-runs', '1'], {
        root,
        maxRuns: 1,
        verify: async () => {
          verifyCalls += 1;
          return { verdict: 'DONE_PASS', goal: 'status watch goal', ms: 2, results: [{ id: 'a', status: 'pass' }] };
        },
        write: (l) => lines.push(l),
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('cmd status watch timed out')), 5000)),
    ]);
    assert.equal(watchCode, 0);
    assert.equal(verifyCalls, 1);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^status \|/);
    assert.match(lines[1], /^DONE_PASS \| 1\/1 checks/);
  } finally {
    clearTimeout(t);
  }
});
