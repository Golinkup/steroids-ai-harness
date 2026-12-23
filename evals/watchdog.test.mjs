// watchdog.test.mjs — hermetic verdict-class tests for scripts/watchdog.mjs.
// Every case runs `watchdog.mjs --fixtures DIR` (no systemctl, no network, no
// repo state): a scripted fixture dir stands in for live probes. Asserts the
// exit-code contract (0 healthy / 1 degraded / 2 critical) and that unreadable
// state yields exit 2 with parseable JSON verdict — never a crash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WATCHDOG = join(ROOT, 'scripts', 'watchdog.mjs');
const SWEEP = join(ROOT, 'scripts', 'agent-sweep.mjs');
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const fresh = (ms = 60e3) => ({ deadlineAt: new Date(Date.now() + 3600e3).toISOString(), lastTick: ago(ms) });

// name, fixture overrides, expected exit/verdict, optional [checkName, status]
const CASES = [
  { name: 'healthy baseline', exit: 0, verdict: 'healthy' },
  { name: 'service inactive', over: { 'is-active.txt': 'inactive\n' }, exit: 2, verdict: 'critical', check: ['service', 'fail'] },
  { name: 'restart flap', over: { 'nrestarts.txt': '4\n' }, exit: 1, verdict: 'degraded', check: ['nrestarts', 'warn'] },
  { name: 'tick stale 3h (work-loop overran)', over: { state: fresh(3 * 3600e3) }, exit: 1, verdict: 'degraded', check: ['worker-state', 'warn'] },
  { name: 'tick wedged 5h', over: { state: fresh(5 * 3600e3) }, exit: 2, verdict: 'critical', check: ['worker-state', 'fail'] },
  { name: 'deadline past', over: { state: { ...fresh(), deadlineAt: ago(3600e3) } }, exit: 1, verdict: 'degraded', check: ['worker-state', 'warn'] },
  { name: 'corrupt worker-state', over: { 'worker-state.json': '{oops' }, exit: 2, verdict: 'critical', check: ['worker-state', 'error'] },
  { name: 'missing worker-state', omit: ['worker-state.json'], exit: 2, verdict: 'critical', check: ['worker-state', 'error'] },
  { name: 'corrupt completion ledger', over: { 'completion-ledger.jsonl': 'this-is-not-json\n' }, exit: 2, verdict: 'critical', check: ['ledger', 'error'] },
  { name: 'ledger silent 48h', over: { 'completion-ledger.jsonl': JSON.stringify({ ts: ago(48 * 3600e3), source: 'auto-rate', score: 100 }) + '\n' }, exit: 1, verdict: 'degraded', check: ['ledger', 'warn'] },
  { name: 'brain unreachable', over: { 'brain-health.txt': 'ERR\n' }, exit: 1, verdict: 'degraded', check: ['brain', 'warn'] },
  { name: 'brain 503', over: { 'brain-health.txt': '503\n' }, exit: 1, verdict: 'degraded', check: ['brain', 'warn'] },
  { name: 'pool exhausted', over: { 'feeder-status.json': JSON.stringify({ poolSize: 128, state: { nextIndex: 128 }, next: null }) }, exit: 1, verdict: 'degraded', check: ['pool', 'warn'] },
  { name: 'pool down to 1', over: { 'feeder-status.json': JSON.stringify({ poolSize: 128, state: { nextIndex: 127 }, next: { id: 'queue-day4-128' } }) }, exit: 1, verdict: 'degraded', check: ['pool', 'warn'] },
  { name: 'stalled agent (45min zero deliverables)', agents: [{ wave: 'wX', dispatchedAt: ago(60 * 60e3), expect: ['no-such-dir-xyz/**'], status: 'running', attempts: 1 }], exit: 1, verdict: 'degraded', check: ['agents', 'warn'] },
  { name: 'corrupt agents ledger', agentsRaw: '{bad', exit: 1, verdict: 'degraded', check: ['agents', 'error'] },
  { name: 'no agents ledger (skip)', check: ['agents', 'skip'], exit: 0, verdict: 'healthy' },
];

for (const c of CASES) {
  test(`watchdog: ${c.name} -> exit ${c.exit}`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'wdog-'));
    try {
      const files = {
        'is-active.txt': 'active\n',
        'nrestarts.txt': '0\n',
        'worker-state.json': JSON.stringify(fresh()),
        'completion-ledger.jsonl': JSON.stringify({ ts: ago(300e3), source: 'auto-rate', score: 100 }) + '\n',
        'feeder-status.json': JSON.stringify({ poolSize: 128, intervalMs: 5100000, state: { nextIndex: 14 }, next: { id: 'queue-day4-15' }, due: false }),
        'brain-health.txt': '200\n',
        ...c.over,
      };
      if (c.over?.state) files['worker-state.json'] = JSON.stringify(c.over.state);
      delete files.state;
      if (c.agentsRaw !== undefined) files['agents.json'] = c.agentsRaw;
      else if (c.agents) files['agents.json'] = JSON.stringify({ agents: c.agents });
      for (const [n, content] of Object.entries(files)) {
        if (c.omit?.includes(n)) continue;
        writeFileSync(join(dir, n), content);
      }
      const r = spawnSync(process.execPath, [WATCHDOG, '--fixtures', dir], { encoding: 'utf8', timeout: 30000 });
      assert.equal(r.status, c.exit, `expected exit ${c.exit}, got ${r.status}; stderr: ${r.stderr}`);
      const v = JSON.parse(r.stdout); // unreadable state must still yield a verdict, never a crash
      assert.equal(v.verdict, c.verdict);
      assert.equal(v.mode, 'fixtures');
      if (c.check) assert.equal(v.checks.find((k) => k.name === c.check[0])?.status, c.check[1], JSON.stringify(v.checks));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('agent-sweep CLI: exit 0 + JSON verdict on a temp ledger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-'));
  try {
    const ledger = join(dir, 'agents.json');
    writeFileSync(ledger, JSON.stringify({ agents: [{ wave: 'wY', dispatchedAt: ago(60e3), expect: ['nope-*'], status: 'running', attempts: 1 }] }));
    const r = spawnSync(process.execPath, [SWEEP, ledger], { encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0);
    const j = JSON.parse(r.stdout);
    assert.ok(Array.isArray(j.failedStalled) && Array.isArray(j.running));
    assert.equal(j.belowSixRule, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agents.schema.json parses and pins the ledger shape', () => {
  const s = JSON.parse(readFileSync(join(ROOT, 'scripts', 'agents.schema.json'), 'utf8'));
  assert.deepEqual(s.required, ['agents']);
  assert.ok(s.properties.agents.items.required.includes('dispatchedAt'));
  assert.ok(s.properties.agents.items.properties.status.description.includes('running'));
});
