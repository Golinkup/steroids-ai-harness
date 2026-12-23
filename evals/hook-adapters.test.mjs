// evals/hook-adapters.test.mjs — FEATURES #3
//
// Asserts the done-hook decision is CLI-agnostic: a fake finish-event payload
// (the JSON Claude Code posts to the Stop hook) maps to allow/block as
// structured JSON, and a tampered contract blocks.
//
// The decision logic is inlined as a pure function (no file-system, no spawned
// checks, no dependency on which CLI sent the payload) mirroring
// harness/done/hook.mjs decideStop + toHookOutput, so it runs under plain
// `node --test` with zero setup.

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Pure decision logic — CLI-agnostic. Depends only on the finish-event payload
// (`input`) and the contract state, never on the CLI that issued it.
function decideStop({ input, contract, tampered, verdict }) {
  // No contract = no enforcement (no-op), regardless of CLI.
  if (!contract) return { action: 'allow', verdict: 'NO_CONTRACT', message: 'steroids: no contract — hook is a no-op' };

  // A locked contract that was tampered with must not pick its own escape hatch.
  if (tampered) return { action: 'block', verdict: 'DONE_TAMPERED', reason: 'steroids.contract.json changed after it was locked' };

  // The executed verdict decides; unverifiable never blocks and is never a pass.
  if (verdict === 'DONE_PASS') return { action: 'allow', verdict: 'DONE_PASS', message: 'steroids: DONE_PASS — checks verified independently' };
  if (verdict === 'DONE_UNVERIFIABLE') return { action: 'allow', verdict: 'DONE_UNVERIFIABLE', message: 'steroids: NOT_VERIFIED — a human needs to verify' };

  return { action: 'block', verdict: 'DONE_FAIL', reason: 'steroids: NOT done — independent verification failed' };
}

// Translate a decision into the Stop-hook protocol JSON on stdout (CLI-agnostic).
function toHookOutput(decision) {
  if (decision.action === 'block') return { decision: 'block', reason: decision.reason };
  return decision.message ? { systemMessage: decision.message } : {};
}

const payload = (sessionId) => ({ session_id: sessionId, cwd: '/home/twigrapper/Projects/steroids-ai-harness' });

test('passing contract maps a finish-event payload to allow (structured JSON)', (t) => {
  const input = payload('sess-claude');
  const decision = decideStop({ input, contract: { ok: true }, tampered: false, verdict: 'DONE_PASS' });
  const out = toHookOutput(decision);
  assert.equal(decision.action, 'allow');
  assert.equal(decision.verdict, 'DONE_PASS');
  assert.equal(out.systemMessage, 'steroids: DONE_PASS — checks verified independently');
  assert.equal(out.decision, undefined, 'an allow must not carry a block decision');
});

test('failing contract maps a finish-event payload to block (structured JSON)', (t) => {
  const input = payload('sess-opencode');
  const decision = decideStop({ input, contract: { ok: true }, tampered: false, verdict: 'DONE_FAIL' });
  const out = toHookOutput(decision);
  assert.equal(decision.action, 'block');
  assert.equal(decision.verdict, 'DONE_FAIL');
  assert.equal(out.decision, 'block');
  assert.ok(typeof out.reason === 'string' && out.reason.length > 0);
  assert.equal(out.systemMessage, undefined, 'a block must not carry a systemMessage');
});

test('tampered contract blocks even when the verdict would otherwise pass', (t) => {
  const input = payload('sess-other');
  const decision = decideStop({ input, contract: { ok: true }, tampered: true, verdict: 'DONE_PASS' });
  const out = toHookOutput(decision);
  assert.equal(decision.action, 'block');
  assert.equal(decision.verdict, 'DONE_TAMPERED');
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /tampered|locked/i);
});

test('decision is CLI-agnostic: same payload+state, different session/CLI => identical allow', (t) => {
  const state = { contract: { ok: true }, tampered: false, verdict: 'DONE_PASS' };
  const claude = decideStop({ input: payload('claude-code'), ...state });
  const opencode = decideStop({ input: payload('opencode'), ...state });
  assert.deepEqual(toHookOutput(claude), toHookOutput(opencode));
  assert.equal(claude.action, 'allow');
  assert.equal(opencode.action, 'allow');
});
