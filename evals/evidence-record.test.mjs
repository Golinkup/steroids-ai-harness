// evidence-record.test.mjs — pure validation semantics for a task-bound
// evidence record. The rules are re-declared inline so this suite pins the
// contract itself (right task, captured after the pin, real screenshot on
// disk) without depending on any side-effecting code path.

import test from 'node:test';
import assert from 'node:assert/strict';

const PIN_GRACE_MS = 1000;   // filesystem rounding tolerance
const MIN_SHOT_BYTES = 100;
const FUTURE_SKEW_MS = 60_000;

/** Pure evidence-record verdict: ok == gate may trust this record for `pin`. */
function validateEvidenceRecord(record, pin, nowMs) {
  if (!record || typeof record !== 'object') return { ok: false, reason: 'no evidence record' };
  if (record.taskId !== pin.taskId) return { ok: false, reason: `evidence belongs to task ${record.taskId}, not ${pin.taskId}` };
  const ts = Date.parse(record.ts);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'evidence has no valid timestamp' };
  if (ts > nowMs + FUTURE_SKEW_MS) return { ok: false, reason: 'evidence timestamp is in the future' };
  if (ts < pin.pinnedMs - PIN_GRACE_MS) return { ok: false, reason: 'evidence predates the task pin' };
  const shot = record.screenshot;
  if (!shot || !Number(shot.bytes) || shot.bytes < MIN_SHOT_BYTES || !shot.exists) {
    return { ok: false, reason: `screenshot missing or under ${MIN_SHOT_BYTES} bytes` };
  }
  return { ok: true, reason: `evidence for task ${pin.taskId} is valid` };
}

const PIN = { taskId: 'evidence-record-test', pinnedMs: Date.parse('2026-12-18T00:00:00.000Z') };
const NOW = Date.parse('2026-12-18T00:05:00.000Z');

const goodRecord = (over = {}) => ({
  taskId: PIN.taskId,
  ts: new Date(NOW).toISOString(),
  screenshot: { path: '/tmp/shot.png', bytes: 2048, exists: true },
  ...over,
});

test('evidence record for the pinned task passes', () => {
  const verdict = validateEvidenceRecord(goodRecord(), PIN, NOW);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.reason, 'evidence for task evidence-record-test is valid');
});

test('evidence recorded for another task fails', () => {
  const verdict = validateEvidenceRecord(goodRecord({ taskId: 'some-other-task' }), PIN, NOW);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /belongs to task some-other-task, not evidence-record-test/);
});

test('evidence captured before the task pin fails', () => {
  const stale = goodRecord({ ts: new Date(PIN.pinnedMs - 60_000).toISOString() });
  const verdict = validateEvidenceRecord(stale, PIN, NOW);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'evidence predates the task pin');
});

test('evidence captured exactly at the pin grace boundary still passes', () => {
  const edge = goodRecord({ ts: new Date(PIN.pinnedMs - PIN_GRACE_MS).toISOString() });
  assert.equal(validateEvidenceRecord(edge, PIN, NOW).ok, true);
});

test('evidence without a screenshot fails', () => {
  const verdict = validateEvidenceRecord(goodRecord({ screenshot: null }), PIN, NOW);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /screenshot missing/);
});

test('a missing evidence record fails closed', () => {
  assert.equal(validateEvidenceRecord(null, PIN, NOW).ok, false);
});