import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runMjs = path.join(repoRoot, 'harness', 'run.mjs');

// wave-46 (class A, eval hygiene): these tests used to spawn `evidence pack`
// against the REAL $HOME and assert on whatever evidence happened to exist
// there — green only because the live HOME holds HARNESS-TASKS/*.evidence.json,
// and a hard ENOENT (harness/run.mjs evidence-pack readdirSync) under any HOME
// without them. Same assertions, fixture-backed: a scratch HOME with the real
// layout (HARNESS-TASKS/<sid>.evidence.json + its screenshot) and known bytes,
// so the manifest and the re-hash are deterministic. The real HOME is never
// read, and the suite stays green under HOME=/tmp/empty-home.
function fixtureHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'evpack-'));
  const taskDir = path.join(home, 'HARNESS-TASKS');
  fs.mkdirSync(taskDir, { recursive: true });
  const shot = path.join(home, 'shot.png');
  fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
  fs.writeFileSync(path.join(taskDir, 'ses_fixture.evidence.json'), `${JSON.stringify({
    taskId: 'fixture-task', screenshots: [{ path: shot }],
  })}\n`);
  return home;
}

function runEvidencePack(home) {
  const result = spawnSync(process.execPath, [runMjs, 'evidence', 'pack', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, HOME: home },
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error?.message ?? ''}`);
  assert.equal(
    result.status,
    0,
    `evidence pack exited ${result.status}: ${String(result.stderr || result.stdout || '').slice(0, 500)}`,
  );
  let manifest;
  try {
    manifest = JSON.parse(result.stdout);
  } catch {
    assert.fail(`evidence pack --json did not emit valid JSON: ${String(result.stdout).slice(0, 500)}`);
  }
  return manifest;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;

test('evidence pack --json emits files with path, bytes, and sha256', (t) => {
  const home = fixtureHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const manifest = runEvidencePack(home);
  assert.ok(Array.isArray(manifest.files), 'manifest.files must be an array');
  assert.equal(manifest.count, manifest.files.length, 'manifest.count must match files.length');
  assert.ok(manifest.files.length > 0, 'manifest.files must not be empty');

  for (const entry of manifest.files) {
    assert.equal(typeof entry.path, 'string', `file path must be a string: ${JSON.stringify(entry)}`);
    assert.ok(entry.path.length > 0, 'file path must be non-empty');
    assert.ok(
      Number.isInteger(entry.bytes) && entry.bytes >= 0,
      `file bytes must be a non-negative integer for ${entry.path}`,
    );
    assert.equal(typeof entry.sha256, 'string', `file sha256 must be a string for ${entry.path}`);
    assert.match(entry.sha256, SHA256_RE, `sha256 must be 64 hex chars for ${entry.path}: ${entry.sha256}`);
  }
});

test('re-hashing each file on disk matches the manifest sha256 and bytes', (t) => {
  const home = fixtureHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const manifest = runEvidencePack(home);
  assert.ok(Array.isArray(manifest.files), 'manifest.files must be an array');
  assert.ok(manifest.files.length > 0, 'manifest.files must not be empty');

  for (const entry of manifest.files) {
    assert.match(entry.sha256, SHA256_RE, `sha256 must be 64 hex chars for ${entry.path}`);
    const buf = fs.readFileSync(entry.path);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    assert.equal(sha256, entry.sha256.toLowerCase(), `sha256 mismatch for ${entry.path}`);
    assert.equal(buf.length, entry.bytes, `bytes mismatch for ${entry.path}`);
  }
});
