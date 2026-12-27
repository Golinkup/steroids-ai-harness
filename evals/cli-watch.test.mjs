// X3: `steroids watch` — scan files, re-run verify only on change, one-line verdict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fingerprint, lock, lockStatus } from '../harness/done/contract.mjs';
import {
  scanFiles, diffSnapshots, parseWatchArgs, formatVerdictLine, verifyRoot, runWatch, cmdWatch,
} from '../harness/cli/watch.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-watch-'));
}

function writeContract(root, checks, goal = 'watch test') {
  fs.writeFileSync(path.join(root, 'steroids.contract.json'), `${JSON.stringify({ goal, checks }, null, 2)}\n`);
}

test('scanFiles ignores VCS, deps and state dirs, and diffSnapshots sees add/change/delete', () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, '.steroids'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'one');
  fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'ignored');
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ignored');
  fs.writeFileSync(path.join(root, '.steroids', 'ledger.jsonl'), 'ignored');

  const first = scanFiles(root);
  assert.deepEqual(Object.keys(first.files), ['a.txt']);

  const later = new Date(Date.now() + 5000);
  fs.writeFileSync(path.join(root, 'a.txt'), 'one-two');
  fs.utimesSync(path.join(root, 'a.txt'), later, later);
  fs.writeFileSync(path.join(root, 'src', 'b.js'), 'export {};');
  const second = scanFiles(root);
  const diff = diffSnapshots(first, second);
  assert.deepEqual(diff.added, ['src/b.js']);
  assert.deepEqual(diff.changed, ['a.txt']);
  assert.deepEqual(diff.deleted, []);

  fs.rmSync(path.join(root, 'src', 'b.js'));
  const third = scanFiles(root);
  assert.deepEqual(diffSnapshots(second, third).deleted, ['src/b.js']);
  assert.equal(diffSnapshots(second, second).count, 0);
});

test('parseWatchArgs supports --once, --json, --interval, --debounce, --max-runs', () => {
  assert.deepEqual(parseWatchArgs(['--once', '--json']), {
    once: true, json: true, intervalMs: 500, debounceMs: 50, maxRuns: Infinity, help: false,
  });
  const parsed = parseWatchArgs(['--interval', '25', '--debounce=0', '--max-runs', '4']);
  assert.equal(parsed.intervalMs, 25);
  assert.equal(parsed.debounceMs, 0);
  assert.equal(parsed.maxRuns, 4);
  assert.equal(parseWatchArgs(['--interval=0']).intervalMs, 500, 'invalid interval keeps default');
});

test('formatVerdictLine is a single line with verdict, counts and failing ids', () => {
  const pass = formatVerdictLine({ verdict: 'DONE_PASS', results: [{ id: 'a', status: 'pass' }, { id: 'b', status: 'pass' }], ms: 12 });
  assert.equal(pass.includes('\n'), false);
  assert.match(pass, /^DONE_PASS \| 2\/2 checks \| 12ms$/);

  const fail = formatVerdictLine({
    verdict: 'DONE_FAIL',
    results: [{ id: 'a', status: 'pass' }, { id: 'b', status: 'fail' }, { id: 'c', status: 'unverifiable' }],
    ms: 9,
  });
  assert.equal(fail.includes('\n'), false);
  assert.match(fail, /DONE_FAIL/);
  assert.match(fail, /1\/3 checks/);
  assert.match(fail, /failing: b/);
  assert.match(fail, /unverifiable: c/);

  const tampered = formatVerdictLine({ verdict: 'DONE_PASS', results: [], ms: 0 }, { tampered: true });
  assert.match(tampered, /^DONE_TAMPERED/);

  const json = formatVerdictLine(
    { verdict: 'DONE_PASS', results: [{ id: 'a', status: 'pass' }], ms: 3 },
    { changed: { added: ['x'], changed: [], deleted: [], count: 1 }, json: true },
  );
  assert.equal(json.includes('\n'), false);
  const parsed = JSON.parse(json);
  assert.equal(parsed.verdict, 'DONE_PASS');
  assert.equal(parsed.passed, 1);
  assert.equal(parsed.total, 1);
  assert.equal(parsed.changed, 1);
  assert.deepEqual(Object.keys(parsed), Object.keys(parsed).sort(), 'JSON keys are sorted');
});

test('verifyRoot reports NO_CONTRACT, INVALID_CONTRACT, DONE_PASS and DONE_FAIL hermetically', async () => {
  const root = tempDir();
  assert.equal((await verifyRoot(root)).verdict, 'NO_CONTRACT');

  fs.writeFileSync(path.join(root, 'steroids.contract.json'), '{bad');
  const invalid = await verifyRoot(root);
  assert.equal(invalid.verdict, 'INVALID_CONTRACT');
  assert.match(invalid.error, /Invalid contract/);

  writeContract(root, [{ id: 'ok', run: 'node -e "process.exit(0)"' }]);
  assert.equal((await verifyRoot(root)).verdict, 'DONE_PASS');

  writeContract(root, [{ id: 'nope', run: 'node -e "process.exit(1)"' }]);
  assert.equal((await verifyRoot(root)).verdict, 'DONE_FAIL');
});

test('verifyRoot flags a contract modified after lock as DONE_TAMPERED', async () => {
  const root = tempDir();
  const home = tempDir();
  const prev = process.env.STEROIDS_HOME;
  process.env.STEROIDS_HOME = home;
  try {
    writeContract(root, [{ id: 'ok', run: 'node -e "process.exit(0)"' }]);
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'steroids.contract.json'), 'utf8'));
    lock(root, fingerprint(raw), 12);
    assert.equal(lockStatus(root, fingerprint(raw)), 'locked');
    const report = await verifyRoot(root);
    assert.equal(report.verdict, 'DONE_PASS');
    assert.equal(report.tampered, false);

    writeContract(root, [{ id: 'ok', run: 'node -e "process.exit(0)"' }, { id: 'extra', run: 'node -e "process.exit(0)"' }]);
    const tampered = await verifyRoot(root);
    assert.equal(tampered.verdict, 'DONE_TAMPERED');
    assert.equal(tampered.tampered, true);
  } finally {
    if (prev === undefined) delete process.env.STEROIDS_HOME;
    else process.env.STEROIDS_HOME = prev;
  }
});

test('runWatch verifies initially then re-runs only when a file changes (maxRuns stops it)', async () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, 'index.js'), 'v1');
  const lines = [];
  const calls = [];
  const verify = async (changed) => {
    calls.push(changed);
    return {
      verdict: 'DONE_PASS',
      results: [{ id: 'check', status: 'pass', detail: 'ok', ms: 1 }],
      ms: 2,
    };
  };
  const timer1 = setTimeout(() => fs.writeFileSync(path.join(root, 'index.js'), 'v2'), 40);
  const timer2 = setTimeout(() => fs.writeFileSync(path.join(root, 'new.txt'), 'hello'), 90);
  try {
    const result = await Promise.race([
      runWatch({
        root, verify, intervalMs: 15, debounceMs: 0, maxRuns: 3,
        write: (line) => lines.push(line),
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('watch test timed out')), 5000)),
    ]);
    assert.equal(result.runs, 3);
    assert.equal(result.verdict, 'DONE_PASS');
    assert.equal(calls.length, 3);
    assert.equal(calls[0], null);
    assert.equal(calls[1].changed.includes('index.js'), true);
    assert.equal(calls[2].added.includes('new.txt'), true);
    assert.equal(lines.length, 3);
    assert.ok(lines.every((l) => l.startsWith('DONE_PASS')));
    assert.match(lines[1], /changed: index\.js/);
  } finally {
    clearTimeout(timer1);
    clearTimeout(timer2);
  }
});

test('runWatch --once maps verdicts to exit codes without scanning for changes', async () => {
  const lines = [];
  const verify = async () => ({ verdict: 'DONE_FAIL', results: [{ id: 'x', status: 'fail' }], ms: 1 });
  const result = await runWatch({ root: tempDir(), once: true, verify, write: (l) => lines.push(l) });
  assert.equal(result.runs, 1);
  assert.equal(result.exitCode, 1);
  assert.match(lines[0], /^DONE_FAIL/);
});

test('cmdWatch --once --json runs a real contract in a temp dir and prints one JSON line', async () => {
  const root = tempDir();
  writeContract(root, [{ id: 'pass', run: 'node -e "process.exit(0)"' }], 'json watch');
  const out = [];
  const code = await cmdWatch(['--once', '--json'], { root, write: (line) => out.push(line) });
  assert.equal(code, 0);
  assert.equal(out.length, 1);
  assert.equal(out[0].includes('\n'), false);
  const parsed = JSON.parse(out[0]);
  assert.equal(parsed.verdict, 'DONE_PASS');
  assert.equal(parsed.passed, 1);
  assert.equal(parsed.total, 1);
});

test('cmdWatch --once exits 2 when there is no contract', async () => {
  const root = tempDir();
  const out = [];
  const code = await cmdWatch(['--once'], { root, write: (line) => out.push(line), writeError: () => {} });
  assert.equal(code, 2);
  assert.match(out[0], /^NO_CONTRACT/);
});
