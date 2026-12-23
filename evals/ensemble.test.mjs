// ensemble.test.mjs — wave-23 FEATURE-AMBITION #2 acceptance: best-of-K brain
// ensemble with executed arbitration. Hermetic: scripted fake brains only (no
// model, no queue, no worker state, <5s). The live-LLM arm is gated behind
// STEROIDS_ENSEMBLE_LIVE=1 and SKIPPED by default (proposal rules: no LLM
// calls unless the flag is on).
//
// Pinned here (FEATURE-AMBITION.md #2 acceptance + the wave-23 brief):
//   [1] K knob: BRAIN_ENSEMBLE_K default 1 = today's serial path (rollback
//       knob); hard ceiling 3 regardless of BRAIN_ENSEMBLE_MAX; lease-fit
//       clamp fails toward 1 (claim TTL must cover K blocked walls).
//   [2] isolation primitives: copy excludes .git / symlinks node_modules;
//       diff is content-hash based; adoption refuses deletes + path escapes.
//   [3] K=1 byte-identical: serial spawn block untouched behind the K>1 gate;
//       baseline (null) framing prompt is byte-identical to writeGoalPrompt;
//       wave-10 suite pins on this same source still hold.
//   [4] K=3 arbitration with fakes: attempt 2 passes -> adopted and attempt
//       1's writes never leak into attempt 2's copy or the workdir; none pass
//       -> best attempt (most passed, smallest diff, lowest index) kept as
//       context, workdir pristine, nothing auto-closed.
//   [5] rails + honesty: delete refusal, per-attempt errors never crash the
//       ensemble, scratch always removed, brainCalls counts actual spawns,
//       the module writes no ledger rows (row shapes stay chain-compatible).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ensembleK, leaseFitK, FRAMINGS, FRAMING_NAMES, copyWorkdir,
  hashTree, diffTrees, adoptDiff, runBestOfK,
} from '../scripts/ensemble.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_SRC = fs.readFileSync(join(REPO, 'bin', 'steroids-worker.mjs'), 'utf8');
const ENSEMBLE_SRC = fs.readFileSync(join(REPO, 'scripts', 'ensemble.mjs'), 'utf8');

// --- source extraction (pattern: worker-semantics.test.mjs / wave-10) --------
function extractBlock(src, startMarker, label) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `cannot find ${label} in source — was it refactored/renamed?`);
  let i = src.indexOf('{', start);
  assert.notEqual(i, -1, `no opening brace for ${label}`);
  let depth = 0; let str = null; let lineComment = false; let blockComment = false;
  for (; i < src.length; i += 1) {
    const c = src[i]; const n = src[i + 1];
    if (str) { if (c === '\\') { i += 1; continue; } if (c === str) str = null; continue; }
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (blockComment) { if (c === '*' && n === '/') { blockComment = false; i += 1; } continue; }
    if (c === '"' || c === "'" || c === '`') { str = c; continue; }
    if (c === '/' && n === '/') { lineComment = true; i += 1; continue; }
    if (c === '/' && n === '*') { blockComment = true; i += 1; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unbalanced braces extracting ${label}`);
}

const mkWorkdir = (files = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'wave23-ens-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
};
// Scripted fake brain: writes per-attempt file maps, optionally deletes, and
// records what the attempt dir looked like AT SPAWN TIME (isolation proof).
const fakeBrain = (writes = {}, opts = {}) => (dir, promptText, n) => {
  (opts.seen ||= {})[n] = { listing: fs.readdirSync(dir).sort(), prompt: promptText };
  for (const [rel, content] of Object.entries(writes[n] || {})) {
    const p = join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  for (const rel of (opts.deletes || {})[n] || []) fs.rmSync(join(dir, rel), { force: true });
  return { status: 0, stderr: '', stdout: '' };
};
const checksOn = (...files) => async (dir) => files.map((f) => ({
  name: `check ${f}`, pass: fs.existsSync(join(dir, f)), output: '',
}));
const baseOpts = (over = {}) => ({
  workdir: over.workdir, k: over.k, prevFailures: [],
  buildPrompt: (framing, prev) => [framing, 'Goal: G', `prev:${prev.length}`].filter(Boolean).join('\n'),
  spawnBrain: over.spawnBrain, executeChecks: over.executeChecks,
  scratchDir: over.scratchDir,
});

// ===========================================================================
// [1] K knob + clamps — the rollback knob and the hard ceiling
// ===========================================================================
test('ensembleK: default/invalid -> 1 (today\'s serial path); K=3 -> 3', () => {
  assert.equal(ensembleK({}), 1, 'unset env MUST be exactly 1 — the rollback knob');
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: 'abc' }), 1);
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '0' }), 1);
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '-2' }), 1);
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '2.7' }), 2, 'floor, never round up');
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '3' }), 3);
});
test('ensembleK: hard ceiling 3 regardless of BRAIN_ENSEMBLE_MAX', () => {
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '10' }), 3, 'K=10 clamps to the code ceiling');
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '3', BRAIN_ENSEMBLE_MAX: '99' }), 3, 'MAX=99 cannot lift the ceiling');
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '3', BRAIN_ENSEMBLE_MAX: '2' }), 2, 'MAX can lower it');
  assert.equal(ensembleK({ BRAIN_ENSEMBLE_K: '3', BRAIN_ENSEMBLE_MAX: '0' }), 1, 'MAX=0 disables');
});
test('leaseFitK: claim TTL must cover K blocked walls; defaults clamp to 1', () => {
  const min = (m) => m * 60 * 1000;
  assert.equal(leaseFitK(3, min(45), min(30)), 1, 'default 45min TTL / 30min wall -> K=1 (fail closed)');
  assert.equal(leaseFitK(3, min(95), min(30)), 3, '95min TTL covers 3x30min + 5min margin');
  assert.equal(leaseFitK(2, min(70), min(30)), 2);
  assert.equal(leaseFitK(3, min(30), 0), 1, 'degenerate wall -> 1');
});
test('FRAMINGS: attempt 1 is null (baseline prompt); framings are distinct', () => {
  assert.ok(FRAMINGS.length >= 3);
  assert.equal(FRAMINGS[0], null, 'baseline framing must stay null — byte-identical prompt contract');
  assert.equal(new Set(FRAMINGS.slice(1)).size, FRAMINGS.length - 1);
  assert.ok(FRAMINGS.slice(1).every((f) => typeof f === 'string' && f.length > 20));
  assert.deepEqual(FRAMING_NAMES.slice(0, 3), ['baseline', 'checks-first', 'minimal-diff']);
});

// ===========================================================================
// [2] isolation primitives — copy, content-hash diff, adoption rails
// ===========================================================================
test('copyWorkdir: copies content, excludes .git, symlinks node_modules, src untouched', () => {
  const dir = mkWorkdir({ 'a.txt': 'A', 'docs/x.md': 'X', '.git/config': 'g', 'node_modules/dep/i.js': 'i' });
  const dst = join(dir, '..', `copy-${Date.now()}`);
  copyWorkdir(dir, dst);
  assert.equal(fs.readFileSync(join(dst, 'a.txt'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(join(dst, 'docs/x.md'), 'utf8'), 'X');
  assert.ok(!fs.existsSync(join(dst, '.git')), '.git must never be copied (no real-repo reach)');
  assert.ok(fs.lstatSync(join(dst, 'node_modules')).isSymbolicLink(), 'node_modules symlinked, not copied');
  assert.equal(fs.readFileSync(join(dst, 'node_modules/dep/i.js'), 'utf8'), 'i', 'symlink resolves for checks');
  assert.equal(fs.readFileSync(join(dir, 'a.txt'), 'utf8'), 'A', 'source untouched');
  rmSync(dst, { recursive: true, force: true });
});
test('diffTrees is content-based (cpSync does not preserve mtimes); adoptDiff rails', () => {
  const src = mkWorkdir({ 'keep.txt': 'K', 'mod.txt': 'old', 'del.txt': 'D' });
  const copyDir = mkWorkdir();
  copyWorkdir(src, copyDir);
  const baseline = hashTree(src);
  fs.writeFileSync(join(copyDir, 'mod.txt'), 'new');
  fs.writeFileSync(join(copyDir, 'add.txt'), 'new-add');
  fs.rmSync(join(copyDir, 'del.txt'));
  const d = diffTrees(baseline, copyDir);
  assert.deepEqual(d.added, ['add.txt']);
  assert.deepEqual(d.modified, ['mod.txt']);
  assert.deepEqual(d.deleted, ['del.txt']);
  const to = mkWorkdir({ 'keep.txt': 'K', 'mod.txt': 'old', 'del.txt': 'D' });
  const refused = adoptDiff(copyDir, to, d);
  assert.equal(refused.adopted, false, 'deletes refuse adoption wholesale (fail closed)');
  assert.match(refused.reason, /deletes/);
  assert.equal(fs.readFileSync(join(to, 'mod.txt'), 'utf8'), 'old', 'refusal copies NOTHING');
  const unsafe = adoptDiff(copyDir, to, { added: ['../evil.txt'], modified: [], deleted: [] });
  assert.equal(unsafe.adopted, false);
  assert.ok(!fs.existsSync(join(to, '..', 'evil.txt')), 'path escape refused');
  const ok = adoptDiff(copyDir, to, { added: ['add.txt'], modified: ['mod.txt'], deleted: [] });
  assert.equal(ok.adopted, true);
  assert.equal(fs.readFileSync(join(to, 'mod.txt'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(join(to, 'add.txt'), 'utf8'), 'new-add');
});

// ===========================================================================
// [3] K=1 byte-identical behavior (the rollback knob, proven)
// ===========================================================================
test('K=1 STRUCTURAL: serial path untouched behind the K>1 gate; wave-10 pins intact', () => {
  assert.match(WORKER_SRC, /const K = await ensembleKFor\(task\);\s*\n\s*if \(K > 1\) \{/);
  // the original serial statements, verbatim (whitespace-flexible: the else
  // branch indents them two spaces deeper than the pre-ensemble source)
  assert.match(WORKER_SRC, /\/\/ Brain step: one-shot edit toward the goal\. Fail-closed on any error\.\s*\n\s*(?:const )?brain = spawnSync\(NODE, \[path\.join\(REPO, "scripts", "loop-agent\.mjs"\)\], \{\s*\n\s*cwd: REPO, encoding: "utf8", timeout: WORK_LOOP_TIMEOUT_MS,\s*\n\s*env: \{ \.\.\.process\.env, STEROIDS_PROMPT_FILE: writeGoalPrompt\(id, goal, task\.checks\),\s*\n\s*LOOP_AGENT_BRAIN: process\.env\.LOOP_AGENT_BRAIN \|\| path\.join\(REPO, "scripts", "brain\.mjs"\) \},\s*\n\s*\}\);/);
  // wave-10 suite pins on this same source must survive (those tests run green)
  assert.match(WORKER_SRC, /const brainErrTail = brainFailureTail\(brain\);/);
  assert.match(WORKER_SRC, /return \{ brainExit: brain\.status, \.\.\.\(brainErrTail \? \{ brainErrTail \} : \{\}\),/);
  assert.match(WORKER_SRC, /failures: Array\.isArray\(rated\?\.failures\) \? rated\.failures : \[\]/);
  // executeTick: cost honesty + best-effort context, wiring order preserved
  const iWork = WORKER_SRC.indexOf('await workClaimedItem');
  const iExtra = WORKER_SRC.indexOf('const extraCalls');
  const iEns = WORKER_SRC.indexOf('const ensBest');
  const iAssign = WORKER_SRC.indexOf('Object.assign(rec, rest)');
  const iReasons = WORKER_SRC.indexOf('const reasons = result.brainErrTail');
  assert.ok(iWork > -1 && iExtra > -1 && iEns > -1 && iAssign > -1 && iReasons > -1, 'wiring markers missing');
  assert.ok(iWork < iExtra && iExtra < iEns && iEns < iAssign && iAssign < iReasons,
    'order: work -> extra calls -> best-effort failures -> merge -> reasons');
  assert.match(WORKER_SRC, /\[result\.brainErrTail, \.\.\.\(failures \|\| \[\]\)\]/);
});
test('K=1 prompt: baseline framing (null) is byte-identical to writeGoalPrompt', () => {
  const dir = mkWorkdir();
  const stateFile = join(dir, 'worker-state.json');
  writeFileSync(stateFile, JSON.stringify({ version: 1, lastFailures: { t1: ['err-one', 'err-two'] } }));
  const wgSrc = extractBlock(WORKER_SRC, 'function writeGoalPrompt(', 'writeGoalPrompt()');
  const epSrc = extractBlock(WORKER_SRC, 'function ensemblePrompt(', 'ensemblePrompt()');
  const wg = new Function('fs', 'path', 'STATE_FILE', `${wgSrc}\nreturn writeGoalPrompt;`)(fs, path, stateFile);
  const ep = new Function(`${epSrc}\nreturn ensemblePrompt;`)();
  const checks = ['cmd: test -f docs/x.md', 'cmd: grep -qi wave docs/x.md'];
  const outFile = wg('t1', 'DO THE GOAL', checks);
  const serial = fs.readFileSync(outFile, 'utf8');
  assert.equal(ep('DO THE GOAL', checks, ['err-one', 'err-two'], null), serial,
    'framing null == today\'s prompt, byte for byte');
  const framed = ep('DO THE GOAL', checks, ['err-one', 'err-two'], FRAMINGS[1]);
  assert.ok(framed.startsWith(`${FRAMINGS[1]}\n\n`), 'framing prepends the header');
  assert.ok(framed.endsWith(serial), 'the goal/checks/prev body is unchanged');
});
test('K=1 module behavior: single attempt, win adopts, framing baseline', async () => {
  const dir = mkWorkdir({ 'base.txt': 'BASE' });
  const res = await runBestOfK(baseOpts({
    workdir: dir, k: 1,
    spawnBrain: fakeBrain({ 1: { 'ok.txt': 'OK' } }), executeChecks: checksOn('ok.txt'),
  }));
  assert.equal(res.adopted, true);
  assert.equal(res.winningAttempt, 1);
  assert.equal(res.brainCalls, 1, 'K=1 costs exactly one brain call');
  assert.equal(res.attempts.length, 1);
  assert.equal(res.attempts[0].framing, 'baseline');
  assert.equal(fs.readFileSync(join(dir, 'ok.txt'), 'utf8'), 'OK');
  assert.equal(fs.readFileSync(join(dir, 'base.txt'), 'utf8'), 'BASE');
});

// ===========================================================================
// [4] K=3 arbitration with scripted fakes
// ===========================================================================
test('K=3: attempt 2 passes -> adopted; attempt 1 writes never leak', async () => {
  const dir = mkWorkdir({ 'base.txt': 'BASE' });
  const seen = {};
  const res = await runBestOfK(baseOpts({
    workdir: dir, k: 3,
    spawnBrain: fakeBrain({ 1: { 'wrong.txt': 'WRONG' }, 2: { 'right.txt': 'RIGHT' } }, { seen }),
    executeChecks: checksOn('right.txt'),
  }));
  assert.equal(res.adopted, true);
  assert.equal(res.winningAttempt, 2);
  assert.equal(res.brainCalls, 2, 'short-circuit: attempt 3 never spawns (cost honesty)');
  assert.equal(fs.readFileSync(join(dir, 'right.txt'), 'utf8'), 'RIGHT', 'winner adopted');
  assert.ok(!fs.existsSync(join(dir, 'wrong.txt')), 'attempt 1 write NOT adopted');
  assert.equal(fs.readFileSync(join(dir, 'base.txt'), 'utf8'), 'BASE');
  assert.ok(!seen[2].listing.includes('wrong.txt'),
    "ISOLATION: attempt 2's copy never saw attempt 1's write");
  assert.deepEqual(res.attempts.map((a) => a.n), [1, 2]);
  assert.deepEqual(res.attempts.map((a) => a.framing), ['baseline', 'checks-first']);
});
test('K=3 all-fail: best kept as context, workdir pristine, nothing closed', async () => {
  const dir = mkWorkdir({ 'base.txt': 'BASE' });
  const before = hashTree(dir);
  const res = await runBestOfK(baseOpts({
    workdir: dir, k: 3,
    spawnBrain: fakeBrain({
      1: { 'a.txt': 'x'.repeat(200) },
      2: {},
      3: { 'a.txt': 'x'.repeat(50) },
    }),
    executeChecks: checksOn('a.txt', 'b.txt'),
  }));
  assert.equal(res.adopted, false);
  assert.equal(res.winningAttempt, null);
  assert.equal(res.brainCalls, 3);
  assert.equal(res.best.attempt, 3, 'same passed (1/2) -> smallest diff wins');
  assert.deepEqual(res.best.failures, ['check b.txt'], 'failure context shape = array of strings');
  assert.deepEqual(hashTree(dir), before, 'workdir byte-identical: a failed ensemble adopts NOTHING');
  assert.ok(!fs.existsSync(join(dir, 'a.txt')));
  assert.equal(res.complete, undefined, 'the ensemble never claims done');
  assert.equal(res.done, undefined);
  assert.ok(res.brain, 'best attempt brain result carried for brainErrTail context');
});
test('all-fail tie-break: equal passed AND equal diff -> lowest attempt index', async () => {
  const dir = mkWorkdir();
  const res = await runBestOfK(baseOpts({
    workdir: dir, k: 3,
    spawnBrain: fakeBrain({ 1: { 'a.txt': 'same' }, 2: { 'a.txt': 'same' }, 3: { 'a.txt': 'same' } }),
    executeChecks: checksOn('b.txt'), // every attempt fails 0/1 with identical diff
  }));
  assert.equal(res.adopted, false);
  assert.equal(res.best.attempt, 1, 'deterministic seed order: first wins ties');
});

// ===========================================================================
// [5] rails + honesty
// ===========================================================================
test('delete-refusal: a passing candidate that deletes a file is never adopted', async () => {
  const dir = mkWorkdir({ 'base.txt': 'BASE' });
  const before = hashTree(dir);
  const res = await runBestOfK(baseOpts({
    workdir: dir, k: 1,
    spawnBrain: fakeBrain({ 1: { 'new.txt': 'N' } }, { deletes: { 1: ['base.txt'] } }),
    executeChecks: checksOn('new.txt'), // passes inside the copy...
  }));
  assert.equal(res.adopted, false, '...but adoption refused (deletes) — fail closed');
  assert.match(res.attempts[0].reason || '', /deletes/);
  assert.deepEqual(hashTree(dir), before, 'workdir pristine');
  assert.ok(fs.existsSync(join(dir, 'base.txt')), 'the "deleted" file is still there');
});
test('a broken attempt never crashes the ensemble (fail toward best-effort)', async () => {
  const dir = mkWorkdir();
  const res = await runBestOfK(baseOpts({
    workdir: dir, k: 2,
    spawnBrain: (d2, p, n) => {
      if (n === 1) throw new Error('boom');
      return fakeBrain({ 2: { 'ok.txt': 'O' } })(d2, p, n);
    },
    executeChecks: checksOn('ok.txt'),
  }));
  assert.equal(res.adopted, true, 'attempt 2 still wins after attempt 1 blew up');
  assert.equal(res.brainCalls, 1, 'the crashed attempt never spawned — no phantom cost');
  assert.match(res.attempts[0].reason || '', /boom/);
});
test('scratch dir is always removed (finally), even on win', async () => {
  const dir = mkWorkdir();
  const scratch = join(tmpdir(), `wave23-scratch-${Date.now()}`);
  const res = await runBestOfK(baseOpts({
    workdir: dir, k: 1, scratchDir: scratch,
    spawnBrain: fakeBrain({ 1: { 'ok.txt': 'O' } }), executeChecks: checksOn('ok.txt'),
  }));
  assert.equal(res.adopted, true);
  assert.ok(!fs.existsSync(scratch), 'scratch removed');
});
test('ledger honesty: module writes no ledger rows; worker ledger sites are the pre-existing writers', () => {
  // comments may legitimately discuss the ledger; CODE must not touch it
  const code = ENSEMBLE_SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(!/appendChained|LEDGER|harness-completion/i.test(code),
    'ensemble.mjs code writes no ledger rows — row shapes stay chain-compatible');
  // wave-23's worker additions (helpers + branches) add no ledger sites
  const w23 = WORKER_SRC.slice(WORKER_SRC.indexOf('// ---- wave-23'), WORKER_SRC.indexOf('// --- wave-15'));
  assert.ok(w23.length > 100, 'wave-23 helper block located');
  assert.ok(!/appendChained|LEDGER/.test(w23), 'wave-23 helpers touch no ledger');
  const workItem = extractBlock(WORKER_SRC, 'async function workClaimedItem(', 'workClaimedItem()');
  assert.ok(!/appendChained/.test(workItem), 'workClaimedItem (incl. the ensemble branch) touches no ledger');
  // the pre-existing chained writers are intact: heartbeat lease rows + the
  // wave-15 auto-release audit row — wave-23 added zero and removed zero
  assert.equal((WORKER_SRC.match(/appendChained\(/g) || []).length, 2,
    'exactly the two pre-existing appendChained sites (heartbeat + auto-release)');
  assert.match(WORKER_SRC, /function appendHeartbeat[\s\S]*?appendChained\(LEDGER, \[row\]\);/);
  assert.match(WORKER_SRC, /function appendAutoReleaseRow[\s\S]*?appendChained\(LEDGER, \[row\]\);/);
  // K=1 tick record: no ensemble/brainCalls keys (stdout JSON byte-identical)
  assert.match(WORKER_SRC, /\.\.\.\(ensemble \? \{ ensemble, brainCalls: ensemble\.brainCalls \} : \{\}\)/);
});

// ===========================================================================
// [6] integration through the real spawn boundary: loop-agent must write
// INSIDE the attempt copy (cwd plumbing), and the real auto-rate execute()
// (same executor the serial rating path uses) arbitrates. Fake brain only.
// ===========================================================================
const FAKE_BRAIN_SRC = `#!/usr/bin/env node
// fake brain: honors the brain.mjs contract (-o envelope) without a model.
import fs from 'node:fs';
const argv = process.argv.slice(2);
const out = argv[argv.indexOf('-o') + 1];
const files = JSON.parse(process.env.WAVE23_FAKE_FILES || '{}');
fs.writeFileSync(out, JSON.stringify({ choices: [{ message: { content: JSON.stringify({ files }) } }] }));
`;
test('INTEGRATION: real loop-agent writes inside the copy; real execute() arbitrates; adoption lands', async (t) => {
  const dir = mkWorkdir({ 'base.txt': 'BASE' });
  const scratchFiles = [];
  t.after(() => { for (const f of scratchFiles) { try { fs.rmSync(f, { force: true }); } catch { /* best-effort */ } } });
  const brainScript = join(tmpdir(), `wave23-fake-brain-${Date.now()}.mjs`);
  scratchFiles.push(brainScript);
  writeFileSync(brainScript, FAKE_BRAIN_SRC);
  const { checkSpec, execute } = await import('../harness/auto-rate.mjs');
  const res = await runBestOfK({
    k: 2, workdir: dir, prevFailures: [],
    buildPrompt: (framing) => [framing, 'Goal: integration'].filter(Boolean).join('\n'),
    spawnBrain: (cwdDir, promptText, n) => {
      const pf = join(tmpdir(), `wave23-int-prompt-${n}-${Date.now()}.md`);
      scratchFiles.push(pf);
      writeFileSync(pf, promptText);
      const files = n === 1 ? { 'wrong.txt': 'WRONG' } : { 'wave23-integration.txt': 'INTEGRATION-OK' };
      return spawnSync(process.execPath, [join(REPO, 'scripts', 'loop-agent.mjs')], {
        cwd: cwdDir, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, STEROIDS_PROMPT_FILE: pf, LOOP_AGENT_BRAIN: brainScript,
          WAVE23_FAKE_FILES: JSON.stringify(files) },
      });
    },
    executeChecks: async (cwdDir) => [await execute(
      checkSpec('cmd: grep -q INTEGRATION-OK wave23-integration.txt'), cwdDir, null, null)],
  });
  assert.equal(res.adopted, true);
  assert.equal(res.winningAttempt, 2);
  assert.equal(res.brainCalls, 2);
  assert.equal(fs.readFileSync(join(dir, 'wave23-integration.txt'), 'utf8'), 'INTEGRATION-OK',
    'real loop-agent wrote inside the copy; adoption landed in the workdir');
  assert.ok(!fs.existsSync(join(dir, 'wrong.txt')), 'attempt 1 write stayed in its scratch copy');
  assert.equal(fs.readFileSync(join(dir, 'base.txt'), 'utf8'), 'BASE');
});

// ===========================================================================
// LIVE arm — opt-in, OFF by default. Runs the REAL loop-agent + brain.mjs
// (NIM) toward a trivial goal. Never runs unless STEROIDS_ENSEMBLE_LIVE=1.
// ===========================================================================
test('LIVE arm (opt-in): real brain via loop-agent, trivial goal, K=2', {
  skip: process.env.STEROIDS_ENSEMBLE_LIVE === '1' ? false
    : 'set STEROIDS_ENSEMBLE_LIVE=1 to enable the live-LLM arm (default OFF)',
}, async () => {
  const dir = mkWorkdir({ 'README.md': '# wave23 live arm\n' });
  const promptFile = join(dir, '..', `wave23-live-prompt-${Date.now()}.md`);
  writeFileSync(promptFile, 'Goal: create wave23-live.txt whose content includes exactly WAVE23-LIVE-OK. Reply with the JSON files contract.\n');
  const res = await runBestOfK({
    k: 2, workdir: dir, prevFailures: [],
    buildPrompt: (framing) => [framing, fs.readFileSync(promptFile, 'utf8')].filter(Boolean).join('\n\n'),
    spawnBrain: (cwdDir, promptText, n) => {
      const pf = join(dir, '..', `wave23-live-prompt-${n}-${Date.now()}.md`);
      writeFileSync(pf, promptText);
      return spawnSync(process.execPath, [join(REPO, 'scripts', 'loop-agent.mjs')], {
        cwd: cwdDir, encoding: 'utf8', timeout: 420000,
        env: { ...process.env, STEROIDS_PROMPT_FILE: pf, LOOP_AGENT_BRAIN: join(REPO, 'scripts', 'brain.mjs') },
      });
    },
    executeChecks: async (cwdDir) => {
      const { checkSpec, execute } = await import('../harness/auto-rate.mjs');
      return [await execute(checkSpec('cmd: grep -q WAVE23-LIVE-OK wave23-live.txt'), cwdDir, null, null)];
    },
  });
  assert.ok(res.adopted || res.best, 'live arm must report an outcome (adopted or best-effort)');
  if (res.adopted) {
    assert.ok(fs.existsSync(join(dir, 'wave23-live.txt')), 'adopted winner wrote the target file');
    assert.match(fs.readFileSync(join(dir, 'wave23-live.txt'), 'utf8'), /WAVE23-LIVE-OK/);
  }
});
