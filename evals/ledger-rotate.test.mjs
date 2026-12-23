// wave36 — ledger-rotate.test.mjs: hermetic tests for the size-gated ledger
// rotation (scripts/ledger-rotate.mjs). Uses the REAL verdict-chain module and
// the REAL verify-chain CLI against fixture ledgers in temp dirs ONLY: no live
// ledger, no queue mutation, no network, no LLM. Invariants proven: rotation at
// threshold; chain survives rotation (verify-chain exit 0 before AND after);
// append-during-rotation safety (never clobber; straddle detectable + the
// documented one-field repair is sound); no-row-loss across generations.
// Design rationale + interleaving table: REVIEW-wave36.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendChained, verifyChain, rowHash, anchorPath, readAnchor, writeAnchor, GENESIS } from './verdict-chain.mjs';
import { rotateOnce } from '../scripts/ledger-rotate.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRIPT = path.join(REPO, 'scripts', 'ledger-rotate.mjs');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `w36-${p}-`));
const verdict = (i) => ({ ts: new Date(1700000000000 + i * 1000).toISOString(), taskId: `task-${i}`, score: 90 + (i % 10), source: 'auto-rate' });
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()); } catch { return []; } };
const rowCount = (f) => lines(f).length;
const cli = (file, ...args) => spawnSync(process.execPath, [path.join(REPO, 'evals', 'verify-chain.mjs'), ...args, file], { encoding: 'utf8' });
const runRotate = (env) => spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...process.env, ...env } });
const chainedFixture = (name, n) => { const f = path.join(tmp(name), 'ledger.jsonl'); appendChained(f, Array.from({ length: n }, (_, i) => verdict(i + 1))); return f; };

// fsx wrapper with a post-rename hook: lets a test interleave a "concurrent
// writer" at the exact syscall boundary (verdict-chain.mjs injectable-fsx pattern).
const makeFsx = (afterRename) => ({
  statSync: (...a) => fs.statSync(...a),
  openSync: (...a) => fs.openSync(...a),
  closeSync: (...a) => fs.closeSync(...a),
  readSync: (...a) => fs.readSync(...a),
  writeSync: (...a) => fs.writeSync(...a),
  readFileSync: (...a) => fs.readFileSync(...a),
  writeFileSync: (...a) => fs.writeFileSync(...a),
  appendFileSync: (...a) => fs.appendFileSync(...a),
  existsSync: (...a) => fs.existsSync(...a),
  unlinkSync: (...a) => fs.unlinkSync(...a),
  rmSync: (...a) => fs.rmSync(...a),
  renameSync: (from, to) => { fs.renameSync(from, to); if (afterRename) afterRename(from, to); },
});

test('absent / empty / under-limit ledgers are no-ops', () => {
  const dir = tmp('noop');
  const absent = path.join(dir, 'gone.jsonl');
  let r = rotateOnce({ ledger: absent, limitBytes: 10 });
  assert.equal(r.rotated, false); assert.equal(r.reason, 'ledger-absent');

  const empty = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  r = rotateOnce({ ledger: empty, limitBytes: 10 });
  assert.equal(r.reason, 'under-limit', 'an empty ledger never spawns empty generations');

  const f = chainedFixture('noop2', 3);
  const before = fs.readFileSync(f);
  r = rotateOnce({ ledger: f, limitBytes: 1024 * 1024 });
  assert.equal(r.rotated, false); assert.equal(r.reason, 'under-limit');
  assert.deepEqual(fs.readFileSync(f), before, 'bytes untouched');
  assert.equal(fs.existsSync(`${f}.1`), false, 'no generation created');
});

test('over-limit: fresh empty ledger + byte-identical .1 + anchor travels with the generation', () => {
  const f = chainedFixture('rot', 20);
  const pre = fs.readFileSync(f);
  const headPre = readAnchor(f).head;
  const r = rotateOnce({ ledger: f, limitBytes: 1 });
  assert.equal(r.rotated, true);
  assert.equal(r.archive, `${f}.1`);
  assert.deepEqual(fs.readFileSync(`${f}.1`), pre, 'generation is byte-identical (rename moves, never rewrites)');
  assert.equal(fs.statSync(f).size, 0, 'fresh ledger exists (wx) and is empty');
  assert.equal(fs.existsSync(anchorPath(f)), false, 'the live anchor did not stay behind');
  assert.equal(readAnchor(`${f}.1`).head, headPre, 'archive anchor proves the archive head');
  assert.equal(r.chainPre.ok, true, 'pre-flight reported the intact chain');
});

test('verify-chain exits 0 BEFORE and AFTER rotation (real CLI, real module)', () => {
  const f = chainedFixture('chain', 5);
  assert.equal(cli(f).status, 0, 'intact before');
  rotateOnce({ ledger: f, limitBytes: 1 });
  assert.equal(cli(f).status, 0, 'empty fresh generation verifies (nothing to prove yet)');
  appendChained(f, [verdict(100)]); // first post-rotation writer
  assert.equal(cli(f).status, 0, 'live chain verifies after anchor re-seed');
  const live = lines(f).map((l) => JSON.parse(l));
  assert.equal(live[0].prevHash, GENESIS, 'new generation restarts at GENESIS (verdict-chain.mjs:146)');
  assert.equal(readAnchor(f).head, rowHash(live[0]), 'anchor re-seeded by the first append');
  assert.equal(cli(`${f}.1`).status, 0, 'archive keeps verifying standalone with its own anchor');
});

test('no-row-loss: row counts pre == post summed across generations', () => {
  const f = chainedFixture('rows', 40);
  appendChained(f, [verdict(41)]); // pre-rotation append: must land in the archive
  const n = rowCount(f);
  const r = rotateOnce({ ledger: f, limitBytes: 1 });
  assert.equal(rowCount(f) + rowCount(`${f}.1`), n, 'every pre-rotation row lives in exactly one generation');
  assert.equal(rowCount(`${f}.1`), n);
  assert.equal(rowCount(f), 0);
  assert.equal(r.rowsArchived, n);
});

test('append-during-rotation (EEXIST race): writer row never clobbered; straddle detectable; repair sound', () => {
  const f = chainedFixture('race', 10);
  const headPre = readAnchor(f).head;
  let fired = false;
  const fsx = makeFsx((from, to) => {
    if (!fired && from === f && to === `${f}.1`) {
      fired = true;
      // Simulate appendChained racing the rename: prevHash computed from the
      // OLD tail, but appendFileSync resolved to the (now absent) live path
      // and recreated it; its writeAnchor then lands on the live path too.
      const row = { ts: new Date().toISOString(), taskId: 'race-writer', score: 100, source: 'auto-rate', prevHash: headPre };
      fs.appendFileSync(f, `${JSON.stringify(row)}\n`);
      writeAnchor(f, rowHash(row), row, fsx, () => {});
    }
  });
  const r = rotateOnce({ ledger: f, limitBytes: 1, fsx });
  assert.equal(fired, true, 'the race was exercised');
  assert.equal(r.raced, true, 'rotation aborted on EEXIST instead of clobbering');
  assert.equal(r.rotated, false);
  assert.equal(rowCount(f), 1, "the writer's row survived in the live ledger");
  assert.equal(rowCount(`${f}.1`), 10, 'the pre-rotation rows are archived');
  // The straddle is DETECTED, never silent: first row links to the old
  // generation's head instead of GENESIS -> verify-chain code 1 at row 1.
  const v = verifyChain(f, fsx);
  assert.equal(v.code, 1);
  assert.equal(v.broken.line, 1);
  assert.match(v.broken.reason, /prevHash/);
  // The documented one-field repair restores exit 0 without moving ANY other
  // hash or the anchor: rowHash EXCLUDES prevHash (canonical() strips it), so
  // re-linking row 1 to GENESIS changes no back-link expectation.
  const repaired = lines(f).map((l, i) => (i === 0 ? JSON.stringify({ ...JSON.parse(l), prevHash: GENESIS }) : l));
  fs.writeFileSync(f, `${repaired.join('\n')}\n`);
  assert.equal(verifyChain(f, fsx).ok, true, 'repair: anchor + all back-links untouched by the re-link');
});

test('keep=2: generations shift .1 -> .2; each verifies with its own anchor; retention cap holds', () => {
  const f = chainedFixture('keep', 6);
  const gen1 = fs.readFileSync(f);
  rotateOnce({ ledger: f, limitBytes: 1, keep: 2 });
  assert.equal(fs.existsSync(`${f}.1`), true);
  appendChained(f, [verdict(50)]);
  rotateOnce({ ledger: f, limitBytes: 1, keep: 2 });
  assert.deepEqual(fs.readFileSync(`${f}.2`), gen1, 'older generation shifted intact (bytes preserved)');
  assert.equal(rowCount(`${f}.1`), 1, 'newest generation is .1');
  assert.equal(fs.existsSync(`${f}.3`), false, 'nothing beyond keep');
  assert.equal(cli(`${f}.1`).status, 0);
  assert.equal(cli(`${f}.2`).status, 0, 'shifted generation still verifies (its anchor traveled)');
});

test('rotator lock: a fresh lock blocks (no mutation), a stale lock is reaped', () => {
  const f = chainedFixture('lock', 3);
  const lock = `${f}.rotate.lock`;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  const blocked = rotateOnce({ ledger: f, limitBytes: 1 });
  assert.equal(blocked.locked, true);
  assert.equal(fs.existsSync(`${f}.1`), false, 'blocked rotator changed nothing');
  assert.equal(fs.existsSync(lock), true, 'blocked rotator did not release the holder lock');
  const old = new Date(Date.now() - 5 * 60_000); // live pid, silent past the window
  fs.utimesSync(lock, old, old);
  const r = rotateOnce({ ledger: f, limitBytes: 1 });
  assert.equal(r.rotated, true, 'stale lock reaped, rotation proceeded');
  assert.equal(fs.existsSync(lock), false, 'lock released');
});

test('legacy-only ledger (no prevHash, no anchor) rotates and stays grandfathered-ok', () => {
  const f = path.join(tmp('legacy'), 'ledger.jsonl');
  fs.writeFileSync(f, Array.from({ length: 5 }, (_, i) => JSON.stringify({ ts: '2026-12-01T00:00:00.000Z', taskId: `old-${i}`, score: i })).join('\n') + '\n');
  const r = rotateOnce({ ledger: f, limitBytes: 1 });
  assert.equal(r.rotated, true);
  assert.equal(r.chainPre.ok, true, 'legacy rows grandfather: ok code 0');
  assert.equal(fs.existsSync(`${f}.1.chain-head`), false, 'no anchor invented for a legacy archive');
  assert.equal(cli(`${f}.1`).status, 0);
  assert.equal(rowCount(f), 0);
});

test('CLI: JSON report on stdout, exit 0, env overrides honored', () => {
  const f = chainedFixture('cli', 4);
  const r1 = runRotate({ LEDGER_FILE: f, LEDGER_ROTATE_BYTES: '1', LEDGER_ROTATE_KEEP: '1' });
  assert.equal(r1.status, 0);
  const rep = JSON.parse(r1.stdout.trim().split('\n').pop());
  assert.equal(rep.rotated, true);
  assert.equal(fs.existsSync(`${f}.1`), true);
  const r2 = runRotate({ LEDGER_FILE: f, LEDGER_ROTATE_BYTES: String(1024 * 1024) });
  assert.equal(r2.status, 0, 'a no-op run is not a service failure');
  assert.equal(JSON.parse(r2.stdout.trim()).rotated, false);
});
