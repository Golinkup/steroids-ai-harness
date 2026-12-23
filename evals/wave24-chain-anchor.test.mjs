// wave24-chain-anchor.test.mjs — hermetic tests for the EXTERNAL HEAD ANCHOR
// (wave-24, red-team F1): appendChained() pins the head hash to a durable
// sidecar (<ledger>.chain-head); verifyChain()/verify-chain.mjs cross-check the
// last row against it. Temp dirs only: no live ledger, no queue mutation, no
// network, no Laya. Attack table + evidence: REVIEW-wave24.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendChained, verifyChain, rowHash, anchorPath, readAnchor } from './verdict-chain.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `w24-${p}-`));
const cli = (file, ...args) => spawnSync(process.execPath, [path.join(REPO, 'evals', 'verify-chain.mjs'), ...args, file], { encoding: 'utf8' });
const verdict = (i) => ({ ts: new Date(1700000000000 + i * 1000).toISOString(), taskId: `task-${i}`, score: 90 + i, source: 'auto-rate' });
const lines = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const rewrite = (f, ls) => fs.writeFileSync(f, ls.map((r) => JSON.stringify(r)).join('\n') + '\n');
const chained = (n) => { const f = path.join(tmp('anchor'), 'ledger.jsonl'); appendChained(f, Array.from({ length: n }, (_, i) => verdict(i + 1))); return f; };

test('intact chain -> verify ok + CLI 0; anchor tracks the head', () => {
  const f = chained(3);
  assert.equal(verifyChain(f).ok, true);
  assert.equal(readAnchor(f).head, rowHash(lines(f)[2]));
  assert.equal(cli(f).status, 0);
});

test('self-consistent rewrite of the LAST row -> code 1 with row id; CLI 1 (F1 fixed)', () => {
  const f = chained(3);
  const ls = lines(f);
  rewrite(f, [ls[0], ls[1], { ...ls[2], score: 0, prevHash: rowHash(ls[1]) }]); // prevHash recomputed: back-links intact
  const r = verifyChain(f);
  assert.equal(r.ok, false); assert.equal(r.code, 1);
  assert.equal(r.broken.row.taskId, 'task-3', 'the tampered last row is named');
  assert.match(r.broken.reason, /external anchor/);
  const c = cli(f);
  assert.equal(c.status, 1); assert.match(c.stderr, /task-3/);
});

test('forged chained APPEND (correct prevHash) and tail delete -> anchor catches both', () => {
  const f = chained(3);
  fs.appendFileSync(f, JSON.stringify({ ts: 'x', taskId: 'forged', score: 100, prevHash: rowHash(lines(f)[2]) }) + '\n');
  assert.equal(verifyChain(f).broken.row.taskId, 'forged', 'appended row is named');
  const f2 = chained(3);
  rewrite(f2, lines(f2).slice(0, 2)); // tail delete: back-links all stay valid
  const r = verifyChain(f2);
  assert.equal(r.code, 1); assert.match(r.broken.reason, /external anchor/);
});

test('middle-row rewrite still caught by back-links (existing behavior)', () => {
  const f = chained(3);
  const ls = lines(f);
  rewrite(f, [ls[0], { ...ls[1], score: 0 }, ls[2]]);
  const r = verifyChain(f);
  assert.equal(r.code, 1); assert.equal(r.broken.line, 3, 'reported at the next row, as before');
});

test('anchor deleted -> degraded code 2, not a pass; CLI 2 DEGRADED', () => {
  const f = chained(2);
  fs.rmSync(anchorPath(f));
  const r = verifyChain(f);
  assert.equal(r.ok, false); assert.equal(r.code, 2); assert.equal(r.degraded, true);
  const c = cli(f);
  assert.equal(c.status, 2); assert.match(c.stderr, /DEGRADED/);
});

test('legacy-only ledger -> grandfathered; anchor not required', () => {
  const f = path.join(tmp('legacy'), 'ledger.jsonl');
  fs.writeFileSync(f, Array.from({ length: 5 }, (_, i) => JSON.stringify({ ts: '2026-12-01T00:00:00.000Z', taskId: `old-${i}`, score: i })).join('\n') + '\n');
  assert.equal(fs.existsSync(anchorPath(f)), false);
  const r = verifyChain(f);
  assert.equal(r.ok, true); assert.equal(`${r.chained}/${r.grandfathered}`, '0/5');
  assert.equal(cli(f).status, 0);
});

test('--seed migration re-anchors the current head; idempotent; bare verify then passes', () => {
  const f = chained(2);
  fs.rmSync(anchorPath(f));
  const s1 = cli(f, '--seed');
  assert.equal(s1.status, 0); assert.match(s1.stdout, /ANCHOR SEEDED/);
  assert.equal(readAnchor(f).head, rowHash(lines(f)[1]));
  assert.equal(cli(f, '--seed').status, 0, 'second seed is idempotent');
  assert.equal(readAnchor(f).head, rowHash(lines(f)[1]));
  assert.equal(cli(f).status, 0);
});

test('appendChained refreshes the anchor across calls (head stays current)', () => {
  const f = path.join(tmp('refresh'), 'ledger.jsonl');
  appendChained(f, [verdict(1)]);
  appendChained(f, [verdict(2)]);
  assert.equal(readAnchor(f).head, rowHash(lines(f)[1]));
  assert.equal(verifyChain(f).ok, true);
});