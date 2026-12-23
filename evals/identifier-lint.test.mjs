// Hermetic tests for scripts/quality/identifier-lint.mjs (wave-41).
// Cases required by wave-41: fabricated env var -> flagged; real identifiers
// (BRAIN_MODEL, FEEDER_INTERVAL_MS vs live code) -> pass; negation-context ->
// NOT flagged. Fixture-repo cases run against a throwaway tree (zero external
// state); live cases run against the real repo root (walk-up from evals/, or
// IDENTIFIER_LINT_REPO). The lint script itself is resolved from the repo
// (IDENTIFIER_LINT_SCRIPT override for out-of-tree runs). No network, no LLM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.IDENTIFIER_LINT_REPO || path.resolve(HERE, '..');
const LINT = process.env.IDENTIFIER_LINT_SCRIPT || path.join(REPO, 'scripts', 'quality', 'identifier-lint.mjs');

function runLint(root, docPaths) {
  const r = spawnSync(process.execPath, [LINT, '--root', root, ...docPaths], { encoding: 'utf8' });
  assert.ok(r.stdout || r.stderr, 'lint produced no output at all');
  return r;
}

// Throwaway repo: harness/ code carries the "real" identifiers; package.json
// is the second corpus root file. Everything else the corpus spec lists is
// simply absent (the lint must tolerate missing dirs).
function fixtureRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'idl-'));
  mkdirSync(path.join(dir, 'harness'), { recursive: true });
  writeFileSync(
    path.join(dir, 'harness', 'core.mjs'),
    'export const BRAIN_MODEL = "model-x";\n' +
      'const FEEDER_INTERVAL_MS = 30000;\n' +
      'process.env.STEROIDS_QUEUE;\n',
  );
  writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture","scripts":{"tick":"node run.mjs tick"}}\n');
  return dir;
}

function writeDoc(dir, name, body) {
  const p = path.join(dir, name);
  writeFileSync(p, body);
  return p;
}

test('fabricated env var is flagged (REVIEW-IDENT, exit 1)', (t) => {
  const dir = fixtureRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const doc = writeDoc(dir, 'doc.md', 'Set `STEROIDS_FAKE_VAR_XYZ` to enable the feature.\n');
  const r = runLint(dir, [doc]);
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /REVIEW-IDENT/);
  assert.match(r.stdout, /STEROIDS_FAKE_VAR_XYZ/);
  assert.match(r.stdout, /doc\.md:1/);
});

test('real identifiers present in code pass (OK, exit 0)', (t) => {
  const dir = fixtureRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const doc = writeDoc(
    dir,
    'doc.md',
    'The worker reads `BRAIN_MODEL` and `FEEDER_INTERVAL_MS`, and honors `STEROIDS_QUEUE`.\n',
  );
  const r = runLint(dir, [doc]);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /IDENTIFIER-LINT OK/);
});

test('negation context is NOT flagged ("there is no", pre-position)', (t) => {
  const dir = fixtureRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Reference case shape: docs/denylist.md:119. DONE_BLOCKED is absent from
  // fixture code, so only the negation rule can keep this clean.
  const doc = writeDoc(dir, 'doc.md', 'There is no `DONE_BLOCKED` verdict in the codebase.\n');
  const r = runLint(dir, [doc]);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\n${r.stdout}${r.stderr}`);
  assert.doesNotMatch(r.stdout, /DONE_BLOCKED/);
});

test('negation context is NOT flagged (post-position variants)', (t) => {
  const dir = fixtureRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const doc = writeDoc(
    dir,
    'doc.md',
    'The verdict `DONE_BLOCKED` does not exist in code.\n' +
      'Old key `OLD_FAKE_KEY_X` was removed in wave 12.\n' +
      'Not a real setting: `NOT_REAL_SETTING`.\n',
  );
  const r = runLint(dir, [doc]);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\n${r.stdout}${r.stderr}`);
  assert.doesNotMatch(r.stdout, /DONE_BLOCKED|OLD_FAKE_KEY_X|NOT_REAL_SETTING/);
});

test('fabricated verdict without negation is flagged (DONE_* family)', (t) => {
  const dir = fixtureRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const doc = writeDoc(dir, 'doc.md', 'Use `DONE_BLOCKED` to stop the queue.\n');
  const r = runLint(dir, [doc]);
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /DONE_BLOCKED/);
});

test('fabricated dotted config key is flagged', (t) => {
  const dir = fixtureRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const doc = writeDoc(dir, 'doc.md', 'Tune `queue.fake_key_zzz` in the config.\n');
  const r = runLint(dir, [doc]);
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /queue\.fake_key_zzz/);
});

test('live: BRAIN_MODEL and FEEDER_INTERVAL_MS exist in live code and pass', (t) => {
  const dir = fixtureRepo(); // scratch doc holder only; lint runs against REPO
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Sanity: the identifiers must really be in live non-doc code, or this case
  // is meaningless (they live in bin/steroids-worker.mjs / bin/steroids-feeder.mjs).
  const worker = readFileSync(path.join(REPO, 'bin', 'steroids-worker.mjs'), 'utf8');
  assert.ok(worker.includes('BRAIN_MODEL'), 'live bin/steroids-worker.mjs lost BRAIN_MODEL');
  const feeder = readFileSync(path.join(REPO, 'bin', 'steroids-feeder.mjs'), 'utf8');
  assert.ok(feeder.includes('FEEDER_INTERVAL_MS'), 'live bin/steroids-feeder.mjs lost FEEDER_INTERVAL_MS');
  const doc = writeDoc(dir, 'doc.md', 'Tuning: `BRAIN_MODEL` and `FEEDER_INTERVAL_MS`.\n');
  const r = runLint(REPO, [doc]);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /IDENTIFIER-LINT OK/);
});

test('live: docs/denylist.md:119 negation reference case never flags DONE_BLOCKED', (t) => {
  const denylist = path.join(REPO, 'docs', 'denylist.md');
  // The canonical correction must still be present; if it moved, update this guard.
  assert.match(
    readFileSync(denylist, 'utf8'),
    /There is no `DONE_BLOCKED` verdict in the codebase\./,
    'docs/denylist.md lost the canonical DONE_BLOCKED negation sentence',
  );
  const r = runLint(REPO, [denylist]);
  // denylist.md may flag OTHER identifiers (exit 1) — what must never happen
  // is DONE_BLOCKED being among them.
  assert.ok(r.status === 0 || r.status === 1, `unexpected exit ${r.status}\n${r.stderr}`);
  assert.doesNotMatch(r.stdout, /DONE_BLOCKED/, 'DONE_BLOCKED must not be flagged (negation rule)');
});
