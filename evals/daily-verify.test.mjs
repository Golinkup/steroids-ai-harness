// daily-verify.test.mjs — hermetic verdict-class tests for scripts/daily-verify.mjs.
// Mocked spawn (routes by script basename — the audit.test.mjs pattern) + tmp
// fixture dirs only: no systemctl, no live worker/feeder/brain, no network,
// no writes outside the temp dir (the real state dir is never touched).
// Exit codes pinned exactly: worst-of the battery (0 healthy / 1 degraded / 2 critical).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBattery } from '../scripts/daily-verify.mjs';

const NOW = 1703000000000; // fixed clock: docs mtime + artifact date are deterministic
const dateOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const R = (status, stdout = '', stderr = '') => ({ status, stdout, stderr });
const okRoutes = () => ({
  'watchdog.mjs': R(0, JSON.stringify({ verdict: 'healthy' })),
  'verify-chain.mjs': R(0, 'CHAIN INTACT — 3 chained row(s)\n'),
  'run.mjs': R(0, JSON.stringify({ exitCode: 0, checks: [{ name: 'chain', status: 'pass' }] })),
  'agent-sweep.mjs': R(0, JSON.stringify({ failedStalled: [], landedIncomplete: [], deliverablesReady: [], inFlight: 2 })),
  'quality-check.mjs': R(0, 'summary: LIKELY-SOUP=0 REVIEW=0 OK=1\n'),
  'steroids-feeder.mjs': R(0, JSON.stringify({ poolSize: 128, state: { nextIndex: 5 }, next: { id: 'g-6' } })),
});
// Fake spawnSync: routes by script basename, records calls, never touches disk.
const fakeSpawn = (routes, calls) => (cmd, args = []) => {
  const key = String(args[0] ?? '').split('/').pop();
  calls.push(key);
  const hit = routes[key];
  if (hit === undefined) return R(127, '', `no route ${key}`);
  if (hit === 'ENOENT') { const e = new Error(`spawn ${key} ENOENT`); e.code = 'ENOENT'; return { status: null, stdout: '', stderr: '', error: e }; }
  return hit;
};
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'daily-verify-wave38-'));
  const state = join(dir, 'state'); mkdirSync(state);
  const docs = join(dir, 'docs'); mkdirSync(docs);
  const fresh = join(docs, 'fresh.md'); writeFileSync(fresh, '# Fresh\n\nWorker prose, long enough.\n');
  utimesSync(fresh, new Date(NOW - 60e3), new Date(NOW - 60e3));
  const old = join(docs, 'old.md'); writeFileSync(old, '# Old\n\nOlder prose.\n');
  utimesSync(old, new Date(NOW - 48 * 3600e3), new Date(NOW - 48 * 3600e3));
  return { dir, state, docs, agents: join(dir, 'agents.json') }; // agents.json absent by default
}
const battery = (sbx, routes = okRoutes(), over = {}) => {
  const calls = [];
  const report = runBattery({ now: NOW, stateDir: sbx.state, docsDir: sbx.docs, agentsPath: sbx.agents, ...over, spawn: fakeSpawn(routes, calls) });
  return { report, calls };
};
const check = (report, name) => report.checks.find((c) => c.name === name);
const datedFiles = (dir) => readdirSync(dir).filter((f) => /^daily-verify-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();

test('all-green: exit 0; dated artifact + latest.json written; delegates to every script, not reinvents them', () => {
  const sbx = sandbox();
  const { report, calls } = battery(sbx);
  assert.equal(report.exit, 0);
  assert.equal(report.verdict, 'healthy');
  assert.equal(report.version, 1);
  for (const s of ['watchdog.mjs', 'verify-chain.mjs', 'run.mjs', 'quality-check.mjs', 'steroids-feeder.mjs'])
    assert.ok(calls.includes(s), `battery must delegate to ${s}, not reinvent it`);
  assert.ok(!calls.includes('agent-sweep.mjs'), 'missing agents ledger => no spawn at all');
  assert.equal(check(report, 'agents').status, 'skip'); // missing agents.json skips, never fails
  const file = join(sbx.state, `daily-verify-${dateOf(NOW)}.json`);
  assert.ok(existsSync(file), 'dated artifact written');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).verdict, 'healthy');
  assert.deepEqual(readFileSync(join(sbx.state, 'latest.json'), 'utf8'), readFileSync(file, 'utf8'), 'latest.json is a copy of the run');
});

test('worst-of classes: chain 1 -> degraded, chain 2 -> critical, worst wins over degraded siblings', () => {
  const sbx = sandbox();
  const a = battery(sbx, { ...okRoutes(), 'verify-chain.mjs': R(1, '', 'CHAIN BROKEN at row 3') }).report;
  assert.equal(a.exit, 1);
  assert.equal(a.verdict, 'degraded');
  assert.equal(check(a, 'chain').status, 'warn'); // severity 1 = warn; exit 2 = fail
  const b = battery(sbx, { ...okRoutes(), 'verify-chain.mjs': R(2, '', 'VERIFY FAILED (unreadable)') }).report;
  assert.equal(b.exit, 2);
  assert.equal(b.verdict, 'critical');
  const c = battery(sbx, { ...okRoutes(), 'watchdog.mjs': R(1, JSON.stringify({ verdict: 'degraded' })), 'verify-chain.mjs': R(2, '', 'x') }).report;
  assert.equal(c.exit, 2, 'critical beats degraded');
});

test('quality LIKELY-SOUP>0 and pool low/exhausted each degrade to 1', () => {
  const sbx = sandbox();
  const a = battery(sbx, { ...okRoutes(), 'quality-check.mjs': R(0, 'summary: LIKELY-SOUP=2 REVIEW=0 OK=1\n') }).report;
  assert.equal(a.exit, 1);
  assert.equal(check(a, 'quality').status, 'warn');
  const b = battery(sbx, { ...okRoutes(), 'steroids-feeder.mjs': R(0, JSON.stringify({ poolSize: 128, state: { nextIndex: 127 }, next: { id: 'g-128' } })) }).report;
  assert.equal(b.exit, 1);
  assert.match(check(b, 'pool').detail, /1 left/);
  const c = battery(sbx, { ...okRoutes(), 'steroids-feeder.mjs': R(0, JSON.stringify({ poolSize: 128, state: { nextIndex: 128 }, next: null })) }).report;
  assert.equal(c.exit, 1);
  assert.match(check(c, 'pool').detail, /EXHAUSTED/);
});

test('agents verdict: stalled agent -> degraded and named; clean verdict -> 0', () => {
  const sbx = sandbox();
  writeFileSync(sbx.agents, JSON.stringify({ agents: [] }));
  const a = battery(sbx, { ...okRoutes(), 'agent-sweep.mjs': R(0, JSON.stringify({ failedStalled: [{ wave: 'wX' }], landedIncomplete: [], deliverablesReady: [], inFlight: 0 })) }).report;
  assert.equal(a.exit, 1);
  assert.match(check(a, 'agents').detail, /wX/);
  const b = battery(sbx, { ...okRoutes(), 'agent-sweep.mjs': R(0, JSON.stringify({ failedStalled: [], landedIncomplete: [], deliverablesReady: [], inFlight: 3 })) }).report;
  assert.equal(b.exit, 0);
  assert.equal(check(b, 'agents').status, 'ok');
});

test('unreadable delegate -> degraded, never a crash; artifact still written', () => {
  const sbx = sandbox();
  const { report } = battery(sbx, { ...okRoutes(), 'watchdog.mjs': 'ENOENT' });
  assert.equal(report.exit, 1, 'spawn failure degrades, does not crash');
  assert.equal(check(report, 'watchdog').status, 'error');
  assert.ok(existsSync(join(sbx.state, `daily-verify-${dateOf(NOW)}.json`)), 'artifact written despite the broken delegate');
  const sbx2 = sandbox(); // unparseable agent-sweep verdict also degrades
  writeFileSync(sbx2.agents, '{}');
  const r2 = battery(sbx2, { ...okRoutes(), 'agent-sweep.mjs': R(0, '{bad json') }).report;
  assert.equal(r2.exit, 1);
  assert.equal(check(r2, 'agents').status, 'error');
});

test('prune rule: keep newest 14 dated artifacts; latest.json + non-dated files untouched', () => {
  const sbx = sandbox();
  const old = [];
  for (let i = 1; i <= 16; i++) { // 16 pre-existing dated artifacts, all before NOW's date
    const f = `daily-verify-2023-11-${String(i).padStart(2, '0')}.json`;
    writeFileSync(join(sbx.state, f), '{}');
    old.push(f);
  }
  writeFileSync(join(sbx.state, 'latest.json'), 'stale');
  writeFileSync(join(sbx.state, 'daily-verify.log'), 'log');
  const { report } = battery(sbx, okRoutes(), { keep: 14 });
  // 16 old + today = 17 candidates; keep 14 (today counts) => 3 oldest pruned
  assert.deepEqual(report.pruned, old.slice(0, 3));
  for (const f of old.slice(0, 3)) assert.ok(!existsSync(join(sbx.state, f)), `${f} pruned`);
  for (const f of old.slice(3)) assert.ok(existsSync(join(sbx.state, f)), `${f} kept`);
  assert.equal(datedFiles(sbx.state).length, 14);
  assert.ok(existsSync(join(sbx.state, 'latest.json')), 'latest.json never pruned');
  assert.ok(existsSync(join(sbx.state, 'daily-verify.log')), 'non-dated files never pruned');
});

test('same-day rerun: one dated artifact (overwrite), latest.json tracks newest, no prune', () => {
  const sbx = sandbox();
  battery(sbx);
  const r2 = battery(sbx, { ...okRoutes(), 'verify-chain.mjs': R(1, '', 'broken') });
  assert.equal(datedFiles(sbx.state).length, 1, 'same-day rerun overwrites, never multiplies');
  assert.deepEqual(r2.report.pruned, []);
  assert.equal(JSON.parse(readFileSync(join(sbx.state, 'latest.json'), 'utf8')).exit, 1, 'latest.json reflects the newest run');
});
