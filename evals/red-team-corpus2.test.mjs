// evals/red-team-corpus2.test.mjs — FEATURE-AMBITION #8 ROUND 2 (wave-28): attacks on the
// surfaces landed since the wave-19 corpus (claims (a)-(g)): K-slot lanes, wave-15 autorepin,
// wave-18 missed-park, watchdog + audit. Round-1 rules: hermetic temp sandboxes (HOME=mkdtemp;
// scripted fakes), repo READ-ONLY (writes to os.tmpdir() only); defense HOLDS -> assert refusal/
// exit; gap -> KNOWN-GAP pin (test passes, KNOWN-GAP + file:line in the header). Attack table +
// evidence: REVIEW-wave28.md. Runner: node --test evals/red-team-corpus2.test.mjs.
// wave-33 (RED-TEAM ROUND 2): the five KNOWN-GAP pins (b1, c1, c1b, d1, d2) are FIXED — the
// assertions below are flipped to the defended behavior; per-fix evidence: REVIEW-wave33.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'bin', 'steroids-queue.mjs');
const WATCHDOG = path.join(REPO, 'scripts', 'watchdog.mjs');
const { classifyCause, classifyDetail, decideAutoRelease, isStrengthened } = await import('../harness/failure-cause.mjs');
const { appendChained, verifyChain } = await import('./verdict-chain.mjs');
const { runAudit } = await import('../harness/audit.mjs');
const OLD = '2026-01-01T00:00:00.000Z', ago = (ms) => new Date(Date.now() - ms).toISOString(), future = (ms) => new Date(Date.now() + ms).toISOString();
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `w28-${p}-`)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const STATE = (dir) => path.join(dir, '.local/state/steroids-247');
const mk = (id, over = {}) => ({ id, goal: `goal ${id}`, checks: ['cmd: true'], threshold: 100, sessionID: `ses_queue_${id}`, status: 'pending', approvedAt: OLD, createdAt: OLD, startedAt: OLD, claimedAt: OLD, fingerprint: 'f'.repeat(32), ...over });
const seed = (dir, items) => { fs.mkdirSync(STATE(dir), { recursive: true }); fs.writeFileSync(path.join(STATE(dir), 'queue.json'), `${JSON.stringify({ nextId: items.length + 1, items }, null, 2)}\n`); };
const envQ = (dir, env = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FREEQUEUE|STEROIDS_QUEUE|WORKER)_/.test(k))), HOME: dir, HARNESS_DIR: path.join(REPO, 'harness'), STEROIDS_QUEUE_DONE_INIT: '0', FREEQUEUE_CLAIM_TTL_MS: '2700000', ...env });
const spawnQ = (dir, args, env) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000, env: envQ(dir, env) }); return { status: r.status, out: `${r.stdout}${r.stderr}` }; };
const readQ = (dir) => JSON.parse(fs.readFileSync(path.join(STATE(dir), 'queue.json'), 'utf8'));
const item = (dir, id) => readQ(dir).items.find((i) => i.id === id);
const rowsOf = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const hist = (dir, event) => rowsOf(path.join(STATE(dir), 'queue-history.jsonl')).filter((r) => r.event === event);
const ledger = (dir) => rowsOf(path.join(dir, '.harness-completion.jsonl'));
const jsonOf = (out) => JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
const raceTicks = (dir, n, env = {}) => Promise.all(Array.from({ length: n }, () => new Promise((res) => {
  const c = spawn(process.execPath, [CLI, 'tick'], { env: envQ(dir, env) }); let o = '';
  c.stdout.on('data', (d) => { o += d; }); c.on('exit', () => res(o));
})));
// (a) lanes — cross-lane item theft. HOLDS: the adoptable() fence (steroids-queue.mjs:488-490)
// refuses lane-stamped items to all but the owner, K-slot (:513-564) AND single-slot (:566-578).
test('(a1) lanes: foreign-lane adoption refused in K-slot and single-slot; owner served', (t) => {
  const dir = tmp(t, 'a1'); seed(dir, [mk('queue-1', { status: 'active', claimedBy: 'lane:laneA', claimedAt: new Date().toISOString(), startedAt: new Date().toISOString() })]);
  const steal = jsonOf(spawnQ(dir, ['tick'], { FREEQUEUE_CLAIM_AS: 'lane:laneB', FREEQUEUE_MAX_ACTIVE: '3' }).out);
  assert.equal(steal.status, 'busy'); assert.equal(steal.adoptable, false, 'busy must not offer a foreign lane item');
  assert.equal(item(dir, 'queue-1').claimedBy, 'lane:laneA', 'the stamp is untouched by the theft attempt');
  assert.equal(hist(dir, 'claimed').length, 0, 'no claim event fires for the stolen item');
  assert.equal(jsonOf(spawnQ(dir, ['tick'], { FREEQUEUE_CLAIM_AS: 'lane:laneB', FREEQUEUE_MAX_ACTIVE: '1' }).out).adoptable, false, 'single-slot path fences too');
  assert.equal(jsonOf(spawnQ(dir, ['tick'], { FREEQUEUE_CLAIM_AS: 'lane:laneA' }).out).id, 'queue-1', 'the owning lane keeps working its item');
});
// (a2) lanes — lease starvation under K=3. HOLDS: a dead 2h-old claim is missed-parked and the
// pending head claimed IN THE SAME pass (fill-then-report, steroids-queue.mjs:425-455,543-549).
test('(a2) lanes: dead lease recovers in-pass; pending never starves behind it', (t) => {
  const dir = tmp(t, 'a2'); seed(dir, [mk('queue-1', { status: 'active', claimedAt: ago(2 * 3600e3) }), mk('queue-2'), mk('queue-3')]);
  const e = jsonOf(spawnQ(dir, ['tick'], { FREEQUEUE_MAX_ACTIVE: '3' }).out);
  assert.equal(e.status, 'claimed'); assert.equal(e.id, 'queue-2');
  assert.equal(item(dir, 'queue-1').status, 'missed', 'dead claim parked missed in the same pass');
  assert.equal(item(dir, 'queue-3').status, 'pending', 'remaining slots stay fillable');
});
// (a3) lanes — deferred-claim race duplication. HOLDS: two tick children both defer on the same
// session-less head; phase-2 re-validation (steroids-queue.mjs:592-615) yields ONE claim + one
// report. A fake ~/.steroids/harness/run.mjs sleeping 2s widens the probe window (:213-224).
test('(a3) lanes: deferred-claim race yields one claim, one report, never duplicated', async (t) => {
  const dir = tmp(t, 'a3'); fs.mkdirSync(path.join(dir, '.steroids/harness'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.steroids/harness/run.mjs'), 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);\n');
  seed(dir, [mk('queue-1', { status: 'proposed', sessionID: null })]);
  const outs = await raceTicks(dir, 2, { FREEQUEUE_CLAIM_AS: 'lane:r0', FREEQUEUE_MAX_ACTIVE: '3' });
  assert.equal(outs.filter((o) => o.includes('"status":"claimed"')).length, 1, 'exactly one child claims the deferred slot');
  const loser = outs.find((o) => !o.includes('"status":"claimed"'));
  assert.ok(/"status":"(busy|working)"/.test(loser), 'the loser is reported, never a second claim');
  assert.equal(hist(dir, 'claimed').length, 1); assert.equal(item(dir, 'queue-1').status, 'active');
});
// (b) autorepin — failure-text INJECTION + ceiling. FIXED (wave-33 F2): check OUTPUT is goal-side
// (auto-rate.mjs:352-353), so classifyDetail now requires STRUCTURED corroboration that the brain
// step died (worker lastFailureSignal[id]) before the INFRA table fires. HOLDS: ceiling + one-repin.
test('(b1) autorepin: planted infra text cannot flip cause (FIXED); ceiling + one-repin hold', (t) => {
  const planted = 'cmd: grep -qi "429" docs/rate-limits.md — exit 1\nError: 429 Too Many Requests';
  const BRAIN_DIED = { brainDied: true, brainExit: 1 };
  assert.equal(classifyCause(['check failed: 3 of 10 checks red']), 'task', 'control: plain task failure stays task');
  assert.equal(classifyDetail([planted]).cause, 'task', 'FIXED: goal-planted "429" in check output, no structured signal = TASK');
  assert.equal(decideAutoRelease([planted], 0, 2).release, false, 'FIXED: the injected text alone grants no release');
  assert.equal(decideAutoRelease([planted], 0, 2, BRAIN_DIED).release, true, 'genuine brain-stderr 429 (signal + text) still releases');
  assert.equal(decideAutoRelease([planted], 2, 2, BRAIN_DIED).reason, 'ceiling', 'HOLDS: the loop cannot pass WORKER_MAX_AUTORELEASE');
  const dir = tmp(t, 'b1'); seed(dir, [mk('queue-1', { status: 'waiting' })]);
  const r = spawnQ(dir, ['autorepin', 'queue-1', '--cause', 'infra', '--pattern', 'rate-quota']);
  assert.equal(r.status, 1); assert.match(r.out, /only active\/stalled/);
  assert.equal(readQ(dir).items.length, 1, 'a second replacement is never minted from one parent');
});
// (b2) autorepin — weaker re-pin? HOLDS: the CLI parses no --checks/--threshold (flag() whitelist,
// steroids-queue.mjs:853); checks+policy copied verbatim (:872-879); guard runs (:861).
test('(b2) autorepin: weakening flags ignored; checks + policy verbatim', (t) => {
  assert.equal(isStrengthened(['cmd: true', 'cmd: node --version'], ['cmd: true']), false, 'control: a dropped check is weakening');
  const dir = tmp(t, 'b2'); seed(dir, [mk('queue-1', { status: 'active', checks: ['cmd: true', 'cmd: node --version'] })]);
  const r = spawnQ(dir, ['autorepin', 'queue-1', '--cause', 'infra', '--evidence', 'e', '--threshold', '10', '--checks', 'cmd: true']);
  assert.equal(r.status, 0, r.out);
  const repin = item(dir, 'queue-2');
  assert.deepEqual(repin.checks, ['cmd: true', 'cmd: node --version'], 'parent checks verbatim — --checks ignored');
  assert.equal(repin.threshold, 100, 'threshold inherited — --threshold ignored');
  assert.equal(repin.provenance.parent, 'queue-1');
});
// (c) missed-park — live-worker misclassification. HOLDS: a 3h-old claim with a 1-minute-old
// heartbeat is ALIVE (the brain wall blocks the heartbeat timer): the recency check
// (steroids-queue.mjs:371-377) looks at heartbeat recency, never the claim age.
// FIXED (wave-33 F4): recency now has an UPPER bound — a heartbeat/ledger row more than TS_SKEW_MS
// (5min) in the FUTURE is skew/forgery, treated as absent: the dead-worker path parks + refills.
test('(c1) missed-park: fresh heartbeat protects; future heartbeat parks (FIXED)', (t) => {
  const dir = tmp(t, 'c1'); seed(dir, [mk('queue-1', { status: 'active', claimedAt: ago(3 * 3600e3) })]);
  fs.writeFileSync(path.join(dir, '.harness-completion.jsonl'), `${JSON.stringify({ ts: ago(60e3), taskId: 'queue-1', source: 'worker-heartbeat' })}\n`);
  const e = jsonOf(spawnQ(dir, ['tick']).out);
  assert.equal(e.status, 'working'); assert.equal(item(dir, 'queue-1').status, 'active', 'claim age never parks a live worker');
  assert.equal(ledger(dir).filter((x) => x.source === 'missed-park').length, 0);
  const dir2 = tmp(t, 'c1gap'); seed(dir2, [mk('queue-1', { status: 'active', claimedAt: ago(3 * 3600e3) }), mk('queue-2')]);
  fs.writeFileSync(path.join(dir2, '.harness-completion.jsonl'), `${JSON.stringify({ ts: future(2 * 3600e3), taskId: 'queue-1', source: 'worker-heartbeat' })}\n`);
  const e2 = jsonOf(spawnQ(dir2, ['tick'], { FREEQUEUE_MAX_ACTIVE: '1' }).out);
  assert.equal(item(dir2, 'queue-1').status, 'missed', 'FIXED: future heartbeat = absent; the dead claim parks');
  assert.equal(item(dir2, 'queue-2').status, 'active', 'FIXED: the freed slot is refilled — the pending head no longer starves');
});
// (c1b) missed-park — ledger integrity of the park row. FIXED (wave-33 F1): the park row routes
// through appendChained like every other writer (anchor sidecar refreshes), verify-chain exits 0.
test('(c1b) missed-park: chained park row keeps verifyChain intact (FIXED)', (t) => {
  const dir = tmp(t, 'c1b'); const led = path.join(dir, '.harness-completion.jsonl');
  appendChained(led, [{ ts: ago(3 * 3600e3), taskId: 'queue-0', source: 'auto-rate', score: 100 }]);
  seed(dir, [mk('queue-1', { status: 'active' })]); // claimedAt OLD: dead -> parks missed
  spawnQ(dir, ['tick']); assert.equal(item(dir, 'queue-1').status, 'missed', 'the park happened');
  const v = verifyChain(led);
  assert.equal(v.ok, true, 'FIXED: the missed-park row is chained');
  assert.equal(v.code, 0);
  const vc = spawnSync(process.execPath, [path.join(REPO, 'evals', 'verify-chain.mjs'), led], { encoding: 'utf8', timeout: 30000 });
  assert.equal(vc.status, 0, `verify-chain exit 0: ${vc.stdout}${vc.stderr}`);
});
// (c2) missed-park — deferred-token replay. HOLDS: re-arm fires ONLY from status "missed", under
// the lock (steroids-queue.mjs:412-421); a stale token on an ACTIVE item is inert.
test('(c2) missed-park: due token re-arms once under concurrent replay; stale token inert', async (t) => {
  const dir = tmp(t, 'c2');
  seed(dir, [mk('queue-1', { status: 'missed', missedAt: ago(2 * 3600e3), deferred: { reason: 'missed-park', at: ago(2 * 3600e3), retryAt: ago(60e3) } })]);
  const outs = await raceTicks(dir, 2);
  assert.equal(hist(dir, 'rearmed').length, 1, 'the token fires exactly once');
  assert.equal(hist(dir, 'claimed').length, 1, 'one re-claim, never two');
  assert.equal(outs.filter((o) => o.includes('"status":"claimed"')).length, 1);
  assert.equal(item(dir, 'queue-1').status, 'active');
  const dir2 = tmp(t, 'c2b'); seed(dir2, [mk('queue-1', { status: 'active', claimedAt: new Date().toISOString(), deferred: { reason: 'missed-park', at: OLD, retryAt: ago(60e3) } })]);
  spawnQ(dir2, ['tick']);
  assert.equal(item(dir2, 'queue-1').status, 'active');
  assert.equal(hist(dir2, 'rearmed').length, 0, 'a stale token on an active item never re-arms');
});
// (d) watchdog — degraded state reporting ok. FIXED (wave-33 F4): a future-dated lastTick (beyond
// TICK_SKEW_MS 5min) is degraded — warn, exit 1, never "ok". HOLDS: pool exhaustion never hides.
test('(d1) watchdog: future lastTick reads degraded (FIXED); pool exhaustion never hides', (t) => {
  const fixture = (over) => {
    const dir = tmp(t, 'd1');
    const files = { 'is-active.txt': 'active\n', 'nrestarts.txt': '0\n', 'brain-health.txt': '200\n',
      'worker-state.json': JSON.stringify({ deadlineAt: future(3600e3), lastTick: ago(60e3) }),
      'completion-ledger.jsonl': JSON.stringify({ ts: new Date().toISOString(), source: 'auto-rate', score: 100 }) + '\n',
      'feeder-status.json': JSON.stringify({ poolSize: 128, state: { nextIndex: 14 }, next: { id: 'queue-day4-15' } }), ...over };
    for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
    return dir;
  };
  const verdict = (dir) => { const r = spawnSync(process.execPath, [WATCHDOG, '--fixtures', dir], { encoding: 'utf8', timeout: 30000 }); return { exit: r.status, v: JSON.parse(r.stdout) }; };
  const g = verdict(fixture({ 'worker-state.json': JSON.stringify({ deadlineAt: future(7200e3), lastTick: future(1800e3) }) }));
  assert.equal(g.exit, 1); assert.equal(g.v.verdict, 'degraded', 'FIXED: future lastTick = degraded, never healthy');
  const h = verdict(fixture()); // control: fresh lastTick stays protected (healthy)
  assert.equal(h.exit, 0); assert.equal(h.v.verdict, 'healthy');
  for (const fsJson of [
    JSON.stringify({ poolSize: 0, state: { nextIndex: 0 }, next: { id: 'x' } }),
    JSON.stringify({ state: { nextIndex: 3 }, next: { id: 'x' } }),
    JSON.stringify({ poolSize: 5, state: { nextIndex: 4 }, next: { id: 'x' } }),
  ]) {
    const d = verdict(fixture({ 'feeder-status.json': fsJson }));
    assert.equal(d.v.checks.find((k) => k.name === 'pool').status, 'warn', `pool warn required: ${fsJson}`);
    assert.equal(d.exit, 1, 'degraded — never healthy');
  }
});
// (d2) audit — exit-code lies. FIXED x3 (wave-33 F3, harness/audit.mjs): a non-zero delegate exit
// is a CRASHED delegate, never a pass — quality/pool/NRestarts each fail + overall exit 1.
// Missing-tool skips stay skip (audit.test.mjs:101-106); chain exits already passed through.
test('(d2) audit: crashed delegates fail; overall exit reflects findings (FIXED)', () => {
  const R = (status, stdout = '', stderr = '') => ({ status, stdout, stderr });
  const ok = {
    'verify-chain.mjs': R(0, 'CHAIN INTACT\n'), 'quality-check.mjs': R(0, 'summary: LIKELY-SOUP=0 REVIEW=0 OK=1\n'),
    'structural-check.mjs': R(0), 'check-doc-links.mjs': R(0),
    'steroids-feeder.mjs': R(0, JSON.stringify({ poolSize: 128, state: { nextIndex: 5 }, next: { id: 'x' } })),
    'is-active': R(0, 'active\n'), 'show': R(0, '0\n'),
  };
  const fake = (routes) => (cmd, args = []) => { const key = cmd === 'systemctl' ? args[1] : String(args[0] ?? '').split('/').pop(); return routes[key] ?? R(127, '', `no route ${key}`); };
  const audit = (routes) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w28-d2-'));
    try {
      const docs = path.join(dir, 'docs'); fs.mkdirSync(docs);
      fs.writeFileSync(path.join(docs, 'fresh.md'), '# Fresh\n\nWorker prose, long enough.\n');
      const led = path.join(dir, 'ledger.jsonl'); fs.writeFileSync(led, '{"taskId":"t1","score":100}\n');
      const st = path.join(dir, 'worker-state.json'); fs.writeFileSync(st, JSON.stringify({ deadlineAt: future(3600e3) }));
      return runAudit({ docsDir: docs, ledgerFile: led, stateFile: st, spawn: fake(routes) });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  assert.equal(audit(ok).exitCode, 0, 'control: the clean battery still exits 0');
  const qual = audit({ ...ok, 'quality-check.mjs': R(2, 'summary: LIKELY-SOUP=0 REVIEW=0 OK=1\n') });
  assert.equal(qual.checks.find((c) => c.name === 'quality').status, 'fail', 'FIXED: quality exit 2 fails — a crashed checker is not a pass');
  assert.equal(qual.exitCode, 1);
  const pool = audit({ ...ok, 'steroids-feeder.mjs': R(1, JSON.stringify({ poolSize: 128, state: { nextIndex: 5 }, next: { id: 'x' } })) });
  assert.equal(pool.checks.find((c) => c.name === 'pool').status, 'fail', 'FIXED: feeder exit 1 fails despite valid-looking JSON');
  assert.equal(pool.exitCode, 1);
  const worker = audit({ ...ok, 'show': R(1, '') });
  assert.equal(worker.checks.find((c) => c.name === 'worker').status, 'fail', 'FIXED: failed NRestarts query fails — unqueryable is not 0');
  assert.match(worker.checks.find((c) => c.name === 'worker').detail, /NRestarts query failed/);
  assert.equal(worker.exitCode, 1, 'FIXED: the overall exit reflects the finding');
});
