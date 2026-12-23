// wave51-spin-fix.test.mjs — ledger spinner fix (wave-51, audit-trail integrity):
// a task whose latest rating is complete:true AND decision:"stop" is TERMINAL
// for the completion loop — no re-evaluation, no appended ledger rows.
//
// The bug: auto-ses_d72a50403ffesCAGXX0dCGLbrx (owner auto-pin task) said stop
// on 2026-12-19 and the loop re-rated it every ~60s for 41h — 2,652 auto-rate
// rows + 31,824 suite-file rows = 46% of the live ledger — because nothing in
// the loop consumed the rater's own verdict and the task file stays status
// "active" forever (only a queue tick writes "done"; this task is not queued).
//
// Hermetic rules honoured here:
//   - fixture HOME (task file + pin + ledger) set BEFORE any harness import
//     (harness-score/paths capture HOME at import time);
//   - the rater is never spawned: the failing/unrated fixtures use a circular
//     (denied) check, so rateTask returns at the all-rejected branch BEFORE
//     TAP/lock/rater; the terminal fixture never reaches rateTask at all
//     (that is what is under test);
//   - LOCAL_JEV_PORT points at a dead port, so even a regressed guard could
//     not reach a live Laya/Vega endpoint (no LLM calls);
//   - no live state, no queue mutation, no writes outside the fixture HOME
//     and fixture-named TAP paths under /tmp/opencode.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HOME = fs.mkdtempSync('/tmp/opencode/wave51-spin-');
process.env.HOME = HOME;
process.env.HARNESS_SETTLE_MS = '1'; // settleAndRate sleeps SETTLE_MS before rating
process.env.LOCAL_JEV_PORT = '1';    // dead port: a regressed guard cannot reach a live rater
const TASK_DIR = path.join(HOME, 'HARNESS-TASKS');
const LEDGER = path.join(HOME, '.harness-completion.jsonl');
const OBS = path.join(HOME, '.opencode-observability.jsonl');
fs.mkdirSync(TASK_DIR, { recursive: true });
after(() => {
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ }
  // TAP residue can only exist after a regressed-guard run; clear it either way.
  for (const id of ['auto-ses_wave51_fix', 'auto-ses_wave51_failing', 'auto-ses_wave51_unrated']) {
    const base = `auto-${id.replace(/[^\w.-]+/g, '_')}`;
    for (const f of [`/tmp/opencode/${base}.lock`, `/tmp/opencode/${base}.tap`]) {
      try { fs.rmSync(f, { force: true }); } catch { /* best effort */ }
    }
  }
});

// Imports AFTER the fixture HOME is in place: harness-score.mjs captures
// process.env.HOME at module load (TASK_DIR/LEDGER_FILE derive from it).
const { taskFingerprint, taskPolicy } = await import('./harness-score.mjs');
const { settleAndRate, isTerminalVerdict } = await import('../harness/plugins/completion-loop.js');

const tapNames = (taskId) => {
  const base = `auto-${String(taskId).replace(/[^\w.-]+/g, '_')}`;
  return { lock: path.join('/tmp/opencode', `${base}.lock`), tap: path.join('/tmp/opencode', `${base}.tap`) };
};
const clearTapResidue = (taskId) => {
  const { lock, tap } = tapNames(taskId);
  for (const f of [lock, tap]) { try { fs.rmSync(f, { force: true }); } catch { /* best effort */ } }
};

function writeFixture(sessionID, checks) {
  const taskFile = path.join(TASK_DIR, `${sessionID}.json`);
  const task = {
    id: `auto-${sessionID}`, goal: 'wave51 fixture task', sessionID, threshold: 90,
    status: 'active', taskFile, workdir: HOME, checks,
    requireEvidence: false, requireParity: false, parityThreshold: 95,
  };
  fs.writeFileSync(taskFile, `${JSON.stringify(task, null, 2)}\n`);
  const fp = taskFingerprint(task.goal, checks, { workdir: task.workdir, ...taskPolicy(task) });
  fs.writeFileSync(`${taskFile}.pin`, `${JSON.stringify({
    taskId: task.id, sessionID, fingerprint: fp, ...taskPolicy(task),
    approvedAt: '2026-12-21T00:00:00.000Z', pinnedAt: '2026-12-21T00:00:00.000Z',
  }, null, 2)}\n`);
  return { task, fp };
}
const appendRow = (row) => fs.appendFileSync(LEDGER, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
const rowCount = () => (fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8').split('\n').filter((l) => l.trim()).length : 0);

// Twelve runnable checks, mirroring the real auto-pin task's 12-check suite.
// `true` is harmless; the terminal fixture must never reach execution — and if
// a regressed guard did run them, the only cost is 12 `true` spawns plus a
// fixture- ledger row the assertions then catch (dead-port rater, no LLM).
const FIXTURE_CHECKS = Array.from({ length: 12 }, (_, i) => ({ name: `fixture check ${i + 1}`, cmd: 'true', timeoutMs: 5000 }));
// A circular check is denied before execution: rateTask returns at the
// all-rejected branch, before TAP, lock, or rater — the rater-free way to
// prove a non-terminal task still reaches the rating pipeline.
const CIRCULAR_CHECK = [{ name: 'circular', cmd: `node ${path.join(ROOT, 'laya-rate.mjs')} --task wave51-fixture`, timeoutMs: 5000 }];

test('isTerminalVerdict: only complete:true AND decision:"stop" is terminal', () => {
  assert.equal(isTerminalVerdict({ complete: true, decision: 'stop' }), true);
  assert.equal(isTerminalVerdict({ complete: true, decision: 'fix failing checks and rerun' }), false, 'complete beside a fix decision is pending work');
  assert.equal(isTerminalVerdict({ complete: false, decision: 'stop' }), false, 'a withheld verdict is not a stop');
  assert.equal(isTerminalVerdict({ complete: false, decision: 'capture check-output evidence' }), false);
  assert.equal(isTerminalVerdict({ complete: 'true', decision: 'stop' }), false, 'strings are not verdicts');
  assert.equal(isTerminalVerdict(null), false, 'unrated is not terminal');
  assert.equal(isTerminalVerdict(undefined), false);
  assert.equal(isTerminalVerdict({}), false);
});

test('TERMINAL: a complete+stop task is never re-rated — 5 loop cycles, zero rows', async () => {
  const SID = 'ses_wave51_fix';
  const TASK_ID = 'auto-ses_wave51_fix';
  clearTapResidue(TASK_ID);
  const { fp } = writeFixture(SID, FIXTURE_CHECKS);
  appendRow({ sessionID: SID, taskId: TASK_ID, score: 100, threshold: 90, complete: true,
    decision: 'stop', source: 'auto-rate', taskFingerprint: fp, checkCount: 12 });
  assert.equal(rowCount(), 1);
  for (let i = 1; i <= 5; i += 1) {
    const r = await settleAndRate(SID);
    assert.equal(r.terminal, true, `cycle ${i}: the verdict must short-circuit`);
    assert.equal(r.active, true);
    assert.equal(r.score, 100);
    assert.equal(r.below, false, 'terminal keeps the !below drain path working');
    assert.equal(r.latest?.decision, 'stop');
    assert.equal(r.inFlight, undefined);
  }
  assert.equal(rowCount(), 1, 'zero ledger rows appended across 5 cycles');
  const { lock, tap } = tapNames(TASK_ID);
  assert.equal(fs.existsSync(lock), false, 'rateTask never ran: no per-task lock');
  assert.equal(fs.existsSync(tap), false, 'rateTask never ran: no TAP file');
  const obs = fs.existsSync(OBS) ? fs.readFileSync(OBS, 'utf8') : '';
  assert.equal(obs.includes('loop-autorate'), false, 'no settle->rate cycle ran');
});

test('failing verdict is NOT terminal: the loop still evaluates it', async () => {
  const SID = 'ses_wave51_failing';
  const TASK_ID = 'auto-ses_wave51_failing';
  clearTapResidue(TASK_ID);
  const { fp } = writeFixture(SID, CIRCULAR_CHECK);
  appendRow({ sessionID: SID, taskId: TASK_ID, score: 0, threshold: 90, complete: false,
    decision: 'fix failing checks and rerun', source: 'auto-rate', taskFingerprint: fp, checkCount: 1 });
  const r = await settleAndRate(SID);
  assert.ok(!r.terminal, 'a failing verdict must not short-circuit');
  assert.equal(r.active, true);
  assert.equal(r.below, true, 'score 0 stays below the gate — the loop keeps working it');
  assert.equal(r.autoRate?.rated, false);
  assert.ok(Array.isArray(r.autoRate?.waitingOnHuman) && r.autoRate.waitingOnHuman.length >= 1,
    'all-rejected checks surface as waiting-on-human (existing behaviour)');
  const { lock } = tapNames(TASK_ID);
  assert.equal(fs.existsSync(lock), false, 'the all-rejected branch precedes TAP/lock/rater');
});

test('unrated task with a stale stop row is NOT terminal: still evaluated', async () => {
  const SID = 'ses_wave51_unrated';
  const TASK_ID = 'auto-ses_wave51_unrated';
  clearTapResidue(TASK_ID);
  const { fp } = writeFixture(SID, CIRCULAR_CHECK);
  // A stop row for DIFFERENT work (fingerprint mismatch): the re-pin case.
  appendRow({ sessionID: SID, taskId: TASK_ID, score: 100, threshold: 90, complete: true,
    decision: 'stop', source: 'auto-rate', taskFingerprint: 'f'.repeat(32), checkCount: 12 });
  assert.notEqual(fp, 'f'.repeat(32));
  const r = await settleAndRate(SID);
  assert.ok(!r.terminal, 'a stale-fingerprint stop row must not settle current work');
  assert.equal(r.score, 0, 'no matching auto-rate row -> latest null -> score 0');
  assert.equal(r.below, true);
  assert.equal(r.autoRate?.rated, false, 'the loop still reaches the rating pipeline');
});

test('suite-file tagging path + guard placement intact in both plugin copies', async () => {
  const { checkSpec } = await import('../harness/auto-rate.mjs');
  // The 12-check suite-file tagging path is unchanged by this fix: one spec
  // per check, handed to the rater's --suite-file TAP path.
  const specs = FIXTURE_CHECKS.map(checkSpec);
  assert.equal(specs.length, 12);
  assert.ok(specs.every((s) => s.runnable && s.cmd === 'true'));
  const autoSrc = fs.readFileSync(path.join(ROOT, 'harness/auto-rate.mjs'), 'utf8');
  assert.match(autoSrc, /--suite-file/, 'rateTask still rates via the suite-file path');
  assert.match(autoSrc, /toTap\(results\)/, 'rateTask still builds the TAP from executed results');
  for (const rel of ['harness/plugins/completion-loop.js', 'plugins/opencode/completion-loop.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(src, /export function isTerminalVerdict/, `${rel} exports the predicate`);
    const guard = src.indexOf('isTerminalVerdict(before.latest)');
    const rating = src.indexOf('ratingNow.add(sessionID)');
    assert.ok(guard > -1 && rating > -1 && guard < rating, `${rel}: the guard precedes any rating side effect`);
    assert.match(src, /rateTask\(after\.task, \{ sessionID/, `${rel} still rates non-terminal tasks`);
    assert.match(src, /kind: 'loop-terminal'/, `${rel} logs the terminal stop`);
    assert.match(src, /if \(rated\.terminal\)/, `${rel}: tickIdle skips terminal tasks`);
    assert.match(src, /if \(cur\.terminal\)/, `${rel}: the watcher stops on terminal`);
  }
});
