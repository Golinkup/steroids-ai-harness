// Fresh-window deadline semantics, tested inline (no files, no clock mocks).
// Model: worker state { startedAt, deadlineAt } where deadlineAt = startedAt + budget.
// Live deadline  = now < deadlineAt  -> keep the persisted window unchanged
// Expired deadline = now >= deadlineAt -> a fresh window on start:
//   new startedAt/deadlineAt (now + budget), resumeCount reset
// Missing deadline -> defaults to startedAt + budget

import { test } from 'node:test';
import assert from 'node:assert/strict';

const BUDGET_MS = 86400000; // 24h
const DAY_MS = 24 * 60 * 60 * 1000;

const persist = (nowMs) => ({
  version: 1,
  startedAt: nowMs,
  deadlineAt: nowMs + BUDGET_MS,
  budgetMs: BUDGET_MS,
  resumeCount: 0,
});

const loadState = (saved, nowMs) => {
  if (!saved) return persist(nowMs); // first start
  if (!Number.isFinite(saved.deadlineAt)) {
    saved.deadlineAt = saved.startedAt + (saved.budgetMs || BUDGET_MS); // default: start + budget
  }
  if (saved.deadlineAt <= nowMs) return persist(nowMs); // expired -> fresh window
  return saved;
};

test('24h budget is 86400000 ms', () => {
  assert.equal(BUDGET_MS, 86400000);
  assert.equal(BUDGET_MS, DAY_MS);
});

test('a live deadline is kept unchanged across a start', () => {
  const startedAt = 1_000_000;
  const saved = persist(startedAt);
  const now = startedAt + 23 * 60 * 60 * 1000; // 23h in: still live
  const s = loadState(saved, now);
  assert.equal(s.deadlineAt, startedAt + BUDGET_MS); // window untouched
  assert.equal(s.startedAt, startedAt);
  // one ms before the deadline it is still live
  assert.equal(loadState(saved, startedAt + BUDGET_MS - 1).deadlineAt, startedAt + BUDGET_MS);
});

test('an expired deadline starts a fresh window', () => {
  const startedAt = 2_000_000;
  const saved = persist(startedAt);
  saved.resumeCount = 4;
  const now = startedAt + BUDGET_MS; // at the deadline: expired
  const s = loadState(saved, now);
  assert.notEqual(s.startedAt, startedAt); // reset start
  assert.equal(s.deadlineAt, now + BUDGET_MS); // new 24h deadline from now
  assert.equal(s.resumeCount, 0); // resume count reset
  // just past the deadline is also a fresh window, never the old one
  assert.equal(loadState(saved, now + 1).deadlineAt, now + 1 + BUDGET_MS);
});

test('a missing deadline defaults to start plus budget', () => {
  const startedAt = 3_000_000;
  const saved = { version: 1, startedAt, budgetMs: BUDGET_MS };
  assert.equal(saved.deadlineAt, undefined);
  const s = loadState(saved, startedAt + 60 * 60 * 1000); // 1h in, no deadline yet
  assert.equal(s.deadlineAt, startedAt + BUDGET_MS); // filled in as startedAt + budget
  // a defaulted deadline is respected as live, not replaced
  assert.equal(loadState(s, startedAt + 2 * 60 * 60 * 1000).deadlineAt, startedAt + BUDGET_MS);
});

test('a missing budget defaults to 24h', () => {
  const startedAt = 4_000_000;
  const s = loadState({ version: 1, startedAt }, startedAt);
  assert.equal(s.deadlineAt, startedAt + 86400000);
});