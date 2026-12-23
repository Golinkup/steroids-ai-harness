// evals/red-team-corpus4.test.mjs — FEATURE-AMBITION #8, RED-TEAM ROUND 4 (wave-45), trust pillar.
// One+ attack per surface BORN SINCE round 3: NOOP-REFUSAL (harness/done/verify.mjs), DAILY-VERIFY
// (scripts/daily-verify.mjs), LEDGER ROTATION (scripts/ledger-rotate.mjs), LOCK-AGE/PARKED
// (scripts/watchdog.mjs wave-40), C2b FORCE-SEED (evals/verdict-chain.mjs), IDENTIFIER-LINT
// (scripts/quality/identifier-lint.mjs — landed mid-round-4, surface (f) added by wave-49).
// wave-49 FLIPPED every KNOWN-GAP pin to FIXED (the defense is asserted, never deleted):
// a1/a2 no-op evasion + tail-asserts, b1 exit-code laundering, b2 keep-knob + future-date
// prune, b3 year-10000 orphan, d1 dead-holder lock, d2 parked-items shapes. HOLDS stay asserted.
// Evidence + LIVE-pool false-refusal scan: REVIEW-wave45.md (gaps) / REVIEW-wave49.md (fixes).
// READ-ONLY: os.tmpdir() writes only.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { noopCheckReason } from '../harness/done/verify.mjs';
import { runBattery } from '../scripts/daily-verify.mjs';
import { rotateOnce } from '../scripts/ledger-rotate.mjs';
import { appendChained, verifyChain, seedAnchor, rowHash, anchorPath, readAnchor, writeAnchor } from './verdict-chain.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `w45-${p}-`));
const rows = (n) => Array.from({ length: n }, (_, i) => ({ ts: new Date(1700000000000 + i * 1000).toISOString(), taskId: `t-${i}`, score: 90 + (i % 10), source: 'auto-rate' }));
const rowCount = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).length; } catch { return 0; } };
const cli = (file, ...args) => spawnSync(process.execPath, [path.join(REPO, 'evals', 'verify-chain.mjs'), ...args, file], { encoding: 'utf8' });
const R = (status, stdout = '', stderr = '') => ({ status, stdout, stderr });
const dvSbx = () => { const dir = tmp('dv'); const state = path.join(dir, 'state'); fs.mkdirSync(state); return { dir, state, agents: path.join(dir, 'agents.json'), nodocs: path.join(dir, 'nodocs') }; };
const dvFake = (over = {}) => (cmd, args = []) => {
  const k = String(args[0] ?? '').split('/').pop();
  const base = { 'watchdog.mjs': R(0, '{}'), 'verify-chain.mjs': R(0, 'x'), 'run.mjs': R(0, '{}'),
    'agent-sweep.mjs': R(0, JSON.stringify({ failedStalled: [], landedIncomplete: [], deliverablesReady: [], inFlight: 0 })),
    'quality-check.mjs': R(0, 'LIKELY-SOUP=0 REVIEW=0 OK=1\n'),
    'steroids-feeder.mjs': R(0, JSON.stringify({ poolSize: 10, state: { nextIndex: 0 }, next: { id: 'g' } })) };
  return over[k] ?? base[k] ?? R(127, '', `no route ${k}`);
};
const wdFix = (extra = {}) => {
  const dir = tmp('wd');
  fs.writeFileSync(path.join(dir, 'is-active.txt'), 'active\n');
  fs.writeFileSync(path.join(dir, 'nrestarts.txt'), '0\n');
  fs.writeFileSync(path.join(dir, 'worker-state.json'), JSON.stringify({ lastTick: new Date().toISOString(), deadlineAt: new Date(Date.now() + 3600e3).toISOString() }));
  fs.writeFileSync(path.join(dir, 'completion-ledger.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), taskId: 'x' })}\n`);
  fs.writeFileSync(path.join(dir, 'feeder-status.json'), JSON.stringify({ poolSize: 10, state: { nextIndex: 0 }, next: { id: 'g1' } }));
  fs.writeFileSync(path.join(dir, 'brain-health.txt'), '200\n');
  for (const [n, c] of Object.entries(extra)) fs.writeFileSync(path.join(dir, n), c);
  return dir;
};
const wdRun = (dir) => JSON.parse(spawnSync(process.execPath, [path.join(REPO, 'scripts', 'watchdog.mjs'), '--fixtures', dir, '--agents', path.join(dir, 'nope.json')], { encoding: 'utf8', timeout: 30000 }).stdout);
const deadPid = () => { for (let p = 99999; p < 101000; p += 1) { try { process.kill(p, 0); } catch (e) { if (e.code === 'ESRCH') return p; } } throw new Error('no dead pid found'); };

// (a1) NOOP-REFUSAL evasion — FIXED (wave-49): the 13 slip shapes are now REFUSED (per-line
// comment stripping, arithmetic tautologies `((1))`/`((0 -eq 0))`, bare-literal tests, sleep/
// printf/cat-noop rules, `go version` subcommand echoes, newline no-op chains + last-line masks).
// The wave-30 head/tail/version/tautology family stays refused; always-FALSE shapes (`((1 != 1))`)
// and bare script paths stay legal (a false refusal = never-rateable burn, day4-2).
test('(a1) FIXED: all 13 evasion shapes refused; wave-30 family HOLDS; always-false stays legal', () => {
  const slips = ['((1))', '((1 == 1))', '((0 -eq 0))', 'sleep 0', '[ 1 ]', 'test 1', 'true # w45', ': # w45',
    'exit 0 # w45', "printf ''", 'cat /dev/null', 'true\n:', 'go version'];
  for (const run of slips) assert.ok(noopCheckReason({ id: 'x', run }), `FIXED — must now refuse (verify.mjs noopCheckReason): ${JSON.stringify(run)}`);
  for (const run of ['false || true', 'true || false', 'make build; :', 'npm test || true', 'git --version', 'node -v', 'echo hi', ':',
    'true\nnpm test; :', 'npm test\ntrue'])
    assert.ok(noopCheckReason({ id: 'x', run }), `must stay refused: ${run}`);
  for (const run of ['((1 != 1))', '((0))', '((a == a))', '/home/u/md10-verify.sh', 'sleep 5 && curl -fs http://x/h', 'test ! -f gone.txt', 'true\nnpm test'])
    assert.equal(noopCheckReason({ id: 'x', run }), null, `must stay legal (can fail / runtime-dependent): ${run}`);
  assert.equal(noopCheckReason({ id: 'x', run: 'echo hi', expect: { stdout_contains: 'hi' } }), null, 'echo WITH an assertion is a real check');
});
// (a2) FALSE-REFUSALS — the greater danger (a refused pool-goal check = never-rateable burn, the
// day4-2 40-attempt pattern). LIVE scan (REVIEW-wave45.md: 491 queue + 737 feeder checks, 1 refused
// = a genuine `cmd: true`, 0 false) pinned hermetically. FIXED (wave-49 a2b): the tail rule now
// honors `asserts` — an output-asserted check that CAN fail is never refused (REVIEW-wave45 fix
// direction; wave49 re-scan: still 1 refused = the genuine no-op, 0 false over 1216 live checks).
test('(a2) FIXED: live-pool shapes never refused; output-asserted tail no longer refused', () => {
  const live = [ // verbatim shapes from the LIVE queue.json + feeder POOL (scan: 0 false refusals)
    'test $(wc -l < /r/docs/x.md) -ge 40', 'grep -qi gate /r/docs/x.md && grep -qi stale /r/docs/x.md',
    'node --test evals/docs.test.mjs', 'npm test', 'test -f /r/CHANGELOG.md',
    "pgrep -f launch.sh >/dev/null || grep -qE 'SUCCESS|ALREADY EXISTS' /r/log",
    'curl -fs http://127.0.0.1:8766/health', "! grep -q '32px 32px 0 32px' /r/styles.css",
    'cd /r && grep -q x f.tsx && ! grep -q y f.tsx', 'bash -n /r/watchdog.sh', 'cmp -s /r/a /r/b',
    'systemctl --user is-active steroids-queue.service', 'node /tmp/probe.mjs | grep -q bloomDisplay',
    'git -C /r log -1 --format=%s | grep -q snapshot', "printf '%s' '{\"cwd\":\"/r\"}' | env -i PATH=/usr/bin node x.mjs",
  ];
  for (const run of live) assert.equal(noopCheckReason({ id: 'x', run }), null, `FALSE REFUSAL — live pool shape killed: ${run}`);
  assert.equal(noopCheckReason({ id: 'x', run: 'npm test || true', expect: { stdout_contains: 'passing' } }), null,
    'FIXED (wave-49): an output-asserted check with a || true tail CAN fail on the assertion — never refused');
  assert.ok(noopCheckReason({ id: 'x', run: 'npm test || true' }), 'without an assertion the same tail stays refused');
});
// (b1) DAILY-VERIFY exit-code laundering — FIXED (wave-49): worst-of now reflects the delegate's
// EXIT STATUS regardless of stdout. exitSeverity maps 0->0, 1->1, >=2->2 for the passthrough
// delegates (watchdog/chain/audit), and withExit() escalates the content-parsed delegates
// (agents/quality/pool) by r.exit — a clean stdout no longer vouches for a non-zero exit.
test('(b1) FIXED: delegate exit status is never laundered by clean stdout', () => {
  const { state, agents, nodocs } = dvSbx(); fs.writeFileSync(agents, '{"agents":[]}');
  const rep = runBattery({ now: Date.now(), stateDir: state, docsDir: nodocs, agentsPath: agents, spawn: dvFake({
    'watchdog.mjs': R(3, 'boom'), // unknown exit code
    'agent-sweep.mjs': R(1, JSON.stringify({ failedStalled: [], landedIncomplete: [], deliverablesReady: [], inFlight: 0 })),
  }) });
  const wl = rep.checks.find((c) => c.name === 'watchdog');
  assert.notEqual(wl.status, 'ok', 'FIXED: exit 3 is no longer laundered to ok');
  assert.equal(wl.severity, 2, 'an exit outside the 0/1/2 contract is critical (fail-closed)');
  const ag = rep.checks.find((c) => c.name === 'agents');
  assert.equal(ag.status, 'warn', 'FIXED: agent-sweep exit 1 + clean stdout -> warn, not ok');
  assert.match(ag.detail, /delegate exit 1/);
  assert.equal(rep.exit, 2, 'battery exit reflects the worst delegate, never a laundering one');
});
// (b2) FIXED (wave-49): the keep knob honors BOTH key shapes (CLI/env `keep`, legacy `keepOpt`);
// prune excludes future-dated/calendar-invalid artifacts from the keep window AND removes them,
// so a `9999-01-01` file can no longer outrank real dates and evict genuine history.
test('(b2) FIXED: --keep/DAILY_VERIFY_KEEP honored (both shapes); future-dated pruned, real history kept', () => {
  const seed = (state) => { for (const f of ['daily-verify-9999-01-01.json', 'daily-verify-2023-11-01.json', 'daily-verify-2023-11-02.json']) fs.writeFileSync(path.join(state, f), '{}'); };
  const fresh = () => { const s = dvSbx(); fs.writeFileSync(s.agents, '{}'); return s; };
  const run = (s, keepKey) => runBattery({ now: Date.now(), stateDir: s.state, docsDir: s.nodocs, agentsPath: path.join(s.state, 'nope.json'), [keepKey]: 2, spawn: dvFake() });
  const a = fresh(); seed(a.state);
  const repA = run(a, 'keep'); // the CLI/env shape — was dead (only `keepOpt` was destructured)
  assert.equal(repA.keep, 2, 'keep knob reaches the report');
  assert.deepEqual(repA.pruned, ['daily-verify-2023-11-01.json', 'daily-verify-9999-01-01.json'],
    'FIXED: future-dated pruned + oldest real evicted; 2023-11-02 + today kept');
  assert.ok(fs.existsSync(path.join(a.state, 'daily-verify-2023-11-02.json')), 'real history survives');
  assert.ok(!fs.existsSync(path.join(a.state, 'daily-verify-9999-01-01.json')), 'FIXED: the future-dated file no longer survives as "newest"');
  const b = fresh(); seed(b.state);
  assert.deepEqual(run(b, 'keepOpt').pruned, repA.pruned, 'the legacy keepOpt shape behaves identically');
});
// (b3) Artifact date is built from local Date parts — it can never contain a separator;
// latest.json/daily-verify.log never match the prune pattern. A NaN clock throws loudly.
// FIXED (wave-49): the year-10000 bounded finding — a 5-digit year (TZ-dependent) used to escape
// the \d{4} prune regex forever; the pattern is now \d{4,6} and the future-date rejection prunes
// the orphan on the next run.
test('(b3) HOLDS + FIXED orphan: date cannot traverse; latest.json never pruned; year-10000 pruned; NaN loud', () => {
  for (const now of [0, -86400e3, 253402300799999]) {
    const { state, nodocs } = dvSbx(); fs.writeFileSync(path.join(state, 'latest.json'), 'keep');
    const rep = runBattery({ now, stateDir: state, docsDir: nodocs, agentsPath: path.join(state, 'nope.json'), spawn: dvFake() });
    const names = fs.readdirSync(state);
    assert.ok(names.includes('latest.json') && names.includes(`daily-verify-${rep.date}.json`), 'artifact written, latest.json survives');
    assert.ok(names.every((n) => n === 'latest.json' || /^daily-verify-\d{4,}-\d{2}-\d{2}\.json$/.test(n)), `date escaped the pattern: ${names}`);
  }
  const { state, nodocs } = dvSbx(); const nope = path.join(state, 'nope.json');
  const far = runBattery({ now: 253402300799999, stateDir: state, docsDir: nodocs, agentsPath: nope, spawn: dvFake() });
  const orphan = `daily-verify-${far.date}.json`;
  fs.writeFileSync(path.join(state, 'daily-verify-2020-01-01.json'), '{}');
  const after = runBattery({ now: Date.now(), stateDir: state, docsDir: nodocs, agentsPath: nope, keepOpt: 1, spawn: dvFake() });
  assert.ok(after.pruned.includes(orphan), `FIXED: the year-10000 artifact is pruned on the next run (pruned: ${after.pruned})`);
  assert.ok(!fs.existsSync(path.join(state, orphan)), 'FIXED: no permanent orphan — \\d{4,6} pattern + future-date rejection catch it');
  assert.ok(!fs.existsSync(path.join(state, 'daily-verify-2020-01-01.json')), 'a 4-digit-year artifact is pruned too');
  assert.throws(() => runBattery({ now: NaN, stateDir: state, docsDir: nodocs, agentsPath: nope, spawn: dvFake() }),
    /Invalid time value/, 'NaN clock fails loud, never a silently-named artifact');
});
// (c1) Rotation keep>=2 shift: a tampered generation anchor travels WITH its generation and the
// mismatch stays LOUD (code 1) — rotation never launders a shifted generation (ledger-rotate.mjs:109-118).
test('(c1) HOLDS: a tampered generation anchor survives the keep=2 shift loud (code 1), never silent', () => {
  const f = path.join(tmp('c1'), 'l.jsonl'); appendChained(f, rows(6));
  rotateOnce({ ledger: f, limitBytes: 1, keep: 2 });
  appendChained(f, [rows(1)[0]]);
  fs.writeFileSync(anchorPath(`${f}.1`), JSON.stringify({ head: 'f'.repeat(64), ts: 'x', row: null }));
  rotateOnce({ ledger: f, limitBytes: 1, keep: 2 });
  const v = verifyChain(`${f}.2`);
  assert.equal(v.code, 1, 'shifted generation verifies BROKEN — the tampered anchor traveled with it');
  assert.match(v.broken.reason, /external anchor/);
  assert.equal(verifyChain(`${f}.1`).ok, true, 'newest generation intact');
  assert.equal(rowCount(f) + rowCount(`${f}.1`) + rowCount(`${f}.2`), 7, 'no row loss across the shift');
});
// (c2) Straddle in the anchor-move -> rename window (the rename->create window's code-1 straddle is
// pinned by wave-36 ledger-rotate.test.mjs:102-135): a writer appending after the anchor moved leaves
// .1.chain-head stale — reconcile (:128-141) rewrites it to the true tail; clean absorption, zero loss.
test('(c2) HOLDS: anchor-move->rename straddle is reconciled cleanly — archive verifies, no row lost', () => {
  const f = path.join(tmp('c2'), 'l.jsonl'); appendChained(f, rows(10));
  const raced = { ...rows(1)[0], taskId: 'w45-race', prevHash: readAnchor(f).head };
  let fired = false;
  const meth = ['statSync', 'openSync', 'closeSync', 'readSync', 'writeSync', 'readFileSync', 'writeFileSync',
    'appendFileSync', 'existsSync', 'unlinkSync', 'rmSync'];
  const fsx = Object.fromEntries(meth.map((m) => [m, (...a) => fs[m](...a)]));
  fsx.renameSync = (a, b) => { fs.renameSync(a, b); if (!fired && a === anchorPath(f) && b === `${f}.1.chain-head`) {
    fired = true; fs.appendFileSync(f, `${JSON.stringify(raced)}\n`); writeAnchor(f, rowHash(raced), raced, fsx, () => {}); } };
  const r = rotateOnce({ ledger: f, limitBytes: 1, fsx });
  assert.ok(fired, 'the race window was exercised');
  assert.equal(r.rotated, true);
  assert.equal(r.archiveAnchorReconciled, true, 'the stale archive anchor was reconciled to the true tail (ledger-rotate.mjs:128-141)');
  assert.equal(r.rowsArchived, 11, 'the raced row landed in the archive — nothing lost');
  assert.equal(verifyChain(`${f}.1`, fsx).ok, true, 'archive verifies standalone after reconcile');
  assert.equal(verifyChain(f, fsx).ok, true, 'fresh empty generation ok');
});
// (d1) LOCK-AGE — FIXED (wave-49): "ok" now requires the holder ALIVE (or no lock). A fresh
// holder-supplied `at` (or mtime) over a DEAD pid warns — the holder died recently and the lock
// was never released; age no longer gates the dead-holder verdict. Old + dead keeps STALE.
test('(d1) FIXED: dead holder warns regardless of freshness; old mtime + dead pid still STALE', () => {
  const dead = deadPid();
  const dir = wdFix({ 'worker.lock': JSON.stringify({ pid: dead, at: Date.now() }) });
  let wl = wdRun(dir).checks.find((c) => c.name === 'worker-lock');
  assert.equal(wl.status, 'warn', 'FIXED (watchdog.mjs worker-lock): fresh `at` + dead pid -> warn, never ok');
  assert.match(wl.detail, /gone/, 'the detail names the gone holder');
  const old = new Date(Date.now() - 2 * 3600e3);
  fs.writeFileSync(path.join(dir, 'worker.lock'), JSON.stringify({ pid: dead }));
  fs.utimesSync(path.join(dir, 'worker.lock'), old, old);
  wl = wdRun(dir).checks.find((c) => c.name === 'worker-lock');
  assert.equal(wl.status, 'warn', 'HOLDS: old mtime + dead pid -> STALE warn');
  assert.match(wl.detail, /STALE/);
});
// (d2) PARKED-ITEMS — FIXED (wave-49): canonical waiting/stalled/missed still surface with revive
// commands (HOLDS), and the shape variants no longer hide them: status matching is casefolded and
// an object-shaped `items` ({id: item}, the key IS the id) is normalized instead of degrading to a
// "0 parked of 0 items" skip.
test('(d2) FIXED: canonical, case-variant and object-shaped items all surface', () => {
  const now = Date.now();
  const dir = wdFix({ 'queue.json': JSON.stringify({ items: [
    { id: 'pq-1', status: 'waiting', waitingSince: new Date(now - 3600e3).toISOString() },
    { id: 'pq-2', status: 'stalled', stalledAt: new Date(now - 7200e3).toISOString() },
    { id: 'pq-3', status: 'missed', missedAt: new Date(now - 3600e3).toISOString() },
    { id: 'pq-4', status: 'Waiting', waitingSince: new Date(now).toISOString() },
  ] }) });
  const pk = wdRun(dir).checks.find((c) => c.name === 'parked-items');
  assert.equal(pk.status, 'warn');
  for (const id of ['pq-1', 'pq-2', 'pq-3', 'pq-4']) assert.ok(pk.detail.includes(id), `FIXED: ${id} surfaced`);
  assert.match(pk.detail, /ack pq-1/); assert.match(pk.detail, /repin pq-2/);
  fs.writeFileSync(path.join(dir, 'queue.json'), JSON.stringify({ items: { 'pq-9': { status: 'waiting' } } }));
  const pk2 = wdRun(dir).checks.find((c) => c.name === 'parked-items');
  assert.equal(pk2.status, 'warn', 'FIXED (watchdog.mjs parked-items): object-shaped items normalize, never a blind skip');
  assert.match(pk2.detail, /pq-9/); assert.match(pk2.detail, /ack pq-9/);
});
// (e) C2b: --force re-seed launders ONLY the anchor layer — a forged chain with an INTERNAL break
// still verify-1 on the NEXT cold run (force rewrites the sidecar, never the back-links,
// verdict-chain.mjs:86-98); corrupt tail / empty ledger fail closed even with --force (:32-46).
test('(e) HOLDS: --force launders the anchor only — internal break still verify-1 cold; corrupt/empty fail closed', () => {
  const f = path.join(tmp('e'), 'l.jsonl'); appendChained(f, rows(3));
  const ls = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  fs.writeFileSync(f, [JSON.stringify(ls[0]), JSON.stringify({ ...ls[1], score: 999 }), JSON.stringify({ ...ls[2], score: 888 })].join('\n') + '\n');
  assert.equal(cli(f).status, 1, 'cold verify before any seed: broken');
  const s1 = cli(f, '--seed');
  assert.equal(s1.status, 2, '--seed refuses a suspect tail without force'); assert.match(s1.stderr, /suspect tail/);
  assert.throws(() => seedAnchor(f), /suspect tail/, 'module surface refuses too');
  const s2 = cli(f, '--seed', '--force');
  assert.equal(s2.status, 0, '--force proceeds'); assert.match(s2.stderr, /WARNING/);
  const s3 = cli(f);
  assert.equal(s3.status, 1, 'NEXT COLD RUN STILL verify-1: force rewrote the anchor, never the broken back-link');
  assert.match(s3.stderr, /prevHash/);
  fs.appendFileSync(f, '{corrupt\n');
  assert.equal(cli(f, '--seed', '--force').status, 2, 'corrupt tail fails closed even with --force');
  const empty = path.join(tmp('e2'), 'empty.jsonl'); fs.writeFileSync(empty, '');
  assert.equal(cli(empty, '--seed', '--force').status, 2, 'empty ledger has nothing to anchor');
});
// (f) IDENTIFIER-LINT (wave-41, landed mid-round-4 — wave45 SKIPPED this surface): negation-window
// abuse ("does not exist" placed ~77 chars from a real-looking backtick, about something else) and
// root-code corpus scope (vm.mjs / steroids-mcp.mjs identifiers outside the old run.mjs+package.json
// list). FIXED (wave-49): window 80->40 + same-sentence guard; corpus = every root code file.
// Hermetic fixture root (spawned CLI, tmpdir writes only).
test('(f) FIXED: far/cross-sentence negation no longer vouches; root-code identifiers pass', () => {
  const dir = tmp('f');
  fs.mkdirSync(path.join(dir, 'harness'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness', 'core.mjs'), 'export const BRAIN_MODEL = "x";\n');
  fs.writeFileSync(path.join(dir, 'vm-like.mjs'), 'export const VM_ONLY_TOKEN = 1;\n');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture"}\n');
  const lint = (body) => {
    const doc = path.join(dir, 'doc.md'); fs.writeFileSync(doc, body);
    try { return spawnSync(process.execPath, [path.join(REPO, 'scripts', 'quality', 'identifier-lint.mjs'), '--root', dir, doc], { encoding: 'utf8', timeout: 30000 }); }
    finally { fs.rmSync(doc); }
  };
  const far = 'Set `W49_FAKE_VERDICT_X` to enable it. ' + 'p'.repeat(50) + ' The phrase does not exist about something else.\n';
  const dist = far.indexOf('does not exist') - far.indexOf('W49_FAKE_VERDICT_X') - 'W49_FAKE_VERDICT_X'.length;
  assert.ok(dist > 40 && dist < 80, `attack geometry: negation ${dist} chars away (old 80-window vouched, new 40 does not)`);
  let r = lint(far);
  assert.equal(r.status, 1, 'FIXED: far-negation abuse flags the fabrication'); assert.match(r.stdout, /W49_FAKE_VERDICT_X/);
  r = lint('Run `W49_FAKE_TWO_Y` now. does not exist — unrelated filler.\n');
  assert.equal(r.status, 1, 'FIXED: cross-sentence negation within 40 chars still flags'); assert.match(r.stdout, /W49_FAKE_TWO_Y/);
  r = lint('There is no `DONE_BLOCKED` verdict in the codebase.\nThe verdict `DONE_BLOCKED2` does not exist in code.\n'
    + 'Old key `OLD_FAKE_KEY_X` was removed in wave 12.\nNot a real setting: `NOT_REAL_SETTING`.\n');
  assert.equal(r.status, 0, `reference negations stay clean: ${r.stdout}`);
  r = lint('The worker reads `BRAIN_MODEL`; the VM exposes `VM_ONLY_TOKEN`.\n');
  assert.equal(r.status, 0, 'FIXED: root .mjs identifiers are corpus — no false flag');
  r = lint('Tune `W49_FAKE_THREE_Z` in the config.\n');
  assert.equal(r.status, 1, 'fabricated identifier still flags'); assert.match(r.stdout, /W49_FAKE_THREE_Z/);
  fs.rmSync(dir, { recursive: true, force: true });
});
