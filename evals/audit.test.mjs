// audit.test.mjs — FEATURE-AMBITION #7: hermetic verdict-class tests for the
// run.mjs audit battery. Mocked spawn + tmp service/state fixtures only: no
// systemctl, no live worker/feeder, no network, no writes outside the temp dir.
// Exit codes pinned exactly: 0 clean · 1 findings · 2 critical.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAudit, sinceMsOf } from '../harness/audit.mjs';

const NOW = 1703000000000;
const R = (status, stdout = '', stderr = '') => ({ status, stdout, stderr });
const okRoutes = () => ({
  'verify-chain.mjs': R(0, 'CHAIN INTACT — 3 chained row(s)\n'),
  'quality-check.mjs': R(0, 'summary: LIKELY-SOUP=0 REVIEW=0 OK=1\n'),
  'structural-check.mjs': R(0), 'check-doc-links.mjs': R(0),
  'steroids-feeder.mjs': R(0, JSON.stringify({ state: { nextIndex: 5 }, poolSize: 128, next: { id: 'day4-9' } })),
  'is-active': R(0, 'active\n'), 'show': R(0, '0\n'),
});
// Fake spawnSync: routes by script basename or systemctl subcommand, records calls.
const fakeSpawn = (routes, calls) => (cmd, args = []) => {
  const key = cmd === 'systemctl' ? args[1] : String(args[0] ?? '').split('/').pop(); // ['--user', <sub>, ...]
  calls.push(key);
  const hit = routes[key];
  if (hit === undefined) return R(127, '', `no route ${key}`);
  if (hit === 'ENOENT') { const e = new Error(`spawn ${key} ENOENT`); e.code = 'ENOENT'; return { status: null, stdout: '', stderr: '', error: e }; }
  return hit;
};
function sandbox(deadlineOffsetMs = 3600e3) {
  const dir = mkdtempSync(join(tmpdir(), 'audit-wave22-'));
  const docs = join(dir, 'docs'); mkdirSync(docs);
  const fresh = join(docs, 'fresh.md'); writeFileSync(fresh, '# Fresh\n\nWorker prose, long enough.\n');
  const old = join(docs, 'old.md'); writeFileSync(old, '# Old\n\nOlder prose.\n');
  utimesSync(fresh, new Date(NOW - 60e3), new Date(NOW - 60e3));
  const past = new Date(NOW - 72 * 3600e3); utimesSync(old, past, past);
  const ledger = join(dir, 'ledger.jsonl');
  writeFileSync(ledger, '{"taskId":"t1","score":100}\n{"taskId":"t2","score":100}\n{"taskId":"t3","score":100}\n');
  const stateFile = join(dir, 'worker-state.json');
  writeFileSync(stateFile, JSON.stringify({ deadlineAt: new Date(NOW + deadlineOffsetMs).toISOString() }));
  return { dir, docs, ledger, stateFile };
}
const audit = (sbx, routes = okRoutes(), over = {}) => {
  const calls = [];
  const report = runAudit({ now: NOW, docsDir: sbx.docs, ledgerFile: sbx.ledger, stateFile: sbx.stateFile, ...over, spawn: fakeSpawn(routes, calls) });
  return { report, calls };
};
const check = (report, name) => report.checks.find((c) => c.name === name);

test('clean battery: exit 0, every check passes, all five scripts delegated to', () => {
  const { report, calls } = audit(sandbox());
  assert.equal(report.exitCode, 0, JSON.stringify(report.checks));
  assert.deepEqual(report.checks.map((c) => [c.name, c.status]), [
    ['chain', 'pass'], ['quality', 'pass'], ['structural', 'pass'], ['doclinks', 'pass'],
    ['pool', 'pass'], ['worker', 'pass'], ['ledger', 'pass'],
  ]);
  for (const s of ['verify-chain.mjs', 'quality-check.mjs', 'structural-check.mjs', 'check-doc-links.mjs', 'steroids-feeder.mjs'])
    assert.ok(calls.includes(s), `audit must delegate to ${s}, not reinvent it`);
});

test('verify-chain exit passthrough: 1 -> findings (exit 1), 2 -> critical (exit 2)', () => {
  const sbx = sandbox();
  const a = audit(sbx, { ...okRoutes(), 'verify-chain.mjs': R(1, '', 'CHAIN BROKEN at row 3') }).report;
  assert.equal(a.exitCode, 1);
  assert.equal(check(a, 'chain').status, 'fail');
  const b = audit(sbx, { ...okRoutes(), 'verify-chain.mjs': R(2, '', 'VERIFY FAILED (unreadable)') }).report;
  assert.equal(b.exitCode, 2);
  assert.equal(check(b, 'chain').status, 'critical');
});

test('doc set: LIKELY-SOUP summary, structural exit 1, doc-links exit 1 each fail', () => {
  const sbx = sandbox();
  const soup = audit(sbx, { ...okRoutes(), 'quality-check.mjs': R(0, 'summary: LIKELY-SOUP=1 REVIEW=0 OK=0\n') }).report;
  assert.equal(check(soup, 'quality').status, 'fail');
  assert.equal(soup.exitCode, 1);
  const struct = audit(sbx, { ...okRoutes(), 'structural-check.mjs': R(1, '', 'FAIL: unbalanced code fence') }).report;
  assert.equal(check(struct, 'structural').status, 'fail');
  const links = audit(sbx, { ...okRoutes(), 'check-doc-links.mjs': R(1, '', 'fresh.md -> x.md (missing file)') }).report;
  assert.equal(check(links, 'doclinks').status, 'fail');
  assert.equal(links.exitCode, 1);
});

test('pool: exhausted (remaining 0, next NONE) fails; healthy pool reports next id', () => {
  const dry = audit(sandbox(), { ...okRoutes(), 'steroids-feeder.mjs': R(0, JSON.stringify({ state: { nextIndex: 128 }, poolSize: 128, next: null })) }).report;
  assert.equal(check(dry, 'pool').status, 'fail');
  assert.match(check(dry, 'pool').detail, /NONE \(exhausted\)/);
  assert.equal(dry.exitCode, 1);
  const healthy = audit(sandbox()).report;
  assert.match(check(healthy, 'pool').detail, /next=day4-9/);
});

test('worker: inactive, restart storm, expired deadline each fail', () => {
  const sbx = sandbox();
  assert.equal(check(audit(sbx, { ...okRoutes(), 'is-active': R(3, 'inactive\n') }).report, 'worker').status, 'fail');
  assert.equal(check(audit(sbx, { ...okRoutes(), show: R(0, '42\n') }).report, 'worker').status, 'fail');
  const stale = audit(sandbox(-3600e3)).report; // deadline expired 1h before NOW
  assert.equal(check(stale, 'worker').status, 'fail');
  assert.match(check(stale, 'worker').detail, /deadline expired/);
});

test('missing tool (systemctl ENOENT) skips the worker check, does not crash', () => {
  const { report } = audit(sandbox(), { ...okRoutes(), 'is-active': 'ENOENT' });
  assert.equal(check(report, 'worker').status, 'skip');
  assert.match(check(report, 'worker').detail, /ENOENT/);
  assert.equal(report.exitCode, 0);
});

test('--since filter: no docs newer than the cutoff skips the doc trio', () => {
  const { report } = audit(sandbox(), okRoutes(), { sinceMs: NOW }); // fresh.md is 60s older
  for (const n of ['quality', 'structural', 'doclinks']) assert.equal(check(report, n).status, 'skip', n);
  assert.equal(report.exitCode, 0);
});

test('ledger growth: empty ledger and oversized ledger both fail', () => {
  const sbx = sandbox();
  writeFileSync(sbx.ledger, '');
  assert.equal(check(audit(sbx).report, 'ledger').status, 'fail');
  const big = audit(sandbox(), okRoutes(), { ledgerMaxBytes: 10 }).report;
  assert.equal(check(big, 'ledger').status, 'fail');
  assert.match(check(big, 'ledger').detail, /rotation due/);
});

test('sinceMsOf: default one tick ago, epoch passthrough, ISO parse, garbage default', () => {
  assert.equal(sinceMsOf(undefined, NOW), NOW - 3 * 3600e3);
  assert.equal(sinceMsOf('12345', NOW), 12345);
  assert.equal(sinceMsOf(new Date(NOW - 1000).toISOString(), NOW), NOW - 1000);
  assert.equal(sinceMsOf('garbage', NOW), NOW - 3 * 3600e3);
});
