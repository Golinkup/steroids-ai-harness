// brain-semantics.test.mjs — pins the changed success semantics of scripts/brain.mjs
// (wave-2 EDIT-AUDIT finding: "zero coverage of the changed scripts/brain.mjs
// success semantics"). Complements evals/brain-adapter.test.mjs (extraction,
// envelope shape, stale-out, usage) — no overlap; this file pins ONLY the
// 2026-12-18 gate change and its retry consequences.
//
// Changed case (diff vs scripts/brain.mjs.bak-20261218-0114):
//   old: if ((r.status === 0 || r.status === null) && text && !RATE.test(combined))
//   new: if ((r.status === 0 || r.status === null) && text)
// RATE words (429/quota/exceeded/...) no longer VETO a successful run; RATE
// still drives retry decisions on FAILED runs only (brain.mjs:89, unchanged).
//
// Strategy: brain.mjs is a top-level script (it runs on import), so tests never
// import it — they SPAWN it as a subprocess with BRAIN_PROVIDER=opencode and
// BRAIN_OPENCODE_BIN pointed at the stub CLIs under ./fakes/ (sh scripts that
// echo + exit; no LLM, no services). Hermetic: HOME is a per-test temp dir, the
// only file written is the -o out file inside that temp dir, and stub call
// counts are proven via STUB_CALLS_FILE. No repo writes, deterministic.
//
// EVIDENCE — the stub approach was verified against the REAL brain.mjs before
// this file was written (2026-12-18, wave-3):
//   E1 429-success stub -> exit 0, envelope written, 1 stub call:
//     {"choices":[{"message":{"content":"Done: wrote the file. (The API log showed 429 quota exceeded once, but the work completed.)"}}]}
//   E2 killed-partial stub (BRAIN_TIMEOUT_MS=400) -> exit 0 in 0.45s with the
//     PARTIAL answer delivered as a success envelope (the KNOWN GAP — see the
//     commented test at the bottom of this file and REVIEW.md):
//     {"choices":[{"message":{"content":"PARTIAL ANSWER: step 1 of 9 done"}}]}
//   E3 429-fail stub -> exit 1 after 3.06s, 3 stub calls, no out file, stderr:
//     "brain: failed after retries (opencode): Error: 429 too many requests"
//   (E4, the loop-agent LOOP_AGENT_TIMEOUT_MS wall, is pinned in
//   worker-semantics.test.mjs.)
//
// Runtime: ~8s worst case (two tests exercise the full 3-attempt retry loop
// with the fixed 1s+2s bounded backoff). No new deps; node:test only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BRAIN = fileURLToPath(new URL('../scripts/brain.mjs', import.meta.url));

// Run scripts/brain.mjs as the loop agent would: `chat -p <prompt> -t -o <out>`.
// dir is the per-test temp dir; it doubles as HOME (hermetic) and holds the
// stub call counter. env additions are merged over process.env.
function runBrain(t, dir, stubName, extraEnv = {}) {
  const r = spawnSync(process.execPath, [BRAIN, 'chat', '-p', 'say hi', '-t', '-o', join(dir, 'out.json')], {
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      HOME: dir,
      BRAIN_PROVIDER: 'opencode',
      BRAIN_OPENCODE_BIN: fileURLToPath(new URL(`./fakes/${stubName}`, import.meta.url)),
      STUB_CALLS_FILE: join(dir, 'calls.txt'),
      ...extraEnv,
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return r;
}

// How many times the stub CLI was invoked (0 if it never ran).
const calls = (dir) => {
  try { return readFileSync(join(dir, 'calls.txt'), 'utf8').split('\n').filter(Boolean).length; }
  catch { return 0; }
};

const freshDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'brain-semantics-'));
  return dir; // cleanup registered by runBrain (or here when no stub is used)
};

test('SUCCESS whose text contains RATE words (429/quota/exceeded) SUCCEEDS — the changed gate', (t) => {
  const dir = freshDir(t);
  const r = runBrain(t, dir, 'opencode-429-success.sh');
  assert.equal(r.status, 0, `expected exit 0 (RATE words must not veto a successful run), got ${r.status}: ${r.stderr}`);
  assert.equal(calls(dir), 1, 'a successful run must short-circuit: exactly 1 stub call, no retries');
  assert.doesNotMatch(r.stderr, /failed after retries/);
  const envelope = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
  assert.match(envelope.choices[0].message.content, /429 quota exceeded/);
});

test('FAILED run with 429 stderr RETRIES (3 attempts) then fails closed — RATE still drives retry on failures', (t) => {
  const dir = freshDir(t);
  const r = runBrain(t, dir, 'opencode-429-fail.sh'); // ~3s: 1s+2s bounded backoff
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}`);
  assert.equal(calls(dir), 3, 'RATE failure must retry through all 3 attempts');
  assert.equal(existsSync(join(dir, 'out.json')), false, 'fail-closed: no out file');
  assert.match(r.stderr, /failed after retries/);
  assert.match(r.stderr, /429/);
});

test('FAILED run WITHOUT a RATE word does NOT retry (immediate break)', (t) => {
  const dir = freshDir(t);
  const r = runBrain(t, dir, 'opencode-toolerror.sh');
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}`);
  assert.equal(calls(dir), 1, 'non-rate failure must break after the FIRST attempt (no retry)');
  assert.equal(existsSync(join(dir, 'out.json')), false, 'fail-closed: no out file');
});

test('exit 0 with NO parsed text is NOT a success — the gate requires text (retries, then exit 1)', (t) => {
  const dir = freshDir(t);
  const r = runBrain(t, dir, 'opencode-empty-success.sh'); // ~3s: status 0 never breaks the loop
  assert.equal(r.status, 1, `exit 0 without parsed text must not succeed, got ${r.status}`);
  assert.equal(calls(dir), 3, 'empty-text success exhausts all 3 attempts');
  assert.equal(existsSync(join(dir, 'out.json')), false, 'no envelope without text');
});

test('killed run (status null, signal) FAILS even with complete flushed text — fail-closed', (t) => {
  const dir = freshDir(t);
  // Stub flushes one complete text row, then hangs; BRAIN_TIMEOUT_MS=400 makes
  // spawnSync kill it (status null, signal SIGTERM). A killed run is a failed
  // run: docs/brain-adapter.md "a failed brain never produces output", and the
  // retry loop regenerates the answer instead of shipping flushed fragments.
  const r = runBrain(t, dir, 'opencode-killed-complete.sh', { BRAIN_TIMEOUT_MS: '400' });
  assert.notEqual(r.status, 0, `killed run must not report success: ${r.stderr}`);
  assert.equal(existsSync(join(dir, 'out.json')), false, 'no envelope on a killed run');
});

// ---------------------------------------------------------------------------
// KNOWN GAP — deliberately NOT an active test (would FAIL on current code, and
// pinning the current behavior as expected would entrench the hole). See
// REVIEW.md for the proposed minimal guard. Do not uncomment until a guard
// lands; then this test becomes the regression pin for the fix.
//
// The hole: the success gate accepts r.status === null (spawnSync killed the
// run, e.g. BRAIN_TIMEOUT_MS expiry) whenever ANY text parsed. A run killed
// mid-stream has its LAST COMPLETE JSONL ROW accepted as the full answer:
// truncated output is delivered as a success envelope and loop-agent treats
// the brain step as done — silent partial results.
//
// Repro (verified manually 2026-12-18, evidence E2 in the header):
//   fakes/opencode-killed-partial.sh emits one complete text row, then a
//   truncated row, then hangs; with BRAIN_TIMEOUT_MS=400 brain.mjs kills it
//   (status null), parses the complete row, and EXITS 0 with:
//   {"choices":[{"message":{"content":"PARTIAL ANSWER: step 1 of 9 done"}}]}
//
// Guard LANDED 2026-12-18 (brain.mjs success gate): status null counts as
// success ONLY when the child was not killed by signal/timeout:
//   const clean = r.status === 0 || (r.status === null && !r.signal && !r.error);
// (spawnSync sets .signal on timeout/signal kill; a clean status-null without
// signal/error does not occur in practice, so this strictly tightens the hole
// without changing any normal-path behavior.) The former known-gap test is
// active below as its regression pin.
test('killed run with PARTIAL text must NOT succeed — regression pin for the guard', (t) => {
  const dir = freshDir(t);
  const r = runBrain(t, dir, 'opencode-killed-partial.sh', { BRAIN_TIMEOUT_MS: '400' });
  assert.notEqual(r.status, 0, 'a killed run must not report success');
  assert.equal(existsSync(join(dir, 'out.json')), false, 'no envelope on a killed run');
});
