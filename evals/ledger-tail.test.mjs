// ledger-tail.test.mjs — readLedgerTail() is the bounded-window sibling of
// readLedger() used by the queue tick's stall detection (growth-scan
// 2026-12-18: full parses of the append-only completion ledger ran under the
// queue lock on every tick — 62 ms at 6.5 MB, projected ~47 MB by week end).
// The ledger is append-only chronological, so a tail read must always return
// an exact suffix of the full row list and must always contain the globally
// newest row. These tests pin both invariants plus the fail-closed behaviour,
// using temp files only — no live ledger, no queue mutation, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readLedger, readLedgerTail } from './harness-score.mjs';

function tempLedger(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-tail-'));
  const file = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}
const row = (i, taskId = `t${i}`) => ({
  ts: new Date(1700000000000 + i * 1000).toISOString(),
  taskId,
  score: i,
});

test('a ledger that fits the window reads back identically to the full read', () => {
  const rows = Array.from({ length: 50 }, (_, i) => row(i));
  const file = tempLedger(rows);
  assert.deepEqual(readLedgerTail(file, { maxBytes: 1024 * 1024 }), rows);
  assert.deepEqual(readLedgerTail(file), rows); // default window
});

test('a truncated window returns an exact suffix of the full rows, newest last', () => {
  const rows = Array.from({ length: 400 }, (_, i) => row(i));
  const file = tempLedger(rows);
  const full = readLedger(file);
  assert.equal(full.length, 400);
  const tail = readLedgerTail(file, { maxBytes: 4096 }); // cuts mid-line
  assert.ok(tail.length > 0 && tail.length < full.length,
    `expected a strict suffix, tail=${tail.length} full=${full.length}`);
  // Exact-suffix invariant: whatever the window boundary did to line
  // alignment, the rows returned are the last N rows of the ledger, in order.
  assert.deepEqual(tail, full.slice(full.length - tail.length));
});

test('the globally newest row is always inside the window (stall-detection property)', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => row(i, `task-${i % 7}`));
  const file = tempLedger(rows);
  const tail = readLedgerTail(file, { maxBytes: 2048 });
  assert.ok(tail.length > 0, 'a 2 KiB window on a 450 KiB ledger still returns rows');
  assert.deepEqual(tail[tail.length - 1], rows[rows.length - 1],
    'the newest row must survive even a tiny window');
  assert.ok(tail.some((r) => r.taskId === 'task-3'),
    'recent rows for a given task are findable for the latest-ts lookup');
});

test('corrupt and blank lines are skipped, never fatal (same tolerance as readLedger)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-tail-'));
  const file = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(file,
    [JSON.stringify(row(1)), '{corrupt', '', JSON.stringify(row(2))].join('\n') + '\n');
  assert.deepEqual(readLedgerTail(file, { maxBytes: 4096 }), [row(1), row(2)]);
});

test('a missing file fails closed to an empty list; readLedger is untouched by the tail API', () => {
  assert.deepEqual(readLedgerTail(path.join(os.tmpdir(), 'definitely-missing-ledger.jsonl')), []);
  const rows = Array.from({ length: 300 }, (_, i) => row(i));
  const file = tempLedger(rows);
  // The full read still returns everything regardless of any window size…
  assert.equal(readLedger(file).length, 300);
  // …while the tail read stays bounded.
  assert.ok(readLedgerTail(file, { maxBytes: 100 }).length < 300);
});
