// worker-semantics.test.mjs — pins the 2026-12-18 landed worker semantics that
// wave-2 EDIT-AUDIT found with ZERO test coverage (diff vs
// bin/steroids-worker.mjs.bak-20261218-0114):
//
//   [1] brain success gate                -> brain-semantics.test.mjs (other file)
//   [2] brain wall = LOOP_AGENT_TIMEOUT_MS override, else 660000 floor -> pinned
//       at the bottom (now lives in shared scripts/loop-wall.mjs wallMs())
//   [3] cap branches call release(why): state.cappedIds[id]=why + clears the hold
//   [4] decide() refuses re-adoption when state.cappedIds[tick.id||tick.activeId]
//   [5] decide() clears a held id on not-pending
//   [6] goalAttempts increments AFTER the calls/cost cap checks (regression pin)
//   [7] freshState() includes cappedIds:{} (and readStateFile upgrades old files)
//
// METHOD — why the worker and loop-agent are never imported (the one exception,
// loop-wall.mjs, is noted at its import below):
//   * steroids-worker.mjs runs its resident loop / CLI dispatch at import time
//     (its argv dispatch calls main() under `node --test`), and decide(),
//     freshState(), readStateFile() and the release() closure are module-private.
//     So this suite EXTRACTS the exact source text of each unit from
//     bin/steroids-worker.mjs at runtime and evaluates it with new Function.
//     decide()/freshState()/readStateFile()/release() are therefore the REAL
//     code under test — no replication drift. Extraction is string/comment
//     aware and fails LOUDLY if the source is restructured (rather than
//     silently passing against a stale copy).
//   * executeTick() cannot be invoked (it spawns the queue service + work-loop),
//     so its cap ladder is the ONE replicated fragment — marked inline below —
//     and its ORDER is additionally pinned structurally against the extracted
//     real executeTick source (indexOf comparison), so drift fails the suite.
//   * loop-agent.mjs is likewise never imported (it needs STEROIDS_PROMPT_FILE
//     and spawns a brain at import time): it is pinned by source text plus one
//     fast behavioral spawn with a 150ms wall (evidence E4, 2026-12-18: a 60s
//     fake brain was killed and loop-agent exited 1 in 0.2s).
//
// Hermetic: no LLM, no services, no queue, no locks, no worker state files.
// The only filesystem writes are inside a per-test mkdtemp dir (loop-agent wall
// test + readStateFile legacy-state test), removed in t.after. <1.5s runtime.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// The only module import in this file: loop-wall.mjs exports pure functions
// only (no side effects at import), so importing it is hermetic.
import { wallMs, WALL_FLOOR_MS } from '../scripts/loop-wall.mjs';

const WORKER = fileURLToPath(new URL('../bin/steroids-worker.mjs', import.meta.url));
const LOOP_AGENT = fileURLToPath(new URL('../scripts/loop-agent.mjs', import.meta.url));
const WORKER_SRC = fs.readFileSync(WORKER, 'utf8');
const LOOP_AGENT_SRC = fs.readFileSync(LOOP_AGENT, 'utf8');

// --- source extraction (string/comment/regex-literal aware brace matching) ----
function extractBlock(src, startMarker, label) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `cannot find ${label} in source — was it refactored/renamed?`);
  let i = src.indexOf('{', start);
  assert.notEqual(i, -1, `no opening brace for ${label}`);
  let depth = 0;
  let str = null; // active string quote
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
    if (c === '/' && n === '/') { lineComment = true; i += 1; continue; }
    if (c === '/' && n === '*') { blockComment = true; i += 1; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces extracting ${label}`);
}

// Real decide() (pure function of tick+state) — behavior [4]/[5] + normal paths.
const decideSrc = extractBlock(WORKER_SRC, 'function decide(tick, state)', 'decide()');
const decide = new Function(`${decideSrc}\nreturn decide;`)();
assert.equal(typeof decide, 'function', 'decide extraction produced a function');

// Real freshState() + readStateFile() — behavior [7]; the sandbox supplies the
// three things these close over in the source: the fs module, a STATE_FILE
// path, and the BUDGET_MS constant.
const freshStateSrc = extractBlock(WORKER_SRC, 'function freshState()', 'freshState()');
const readStateFileSrc = extractBlock(WORKER_SRC, 'function readStateFile()', 'readStateFile()');
function makeStateIO(stateFilePath, budgetMs = 86400000) {
  const factory = new Function('fs', 'STATE_FILE', 'BUDGET_MS',
    `${freshStateSrc}\n${readStateFileSrc}\nreturn { freshState, readStateFile };`);
  return factory(fs, stateFilePath, budgetMs);
}

// Real release() closure from executeTick — behavior [3]. It closes over
// state, d and saveState in the source; the sandbox supplies all three.
// Guarded: if the cap-release semantics are ever reverted, the release tests
// fail individually with a clear message instead of the whole file erroring.
let releaseSrc = null;
try { releaseSrc = extractBlock(WORKER_SRC, 'const release = (why) =>', 'release()'); } catch { releaseSrc = null; }
function makeRelease(state, d, saveState) {
  assert.ok(releaseSrc, 'release() not found in worker source — the 2026-12-18 cap-release semantics were reverted?');
  return new Function('state', 'd', 'saveState', `${releaseSrc}\nreturn release;`)(state, d, saveState);
}

// Real executeTick source — used ONLY for the structural order pin (behavior
// [6]); it is never invoked (it spawns the queue + work-loop).
const executeTickSrc = extractBlock(WORKER_SRC, 'async function executeTick(state)', 'executeTick()');

// --- REPLICATED FRAGMENT (the one piece not extracted) -----------------------
// executeTick()'s cap ladder, copied verbatim IN ORDER from the source (the
// release()/cap block, bin/steroids-worker.mjs). release is injected so the
// integration test wires in the REAL extracted release(). The next test pins
// this order against the extracted real executeTick source, so if the source
// ladder changes, the structural pin fails.
function capLadder(state, d, limits, release) {
  const { MAX_GOAL_ATTEMPTS, MAX_CALLS, MAX_COST_USD } = limits;
  const attempts = state.goalAttempts?.[d.run] || 0;
  if (attempts >= MAX_GOAL_ATTEMPTS) { release('goal-attempts'); return 'goal-attempts'; }
  if (MAX_CALLS && state.calls >= MAX_CALLS) { release('calls'); return 'calls'; }
  if (MAX_COST_USD && state.costUsd >= MAX_COST_USD) { release('cost'); return 'cost'; }
  state.goalAttempts = { ...(state.goalAttempts || {}), [d.run]: attempts + 1 };
  state.calls = (state.calls || 0) + 1;
  return null;
}

// --- helpers ------------------------------------------------------------------
const st = (over = {}) => ({
  currentTaskId: null, currentSessionID: null, currentFingerprint: null,
  lastRunTaskId: null, resumePending: false, cappedIds: {},
  goalAttempts: {}, calls: 0, costUsd: 0, ...over,
});
const working = (id, over = {}) => ({ status: 'working', id, sessionID: 's-1', fingerprint: 'f-1', ...over });
const busy = (activeId, over = {}) => ({ status: 'busy', activeId, sessionID: 's-2', fingerprint: 'f-2', ...over });

// ===========================================================================
// [5] not-pending clears a held id  +  done-clear (pre-existing, kept as a pin)
// ===========================================================================
test('done while holding an id clears the hold', () => {
  assert.deepEqual(decide({ status: 'done' }, st({ currentTaskId: 't1' })),
    { action: 'cleared', run: null, taskId: null });
});

test('done WITHOUT a hold is a plain idle none (nothing to clear)', () => {
  assert.deepEqual(decide({ status: 'done' }, st()), { action: 'none', run: null, taskId: null });
});

test('not-pending while holding an id CLEARS the hold (stale hold must not idle the worker)', () => {
  const d = decide({ status: 'not-pending' }, st({ currentTaskId: 't1' }));
  assert.deepEqual(d, { action: 'cleared', run: null, taskId: null });
});

test('not-pending without a hold is idle none', () => {
  assert.deepEqual(decide({ status: 'not-pending' }, st()), { action: 'none', run: null, taskId: null });
});

// ===========================================================================
// [4] capped refusal — every branch that would touch a capped id
// ===========================================================================
test('capped id refuses the WORKING branch (would otherwise adopt)', () => {
  const capped = st({ cappedIds: { t1: 'calls' } });
  assert.deepEqual(decide(working('t1'), capped), { action: 'none', run: null, taskId: null });
  // discriminator: the same tick without the cap is adopted
  assert.equal(decide(working('t1'), st()).action, 'adopted');
});

test('capped id refuses re-adoption even while already holding it (no resume)', () => {
  const d = decide(working('t1'), st({ currentTaskId: 't1', cappedIds: { t1: 'goal-attempts' } }));
  // capped refusal wins over the resumed branch; the returned taskId:null is what
  // executeTick assigns to state.currentTaskId, dropping the stale hold.
  assert.deepEqual(d, { action: 'none', run: null, taskId: null });
});

test('capped id refuses the BUSY branch (would otherwise adopt)', () => {
  const capped = st({ cappedIds: { t2: 'goal-attempts' }, lastRunTaskId: 'other' });
  const d = decide(busy('t2'), capped);
  assert.deepEqual(d, { action: 'none', run: null, taskId: null });
  // discriminator: without the cap (and activeId != lastRun) the busy branch adopts
  assert.equal(decide(busy('t2'), st({ lastRunTaskId: 'other' })).action, 'adopted');
});

test('capped refusal also covers the CLAIMED branch', () => {
  const d = decide({ status: 'claimed', id: 't4', sessionID: 's4', fingerprint: 'f4' },
    st({ cappedIds: { t4: 'cost' } }));
  assert.deepEqual(d, { action: 'none', run: null, taskId: null });
});

test('legacy state without a cappedIds key still decides (optional chaining); caps are per-id', () => {
  // state.cappedIds?. — optional chaining: pre-upgrade states (no cappedIds key) work
  const legacy = st();
  delete legacy.cappedIds;
  assert.equal(decide(working('t9'), legacy).action, 'adopted');
  // a cap on t1 must NOT leak onto a tick for t2
  assert.equal(decide(working('t2'), st({ cappedIds: { t1: 'calls' } })).action, 'adopted');
});

// ===========================================================================
// normal adopted / resumed / claimed paths (regression pins around the new code)
// ===========================================================================
test('claimed returns action claimed with id, sessionID and fingerprint', () => {
  assert.deepEqual(decide({ status: 'claimed', id: 't9', sessionID: 's9', fingerprint: 'f9' }, st()),
    { action: 'claimed', run: 't9', taskId: 't9', sessionID: 's9', fingerprint: 'f9' });
});

test('claimed WITHOUT an id falls back to the held id', () => {
  const d = decide({ status: 'claimed', sessionID: 's9', fingerprint: 'f9' }, st({ currentTaskId: 't5' }));
  assert.equal(d.action, 'claimed');
  assert.equal(d.run, 't5');
  assert.equal(d.taskId, 't5');
});

test('working with no hold adopts; working with held===id resumes', () => {
  const a = decide(working('t6'), st());
  assert.deepEqual(a, { action: 'adopted', run: 't6', taskId: 't6', sessionID: 's-1', fingerprint: 'f-1' });
  const r = decide(working('t6'), st({ currentTaskId: 't6' }));
  assert.deepEqual(r, { action: 'resumed', run: 't6', taskId: 't6', sessionID: 's-1', fingerprint: 'f-1' });
});

test('busy with a foreign activeId adopts it (session/fingerprint carried)', () => {
  const d = decide(busy('t7'), st({ currentTaskId: 'other', lastRunTaskId: 'older' }));
  assert.deepEqual(d, { action: 'adopted', run: 't7', taskId: 't7', sessionID: 's-2', fingerprint: 'f-2' });
});

test('busy with activeId === held reports none BUT still carries the run (executeTick works it via d.run)', () => {
  const d = decide(busy('t7'), st({ currentTaskId: 't7' }));
  assert.deepEqual(d, { action: 'none', run: 't7', taskId: 't7', sessionID: 's-2', fingerprint: 'f-2' });
});

test('busy with activeId === lastRunTaskId idles and KEEPS the hold', () => {
  const d = decide(busy('t8'), st({ currentTaskId: 't8', lastRunTaskId: 't8' }));
  assert.deepEqual(d, { action: 'none', run: null, taskId: 't8' });
});

test('resumePending fallback: working tick without id resumes the held id', () => {
  const d = decide({ status: 'working' }, st({ currentTaskId: 't10', resumePending: true }));
  assert.deepEqual(d, { action: 'resumed', run: 't10', taskId: 't10' });
});

test('unknown tick status idles and keeps the hold', () => {
  const d = decide({ status: 'exploded' }, st({ currentTaskId: 't11' }));
  assert.deepEqual(d, { action: 'none', run: null, taskId: 't11' });
});

// ===========================================================================
// [3] release() state shape + the release->refusal anti-spin loop
// ===========================================================================
test('release(why) records cappedIds[id]=why, clears the hold, and saves state', () => {
  const saves = [];
  const state = st({ currentTaskId: 't1', currentSessionID: 's1', currentFingerprint: 'f1',
    resumePending: true, cappedIds: { other: 'cost' } });
  const release = makeRelease(state, { run: 't1' }, (s) => saves.push(s));
  release('calls');
  assert.equal(state.cappedIds.t1, 'calls');
  assert.equal(state.cappedIds.other, 'cost', 'release merges, it does not replace existing caps');
  assert.equal(state.currentTaskId, null);
  assert.equal(state.currentSessionID, null);
  assert.equal(state.currentFingerprint, null);
  assert.equal(state.resumePending, false);
  assert.equal(saves.length, 1, 'release persists state exactly once');
  assert.equal(saves[0], state);
});

test('release() tolerates a state with no cappedIds key at all', () => {
  const state = st({ currentTaskId: 't2' });
  delete state.cappedIds;
  makeRelease(state, { run: 't2' }, () => {})('goal-attempts');
  assert.deepEqual(state.cappedIds, { t2: 'goal-attempts' });
});

test('the anti-spin loop: release("calls") then decide() refuses re-adoption of the same id', () => {
  // This is the exact muse-ember 40-burn/day loop prevention: after the calls
  // cap trips, the next tick for the same id must NOT adopt/resume it.
  const state = st({ currentTaskId: 't1', currentSessionID: 's1', currentFingerprint: 'f1' });
  makeRelease(state, { run: 't1' }, () => {})('calls');
  const d = decide(working('t1'), state);
  assert.deepEqual(d, { action: 'none', run: null, taskId: null });
});

// ===========================================================================
// [7] freshState ships cappedIds:{} and readStateFile upgrades old state files
// ===========================================================================
test('freshState() includes cappedIds:{} plus the other new/zeroed fields', () => {
  const prevGoal = process.env.WORKER_GOAL;
  delete process.env.WORKER_GOAL;
  try {
    const { freshState } = makeStateIO('/nonexistent/worker-state.json');
    const s = freshState();
    assert.deepEqual(s.cappedIds, {}, 'freshState must ship cappedIds:{}');
    assert.deepEqual(s.goalAttempts, {});
    assert.deepEqual(s.lastFailures, {});
    assert.equal(s.currentTaskId, null);
    assert.equal(s.calls, 0);
    assert.equal(s.costUsd, 0);
    assert.equal(s.version, 1);
  } finally {
    if (prevGoal === undefined) delete process.env.WORKER_GOAL;
    else process.env.WORKER_GOAL = prevGoal;
  }
});

test('readStateFile upgrades a legacy state file (no cappedIds) via the freshState merge', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-semantics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'worker-state.json');
  writeFileSync(file, JSON.stringify({
    version: 1, startedAt: new Date().toISOString(), budgetMs: 86400000,
    goal: 'legacy goal', currentTaskId: 'old-1', lastRunTaskId: 'old-0',
  }));
  const { readStateFile } = makeStateIO(file);
  const s = readStateFile();
  assert.deepEqual(s.cappedIds, {}, 'legacy file must gain cappedIds:{}');
  assert.equal(s.currentTaskId, 'old-1', 'legacy fields are preserved');
  assert.equal(s.goal, 'legacy goal');
  // missing/corrupt file -> fresh state with cappedIds
  const { readStateFile: readMissing } = makeStateIO(join(dir, 'absent.json'));
  assert.deepEqual(readMissing().cappedIds, {});
});

// ===========================================================================
// [6] goalAttempts increments AFTER the calls/cost cap checks (regression pin)
// ===========================================================================
const LIMITS = { MAX_GOAL_ATTEMPTS: 5, MAX_CALLS: 3, MAX_COST_USD: 0 };

test('REGRESSION: calls cap tripped -> capped "calls" and goalAttempts NOT incremented', () => {
  const state = st({ calls: 3, costUsd: 0, goalAttempts: {} });
  const releases = [];
  const capped = capLadder(state, { run: 't1' }, LIMITS, (why) => releases.push(why));
  assert.equal(capped, 'calls');
  assert.deepEqual(state.goalAttempts, {}, 'a calls/cost-capped spin must NOT burn per-goal attempts');
  assert.equal(state.calls, 3, 'calls counter untouched');
  assert.deepEqual(releases, ['calls'], 'the cap releases the hold');
});

test('cost cap tripped -> capped "cost", goalAttempts untouched, released', () => {
  const state = st({ calls: 1, costUsd: 9, goalAttempts: { t1: 2 } });
  const releases = [];
  const capped = capLadder(state, { run: 't2' }, { ...LIMITS, MAX_COST_USD: 5 }, (why) => releases.push(why));
  assert.equal(capped, 'cost');
  assert.deepEqual(state.goalAttempts, { t1: 2 }, 'no increment for any id when capped');
  assert.deepEqual(releases, ['cost']);
});

test('goal-attempts cap is checked FIRST (wins even when the calls cap is also tripped)', () => {
  const state = st({ calls: 3, goalAttempts: { t1: 5 } });
  const releases = [];
  const capped = capLadder(state, { run: 't1' }, LIMITS, (why) => releases.push(why));
  assert.equal(capped, 'goal-attempts');
  assert.deepEqual(state.goalAttempts, { t1: 5 });
  assert.deepEqual(releases, ['goal-attempts']);
});

test('happy path: no cap tripped -> attempts+1 and calls+1, no release', () => {
  const state = st({ calls: 0, goalAttempts: { t1: 1 } });
  const releases = [];
  const capped = capLadder(state, { run: 't1' }, LIMITS, (why) => releases.push(why));
  assert.equal(capped, null);
  assert.equal(state.goalAttempts.t1, 2);
  assert.equal(state.calls, 1);
  assert.deepEqual(releases, []);
});

test('ladder + REAL release(): calls cap leaves cappedIds/cleared hold in state', () => {
  const state = st({ currentTaskId: 't1', currentSessionID: 's1', currentFingerprint: 'f1', calls: 3 });
  const release = makeRelease(state, { run: 't1' }, () => {});
  const capped = capLadder(state, { run: 't1' }, LIMITS, release);
  assert.equal(capped, 'calls');
  assert.equal(state.cappedIds.t1, 'calls');
  assert.equal(state.currentTaskId, null);
  assert.equal(state.resumePending, false);
  // and the very next tick for that id is refused (full loop, in memory)
  assert.equal(decide(working('t1'), state).action, 'none');
});

test('STRUCTURAL pin: extracted executeTick checks caps in order, all release, increment last', () => {
  const iAttempts = executeTickSrc.indexOf('attempts >= MAX_GOAL_ATTEMPTS');
  const iCalls = executeTickSrc.indexOf('state.calls >= MAX_CALLS');
  const iCost = executeTickSrc.indexOf('state.costUsd >= MAX_COST_USD');
  const iInc = executeTickSrc.indexOf('[d.run]: attempts + 1');
  assert.ok(iAttempts > -1 && iCalls > -1 && iCost > -1 && iInc > -1,
    'cap-ladder markers missing from executeTick — source moved?');
  assert.ok(iAttempts < iCalls && iCalls < iCost && iCost < iInc,
    'order must be: goal-attempts cap, calls cap, cost cap, THEN goalAttempts increment');
  assert.match(executeTickSrc, /release\("goal-attempts"\)/);
  assert.match(executeTickSrc, /release\("calls"\)/);
  assert.match(executeTickSrc, /release\("cost"\)/);
});

// ===========================================================================
// [2] brain wall: LOOP_AGENT_TIMEOUT_MS override, else max(660000, brain budget)
// NOTE: wave-2 recorded this as `LOOP_AGENT_TIMEOUT_MS || 660000` inline in
// loop-agent.mjs; it has since been refactored (2026-12-18 02:15) into the
// shared scripts/loop-wall.mjs wallMs() used by loop-agent AND work-loop.
// wallMs is a pure exported function, so it is imported directly (the only
// module import in this file — loop-wall.mjs has no side effects).
// ===========================================================================
test('loop-agent wall wiring: wallMs() from loop-wall.mjs drives the spawn timeout; no hardcoded 240s', () => {
  assert.match(LOOP_AGENT_SRC, /import \{ wallMs \} from "\.\/loop-wall\.mjs"/);
  assert.match(LOOP_AGENT_SRC, /timeout: BRAIN_WALL_MS/);
  assert.doesNotMatch(LOOP_AGENT_SRC, /timeout:\s*240000/, 'the old hardcoded 240s wall must be gone');
});

test('wallMs(): LOOP_AGENT_TIMEOUT_MS override wins; else max(660000 floor, 3*BRAIN_TIMEOUT_MS+3000)', () => {
  assert.equal(WALL_FLOOR_MS, 660000);
  assert.equal(wallMs({ LOOP_AGENT_TIMEOUT_MS: '150' }), 150, 'override wins');
  assert.equal(wallMs({}), 660000, 'default brain 200s budget (603s) stays under the floor');
  assert.equal(wallMs({ BRAIN_TIMEOUT_MS: '300000' }), 903000, 'wall scales with the brain retry budget');
  assert.equal(wallMs({ LOOP_AGENT_TIMEOUT_MS: '0' }), 660000, 'non-positive override ignored');
  assert.equal(wallMs({ LOOP_AGENT_TIMEOUT_MS: 'abc' }), 660000, 'garbage override ignored');
});

test('loop-agent wall BEHAVIOR: LOOP_AGENT_TIMEOUT_MS kills a runaway brain fast (exit 1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-wall-'));
  try {
    const promptFile = join(dir, 'prompt.md');
    writeFileSync(promptFile, 'goal for the wall test\n');
    const started = Date.now();
    const r = spawnSync(process.execPath, [LOOP_AGENT], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 10000, // safety net only; the wall under test is 150ms
      env: {
        ...process.env,
        HOME: dir,
        STEROIDS_PROMPT_FILE: promptFile,
        // loop-agent spawns LOOP_AGENT_BRAIN with process.execPath (node runs
        // it), so the fake brain is a node script, not a shell script.
        LOOP_AGENT_BRAIN: fileURLToPath(new URL('./fakes/sleep-brain.mjs', import.meta.url)),
        LOOP_AGENT_TIMEOUT_MS: '150',
      },
    });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 1, `expected loop-agent exit 1 when the wall kills the brain, got ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /failed/);
    assert.ok(elapsed < 5000, `the 150ms wall must kill the 60s brain fast (took ${elapsed}ms)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
