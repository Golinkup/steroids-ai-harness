// completion-loop-gate.test.mjs — the no-fake-done guards (owner, 2026-12-14):
// context stays quiet without a pinned task, Laya/Vega below 60% prints
// nothing, lessons are task-scoped, and the loop only drains on a real
// `gate` exit 0 (STEROIDS_GATE_BLOCK=0 restores nudge-only behaviour).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLessons } from '../harness/lessons.mjs';
import { gatePasses, legitDone, vanishedReason } from '../harness/plugins/completion-loop.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('buildLessons with taskId only returns that task gate failures', () => {
  const now = new Date().toISOString();
  const rows = [
    { label: 'LOCAL_FAIL', reason: 'task t9 40/100 below threshold', taskId: 't9', ts: now },
    { label: 'LOCAL_FAIL', reason: 'task t9 40/100 below threshold', taskId: 't9', ts: now },
    { label: 'LOCAL_FAIL', reason: 'task other 0/100 below threshold', taskId: 'other', ts: now },
    { label: 'LOCAL_FAIL', reason: 'task other 0/100 below threshold', taskId: 'other', ts: now },
    { label: 'LOCAL_FAIL', reason: 'task other 0/100 below threshold', taskId: 'other', ts: now },
  ];
  const scoped = buildLessons({ gateFails: rows, taskId: 't9' });
  assert.equal(scoped.length, 1);
  assert.match(scoped[0].text, /GATE t9:/);
  const all = buildLessons({ gateFails: rows });
  assert.ok(all.some((l) => /GATE other:/.test(l.text)), 'unscoped call still mines all tasks');
});

test('gatePasses fails closed without a task and honours the opt-out', () => {
  assert.equal(gatePasses('ses_x', null, {}), false);
  assert.equal(gatePasses('ses_x', '', {}), false);
  assert.equal(gatePasses('ses_x', null, { STEROIDS_GATE_BLOCK: '0' }), true);
});

test('context output is quiet: no-task line, no VM gate, PRE-DONE surface check', () => {
  const run = read('harness/run.mjs');
  assert.match(run, /no task pinned/);
  assert.ok(!run.includes('describeGate'), 'VM describeGate removed from run.mjs');
  assert.match(run, /Local-only verdict \(VM removed/);
  assert.match(run, /PRE-DONE \(owner-visible surface\)/);
  const hygiene = read('harness/plugins/context-hygiene.js');
  assert.match(hygiene, /activeState\(event\.sessionID/);
});

test('Laya hook mutes below 60% and never dumps memory recall', () => {
  const src = read('harness/plugins/laya-advisor.js');
  assert.match(src, /\(result\.confidence \?\? 0\) < 0\.60\) return/);
  assert.match(src, /\(result\.skillConfidence \?\? 0\) >= 0\.60/);
  assert.ok(!src.includes('LAYA MEMORY RECALL'), 'memory recall must not be printed into context');
  assert.match(src, /skill ask skipped/, 'escalated route must skip the second Vega ask');
  assert.match(src, /breakerUntil/, 'timeout circuit breaker present');
  assert.match(src, /timedOut: true/, 'timeout/breaker steps record an explicit unchecked result');
  assert.match(src, /UNCHECKED/, 'unchecked steps are marked in one line, never silent');
});

test('Claude SessionStart hook never passes --text (Vega prompt hook = ~16s timeout race)', () => {
  const src = read('harness/done/claude-context.mjs');
  assert.ok(!src.includes('"--text"'), 'claude-context must not trigger the Laya prompt hook');
  assert.match(src, /\[RUN_MJS, "context"\]/);
});

test('legitDone/vanishedReason discriminate done from vanished taskfiles', () => {
  const last = { task: { id: 'queue-9' } };
  assert.equal(legitDone(last, { id: 'queue-9', status: 'done' }), true);
  assert.equal(legitDone(last, { id: 'queue-9', status: 'active' }), false);
  assert.equal(legitDone(last, { id: 'queue-9', status: 'waiting' }), false);
  assert.equal(legitDone(last, null), false);
  assert.equal(legitDone(last, { id: 'queue-10', status: 'done' }), false);
  assert.equal(legitDone(null, { id: 'queue-9', status: 'done' }), false);
  assert.match(vanishedReason('ses_a', last, null), /missing\/unreadable/);
  assert.match(vanishedReason('ses_a', last, { id: 'queue-10', status: 'active' }), /replaced by queue-10/);
  assert.match(vanishedReason('ses_a', last, { id: 'queue-9', sessionID: 'ses_b', status: 'active' }), /scoped to ses_b/);
  assert.match(vanishedReason('ses_a', last, { id: 'queue-9', sessionID: 'ses_a', status: 'waiting' }), /status=waiting/);
});

test('completion-loop drains only behind gatePasses and latches NOT VERIFIED', () => {
  const src = read('harness/plugins/completion-loop.js');
  assert.ok(!src.includes('vmGateLine'), 'VM gate emitter removed from completion-loop');
  assert.ok(!src.includes('VM GATE'), 'no VM GATE text left in completion-loop');
  assert.match(src, /STEROIDS_GATE_BLOCK/);
  const calls = src.match(/gatePasses\(/g) || [];
  assert.ok(calls.length >= 4, `expected definition + 3 guarded drain sites, got ${calls.length}`);
  const notVerified = src.match(/NOT VERIFIED/g) || [];
  assert.ok(notVerified.length >= 3, `expected NOT VERIFIED latches, got ${notVerified.length}`);
  // Vanished-task plumbing: remembered last state + disk discriminator at
  // both inactive sites, no bare silent drain left.
  assert.ok((src.match(/remember\(/g) || []).length >= 4, 'remember() defined + called at context/watcher/tickIdle sites');
  assert.ok((src.match(/drainOrVanishedKick\(/g) || []).length >= 4, 'drainOrVanishedKick defined + called at both sites + repin guard');
  assert.ok(!src.includes('if (!cur.active) { queue.drain'), 'watcher must not silently drain inactive');
  assert.ok(!src.includes('if (!rated.active) { queue.drain'), 'tickIdle must not silently drain inactive');
  // Mirror copy stays gated too (same file, import-depth only differences).
  const mirror = read('plugins/opencode/completion-loop.js');
  assert.ok((mirror.match(/gatePasses\(/g) || []).length >= 4, 'opencode mirror is gate-guarded');
  assert.ok(!mirror.includes('if (!cur.active) { queue.drain'), 'mirror must not silently drain inactive');
  assert.match(src, /UNPINNED ×/, 'unpinned sessions are warned every prompt, escalating');
  assert.match(src, /STEROIDS_AUTOPIN/, 'auto-pin has an env opt-out');
  assert.match(src, /auto-pinned live session/, 'auto-pin placeholder goal is honest about having no checks');
});
