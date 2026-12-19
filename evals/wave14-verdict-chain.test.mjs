// verdict-chain.test.mjs — hermetic tests for the tamper-evident verdict chain
// (FEATURE-AMBITION #1). Temp dirs only: no live ledger, no queue mutation, no
// network, no Laya. Contract: exit 0 intact · 1 broken link (row ids reported)
// · 2 unreadable; legacy rows grandfathered, never broken.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendChained, verifyChain, GENESIS } from './verdict-chain.mjs';

const tmpFile = (rows = []) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-chain-')), 'ledger.jsonl');
  fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  return f;
};
const verdict = (i) => ({ ts: new Date(1700000000000 + i * 1000).toISOString(), taskId: `task-${i}`, score: 90 + i, complete: true, decision: 'stop', source: 'auto-rate' });
const read = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
const write = (f, ls) => fs.writeFileSync(f, ls.join('\n') + '\n');

test('chain intact -> exit 0', () => {
  const f = tmpFile();
  appendChained(f, [verdict(1), verdict(2), verdict(3)]);
  const r = verifyChain(f);
  assert.equal(r.code, 0);
  assert.equal(`${r.chained}/${r.grandfathered}`, '3/0');
});

test('legacy rows without prevHash are grandfathered, not broken (append-only too)', () => {
  const legacy = Array.from({ length: 40 }, (_, i) => ({ ts: '2026-12-01T00:00:00.000Z', taskId: `old-${i}`, score: i }));
  const f = tmpFile(legacy);
  const before = fs.readFileSync(f, 'utf8');
  appendChained(f, [verdict(1)]); // first chained row links to the last legacy row
  assert.ok(fs.readFileSync(f, 'utf8').startsWith(before), 'append-only: legacy bytes never rewritten');
  const r = verifyChain(f);
  assert.equal(r.code, 0);
  assert.equal(`${r.grandfathered}/${r.chained}`, '40/1');
});

test('first chained row on an empty ledger anchors to GENESIS', () => {
  const f = tmpFile();
  appendChained(f, [verdict(1)]);
  assert.equal(JSON.parse(read(f)[0]).prevHash, GENESIS);
});

test("flip one row's score -> exit 1 at the next row, with row ids", () => {
  const f = tmpFile();
  appendChained(f, [verdict(1), verdict(2), verdict(3)]);
  const ls = read(f);
  const mid = JSON.parse(ls[1]);
  mid.score = 0;
  write(f, [ls[0], JSON.stringify(mid), ls[2]]);
  const r = verifyChain(f);
  assert.equal(r.code, 1);
  assert.equal(r.broken.line, 3);
  assert.equal(r.broken.row.taskId, 'task-3');
  assert.equal(r.broken.prevRow.taskId, 'task-2'); // the tampered row is named
});

test('delete middle row -> exit 1 at row 2', () => {
  const f = tmpFile();
  appendChained(f, [verdict(1), verdict(2), verdict(3)]);
  const ls = read(f);
  write(f, [ls[0], ls[2]]);
  const r = verifyChain(f);
  assert.equal(r.code, 1);
  assert.equal(r.broken.line, 2);
  assert.equal(r.broken.row.taskId, 'task-3');
});

test('unchained row inserted after chain start -> broken, not grandfathered', () => {
  const f = tmpFile();
  appendChained(f, [verdict(1), verdict(2)]);
  fs.appendFileSync(f, JSON.stringify({ ts: 'x', taskId: 'forged', score: 100 }) + '\n');
  const r = verifyChain(f);
  assert.equal(r.code, 1);
  assert.equal(r.broken.line, 3);
  assert.match(r.broken.reason, /unchained/);
});

test('tampered evidenceManifest -> exit 1; unreadable ledger -> exit 2', () => {
  const f = tmpFile();
  appendChained(f, [verdict(1), verdict(2)], { manifestFor: () => 'e5f6'.repeat(8) });
  const ls = read(f);
  const first = JSON.parse(ls[0]);
  first.evidenceManifest = '00'.repeat(32);
  write(f, [JSON.stringify(first), ls[1]]);
  assert.equal(verifyChain(f).code, 1);
  assert.equal(verifyChain(path.join(os.tmpdir(), 'no-such-ledger.jsonl')).code, 2);
});
