// wave10-worker-brain-tail.test.mjs — pins the wave-10 fix for day4-9
// follow-up 1 (see day4-9-stall-REVIEW.md §6): the worker swallowed the
// brain's stderr — the tick JSON carried only brainExit, so every stall
// diagnosis (200s truncation, rate-limit retries) needed opencode.log
// forensics. bin/steroids-worker.mjs now carries a bounded, denylist-redacted
// tail of the failed brain step into the tick record + lastFailures.
//
// Pinned here:
//   [1] brainFailureTail(): success -> null; failure -> "exit N … — <stderr
//       tail>"; capped at BRAIN_ERR_TAIL_CHARS; denylist-redacted; handles the
//       spawnSync timeout shape {status:null, signal, error} (verified on this
//       box: node spawnSync timeout -> {status:null,signal:"SIGTERM",
//       error:"ETIMEDOUT"}).
//   [2] redactSecrets() (harness/denylist.mjs): same secret notion as
//       blockedCommandReason, applied globally; templates (.env.example) are
//       not secrets; ordinary docs-task text passes through untouched.
//   [3] BEHAVIOR through the real loop-agent: a fake LOOP_AGENT_BRAIN emits a
//       distinctive stderr + exit 1; the real scripts/loop-agent.mjs wraps it
//       ("z-ai chat failed: <tail 400>"); the extracted real brainFailureTail
//       carries the marker, capped, secret path redacted. (Same fake-brain
//       seam loop-agent.mjs documents: "the brain can be replaced".)
//   [4] STRUCTURAL: workClaimedItem returns brainErrTail additively (existing
//       fields untouched); executeTick merges it into the tick record and
//       prepends it to lastFailures (root cause first).
//
// METHOD: same as worker-semantics.test.mjs — the worker runs its resident
// loop at import time and its functions are module-private, so the units are
// EXTRACTED from bin/steroids-worker.mjs source text and evaluated with
// new Function (extraction is string/comment aware and fails LOUDLY if the
// source is restructured). redactSecrets is the real import (denylist.mjs is
// pure, no I/O). The loop-agent spawn in [3] is a real process with a fake
// brain — no model, no queue, no worker state; all writes go to mkdtemp dirs.
// Hermetic: <2s runtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../harness/denylist.mjs';

const WORKER = fileURLToPath(new URL('../bin/steroids-worker.mjs', import.meta.url));
const LOOP_AGENT = fileURLToPath(new URL('../scripts/loop-agent.mjs', import.meta.url));
const WORKER_SRC = fs.readFileSync(WORKER, 'utf8');

// --- source extraction (copied from worker-semantics.test.mjs, wave-2) -------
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

// Real brainFailureTail() — the units under test for [1]/[3]. It closes over
// redactSecrets (real import above) and BRAIN_ERR_TAIL_CHARS in the source;
// the sandbox supplies both so the cap can be varied per test.
const tailSrc = extractBlock(WORKER_SRC, 'function brainFailureTail(brain)', 'brainFailureTail()');
const makeTail = (capChars = 2000) =>
  new Function('redactSecrets', 'BRAIN_ERR_TAIL_CHARS', `${tailSrc}\nreturn brainFailureTail;`)(redactSecrets, capChars);

const workItemSrc = extractBlock(WORKER_SRC, 'async function workClaimedItem(', 'workClaimedItem()');
const executeTickSrc = extractBlock(WORKER_SRC, 'async function executeTick(state)', 'executeTick()');

// ===========================================================================
// [1] brainFailureTail unit behavior
// ===========================================================================
test('brain success (status 0) -> null: stderr progress noise is never journaled', () => {
  const tail = makeTail();
  assert.equal(tail({ status: 0, stderr: 'loop-agent: wrote 1 file(s); the loop will now verify independently' }), null);
  assert.equal(tail({ status: 0, stderr: '' }), null);
});

test('brain failure -> carries exit code + the distinctive stderr text', () => {
  const tail = makeTail();
  const out = tail({ status: 1, stderr: 'loop-agent: z-ai chat failed: brain: failed after retries (opencode): WAVE10-MARKER 429 too many requests' });
  assert.ok(out, 'a failed brain step must produce a tail');
  assert.match(out, /exit 1/);
  assert.match(out, /WAVE10-MARKER/);
  assert.match(out, /429 too many requests/);
});

test('the tail is CAPPED at BRAIN_ERR_TAIL_CHARS (default 2000, env knob)', () => {
  const huge = `WAVE10-HEAD\n${'x'.repeat(50_000)}\nWAVE10-TAIL-REASON`;
  const def = makeTail(); // default cap
  const out = def({ status: 1, stderr: huge });
  assert.ok(out.length <= 2000, `default cap breached: ${out.length}`);
  // the END of stderr is the failure reason; the tail keeps it, drops the head
  assert.match(out, /WAVE10-TAIL-REASON/);
  assert.doesNotMatch(out, /WAVE10-HEAD/);
  assert.doesNotMatch(out, /x{5000}/, 'the 50k run is cut down to the cap');
  const small = makeTail(50);
  assert.ok(small({ status: 1, stderr: huge }).length <= 50, 'injected cap honored');
  // the worker reads the env knob at module load
  assert.match(WORKER_SRC, /WORKER_BRAIN_ERR_TAIL_CHARS/);
});

test('the tail is DENYLIST-REDACTED (secret paths never reach journal/state)', () => {
  const tail = makeTail();
  const out = tail({ status: 1, stderr: 'cat /home/twigrapper/.ssh/id_rsa: permission denied; cp credentials/api.json .; cat .env' });
  assert.ok(out);
  assert.doesNotMatch(out, /id_rsa/);
  assert.doesNotMatch(out, /credentials\//);
  assert.doesNotMatch(out, /\.env\b/);
  assert.match(out, /\[redacted\]/);
  // ordinary docs-task text (the day4-9 shape) passes through untouched
  const docs = tail({ status: 1, stderr: 'grep: docs/denylist.md: No such file or directory' });
  assert.match(docs, /docs\/denylist\.md: No such file or directory/);
  assert.doesNotMatch(docs, /redacted/);
});

test('spawnSync timeout shape {status:null, signal, error} is diagnosable', () => {
  const tail = makeTail();
  const out = tail({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' }, stderr: 'partial brain output before the wall' });
  assert.match(out, /exit null/);
  assert.match(out, /signal SIGTERM/);
  assert.match(out, /ETIMEDOUT/);
  assert.match(out, /partial brain output before the wall/);
});

test('silent crash (status != 0, no stderr) still records the exit context', () => {
  const tail = makeTail();
  assert.equal(tail({ status: 1, stderr: '' }), 'exit 1');
  assert.equal(tail({ status: null, signal: 'SIGKILL', error: null, stderr: '' }), 'exit null signal SIGKILL');
});

test('missing brain result -> null (never throws)', () => {
  const tail = makeTail();
  assert.equal(tail(null), null);
  assert.equal(tail(undefined), null);
});

// ===========================================================================
// [2] redactSecrets (harness/denylist.mjs) — same secret notion, global apply
// ===========================================================================
test('redactSecrets: BLOCKED_COMMAND shapes are redacted everywhere in the text', () => {
  assert.match(redactSecrets('key at /home/twigrapper/.ssh/id_rsa end'), /\[redacted\]/);
  assert.doesNotMatch(redactSecrets('key at /home/twigrapper/.ssh/id_rsa end'), /id_rsa/);
  assert.doesNotMatch(redactSecrets('cp secrets.json /tmp/x'), /secrets\.json/);
  assert.doesNotMatch(redactSecrets('cat .env.production'), /\.env\.production/);
  // PROTECTED_PATHS shapes the BLOCKED_COMMAND list misses: the gcloud dir
  // redacts even mid-line; the .aws/credentials file redacts at line end
  assert.doesNotMatch(redactSecrets('token=/home/twigrapper/.config/gcloud/credentials db'), /gcloud/);
  assert.doesNotMatch(redactSecrets('cat /home/twigrapper/.aws/credentials'), /\.aws\/credentials/);
  // multiple occurrences, one pass
  const twice = redactSecrets('.env and .env again');
  assert.doesNotMatch(twice, /\.env\b/);
  assert.equal((twice.match(/\[redacted\]/g) || []).length, 2);
});

test('redactSecrets: templates are not secrets; prose is untouched; non-string -> ""', () => {
  // .env.example survives the template scrub; a real .env.local still redacts
  const tpl = redactSecrets('copy .env.example to .env.local template only');
  assert.doesNotMatch(tpl, /\.env\.example/, 'template scrubbed, not flagged');
  assert.doesNotMatch(tpl, /\.env\.local/, 'a real env file in the same line still redacts');
  assert.match(tpl, /\[redacted\]/);
  const docs = 'grep -qi denylist docs/denylist.md && grep -qi secret docs/denylist.md && grep -qi protected docs/denylist.md';
  assert.equal(redactSecrets(docs), docs, 'the word "secret" in prose is not a secret path');
  assert.equal(redactSecrets(null), '');
  assert.equal(redactSecrets(42), '');
  assert.equal(redactSecrets(''), '');
});

// ===========================================================================
// [3] BEHAVIOR: fake brain stderr -> real loop-agent -> real tail function
// ===========================================================================
// The fake brain is a node script (loop-agent spawns it with process.execPath,
// same seam as evals/fakes/sleep-brain.mjs). Its stderr ends with a
// distinctive marker + a secret-path token, inside loop-agent's 400-char tail
// window (loop-agent.mjs:65 slices the brain's stderr to its last 400 chars).
const FAIL_BRAIN_SRC = `#!/usr/bin/env node
process.stderr.write('WAVE10-FAKE-BRAIN: simulated provider outage\\n');
process.stderr.write('padding line that the 400-char window will cut away\\n'.repeat(40));
process.stderr.write('final: 429 rate limit exceeded, token=/home/twigrapper/.ssh/id_rsa WAVE10-FAKE-BRAIN-STDERR-MARKER\\n');
process.exit(1);
`;

test('BEHAVIOR: distinctive fake-brain stderr reaches the tick-bound tail, capped + redacted', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wave10-brain-tail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const brain = join(dir, 'fake-fail-brain.mjs');
  writeFileSync(brain, FAIL_BRAIN_SRC, { mode: 0o755 });
  const promptFile = join(dir, 'prompt.md');
  writeFileSync(promptFile, 'goal for the brain-tail test\n');

  // The REAL loop-agent, with the fake brain: it must wrap the failure and exit 1.
  const r = spawnSync(process.execPath, [LOOP_AGENT], {
    cwd: dir, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HOME: dir, STEROIDS_PROMPT_FILE: promptFile, LOOP_AGENT_BRAIN: brain },
  });
  assert.equal(r.status, 1, `loop-agent must exit 1 when the brain fails, got ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /z-ai chat failed/, 'loop-agent wraps the brain failure');
  assert.match(r.stderr, /WAVE10-FAKE-BRAIN-STDERR-MARKER/, 'the distinctive stderr survives loop-agent\'s 400-char tail');

  // The REAL extracted worker tail function, fed the real spawn result.
  const tail = makeTail();
  const out = tail(r);
  assert.ok(out, 'the tick record must carry a failure reason, not just brainExit');
  assert.match(out, /exit 1/);
  assert.match(out, /WAVE10-FAKE-BRAIN-STDERR-MARKER/, 'journalctl alone can now see WHY the brain failed');
  assert.match(out, /429 rate limit exceeded/);
  assert.doesNotMatch(out, /id_rsa/, 'the secret path is redacted before journal/state');
  assert.match(out, /\[redacted\]/);
  assert.ok(out.length <= 2000);
});

// ===========================================================================
// [4] STRUCTURAL: additive wiring in workClaimedItem + executeTick
// ===========================================================================
test('STRUCTURAL: workClaimedItem adds brainErrTail without touching existing fields', () => {
  assert.match(workItemSrc, /const brainErrTail = brainFailureTail\(brain\);/);
  // existing return fields keep their exact shape/order semantics
  assert.match(workItemSrc, /return \{ brainExit: brain\.status, \.\.\.\(brainErrTail \? \{ brainErrTail \} : \{\}\),/);
  assert.match(workItemSrc, /score: rated\?\.score \?\? null/);
  assert.match(workItemSrc, /failures: Array\.isArray\(rated\?\.failures\) \? rated\.failures : \[\]/);
});

test('STRUCTURAL: executeTick merges brainErrTail into the tick rec and lastFailures', () => {
  const iWork = executeTickSrc.indexOf('await workClaimedItem');
  const iAssign = executeTickSrc.indexOf('Object.assign(rec, rest)');
  const iReasons = executeTickSrc.indexOf('const reasons = result.brainErrTail');
  const iStore = executeTickSrc.indexOf('[d.run]: reasons');
  assert.ok(iWork > -1 && iAssign > -1 && iReasons > -1 && iStore > -1, 'wiring markers missing — source moved?');
  assert.ok(iWork < iAssign && iAssign < iReasons && iReasons < iStore,
    'order must be: work -> merge into rec -> build reasons (brain first) -> store lastFailures');
  // root cause first: the brain reason precedes the check failures in the array
  assert.match(executeTickSrc, /\[result\.brainErrTail, \.\.\.\(failures \|\| \[\]\)\]/);
  // the clear-on-success branch is untouched
  assert.match(executeTickSrc, /else if \(state\.lastFailures\?\.\[d\.run\]\)/);
});
