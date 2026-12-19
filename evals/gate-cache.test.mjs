// gate-cache.test.mjs — pure gate-cache semantics, tested inline.
// Mirrors harness/gate-cache.mjs + docs/gate-cache.md: a gate verdict is
// bound to one task fingerprint and trusted only within the 15-minute
// staleness window; anything stale, mismatched, or missing fails closed.
// Pure logic inline: node:test + node:assert only, no filesystem, no clock.
import test from 'node:test';
import assert from 'node:assert/strict';

export const GATE_TTL_MS = 15 * 60 * 1000;
const FUTURE_SKEW_MS = 60_000;

// resolveGate(verdict, { expectedFingerprint, now }) -> { open, label, reason }
// verdict: { fingerprint, issuedAt, ok?, score?, threshold?, complete? }
// Fails closed (open:false, label "VM_UNKNOWN") for missing, stale,
// future-dated, or wrong-fingerprint verdicts — never a pass.
export function resolveGate(verdict, { expectedFingerprint, now, ttlMs = GATE_TTL_MS } = {}) {
  const unknown = (reason) => ({ open: false, label: 'VM_UNKNOWN', pass: false, reason });
  if (!verdict || typeof verdict !== 'object') return unknown('gate: no cached verdict');
  if (!expectedFingerprint || verdict.fingerprint !== expectedFingerprint) {
    return unknown('gate: fingerprint mismatch — verdict is for a different task');
  }
  if (!Number.isFinite(verdict.issuedAt) || !Number.isFinite(now)) {
    return unknown('gate: missing timestamp — no usable status cache');
  }
  const ageMs = now - verdict.issuedAt;
  if (ageMs < -FUTURE_SKEW_MS) return unknown('gate: future timestamp — cached verdict is NOT trusted');
  if (ageMs > ttlMs) return unknown('gate: stale verdict — cached score is NOT trusted');
  if (verdict.ok === false) return unknown('gate: refresh failed — no usable verdict');
  const pass = Boolean(verdict.complete || Number(verdict.score) >= Number(verdict.threshold));
  return {
    open: pass,
    label: pass ? 'VM_PASS' : 'VM_FAIL',
    pass,
    reason: pass ? 'gate: fresh verdict at or above threshold' : 'gate: fresh verdict below threshold',
    ageMs,
  };
}

const NOW = 1_700_000_000_000;
const FP = 'fp-gate-task-v1';
const passing = (overrides = {}) => ({
  fingerprint: FP, issuedAt: NOW - 5 * 60 * 1000, ok: true,
  score: 100, threshold: 90, complete: true, ...overrides,
});
const opts = { expectedFingerprint: FP, now: NOW };

test('gate: a fresh verdict within the window is used', () => {
  const gate = resolveGate(passing(), opts);
  assert.equal(gate.open, true);
  assert.equal(gate.label, 'VM_PASS');
  assert.equal(gate.ageMs, 5 * 60 * 1000);
  // Boundary: exactly at the TTL is still fresh (stale is age > TTL).
  assert.equal(resolveGate(passing({ issuedAt: NOW - GATE_TTL_MS }), opts).open, true);
});

test('gate: a stale verdict fails closed, however green it looks', () => {
  const gate = resolveGate(passing({ issuedAt: NOW - GATE_TTL_MS - 1 }), opts);
  assert.equal(gate.open, false);
  assert.equal(gate.pass, false);
  assert.equal(gate.label, 'VM_UNKNOWN');
  assert.match(gate.reason, /stale/);
});

test('gate: a verdict for a different fingerprint is rejected', () => {
  const gate = resolveGate(passing({ fingerprint: 'fp-other-task' }), opts);
  assert.equal(gate.open, false);
  assert.equal(gate.pass, false);
  assert.match(gate.reason, /fingerprint mismatch/);
  // A missing expected fingerprint also rejects, even a perfect verdict.
  assert.equal(resolveGate(passing(), { now: NOW }).open, false);
});

test('gate: missing or future-dated verdicts fail closed', () => {
  assert.equal(resolveGate(null, opts).open, false);
  assert.equal(resolveGate(passing({ issuedAt: Number.NaN }), opts).label, 'VM_UNKNOWN');
  assert.match(resolveGate(passing({ issuedAt: NOW + 24 * 3600 * 1000 }), opts).reason, /future/);
  assert.equal(resolveGate(passing({ ok: false }), opts).open, false);
});

test('gate: a fresh verdict below threshold is a fail, not unknown', () => {
  const gate = resolveGate(passing({ score: 10, complete: false }), opts);
  assert.equal(gate.open, false);
  assert.equal(gate.label, 'VM_FAIL');
});
