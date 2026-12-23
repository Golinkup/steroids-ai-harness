import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BRAIN = fileURLToPath(new URL('../scripts/brain.mjs', import.meta.url));

// Run scripts/brain.mjs as the loop agent would: `chat -p <prompt> -t -o <out>`.
function runBrain(args, env = {}) {
  return spawnSync(process.execPath, [BRAIN, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ...env },
  });
}

// Write an executable fake CLI binary (shell script) and return its path.
// These stand in for real claude/opencode; no real model is ever called.
function fakeBin(dir, name, content) {
  const p = join(dir, name);
  writeFileSync(p, content, { mode: 0o755 });
  return p;
}

function freshDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'brain-adapter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const chatArgs = ['chat', '-p', 'say hi', '-t', '-o'];

test('claude provider extracts the result from the last JSONL row', (t) => {
  const dir = freshDir(t);
  const out = join(dir, 'out.json');
  const claude = fakeBin(dir, 'fake-claude', `#!/bin/sh
printf '%s\\n' '{"result":"ignored"}' '{"result":"last wins"}'
exit 0
`);
  const r = runBrain(chatArgs.concat(out), {
    BRAIN_PROVIDER: 'claude',
    BRAIN_CLAUDE_BIN: claude,
  });
  assert.equal(r.status, 0, r.stderr);
  const envelope = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(envelope.choices[0].message.content, 'last wins');
});

test('opencode provider extracts text from the last part.type===text JSONL row', (t) => {
  const dir = freshDir(t);
  const out = join(dir, 'out.json');
  const opencode = fakeBin(dir, 'fake-opencode', `#!/bin/sh
printf '%s\\n' '{"part":{"type":"text","text":"ignored"}}' '{"part":{"type":"text","text":"final text"}}'
exit 0
`);
  const r = runBrain(chatArgs.concat(out), {
    BRAIN_PROVIDER: 'opencode',
    BRAIN_OPENCODE_BIN: opencode,
  });
  assert.equal(r.status, 0, r.stderr);
  const envelope = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(envelope.choices[0].message.content, 'final text');
});

test('429 rate limit retries then fails closed with no out file', (t) => {
  const dir = freshDir(t);
  const out = join(dir, 'out.json');
  const claude = fakeBin(dir, 'fake-claude-429', `#!/bin/sh
echo '429 rate limit exceeded' >&2
exit 1
`);
  const r = runBrain(chatArgs.concat(out), {
    BRAIN_PROVIDER: 'claude',
    BRAIN_CLAUDE_BIN: claude,
  });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(existsSync(out), false, 'out file must not exist after fail-closed');
  assert.match(r.stderr, /429/);
});

test('success envelope has the exact shape choices[0].message.content', (t) => {
  const dir = freshDir(t);
  const out = join(dir, 'out.json');
  const claude = fakeBin(dir, 'fake-claude-shape', `#!/bin/sh
printf '%s\\n' '{"result":"envelope body"}'
exit 0
`);
  const r = runBrain(chatArgs.concat(out), {
    BRAIN_PROVIDER: 'claude',
    BRAIN_CLAUDE_BIN: claude,
  });
  assert.equal(r.status, 0, r.stderr);
  const envelope = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(Array.isArray(envelope.choices));
  assert.equal(envelope.choices.length, 1);
  assert.ok(envelope.choices[0].message);
  assert.equal(envelope.choices[0].message.content, 'envelope body');
});

test('stale out file is removed at start, not left behind', (t) => {
  const dir = freshDir(t);
  const out = join(dir, 'out.json');
  writeFileSync(out, 'STALE-JUNK-CONTENT');
  const claude = fakeBin(dir, 'fake-claude', `#!/bin/sh
printf '%s\\n' '{"result":"fresh"}'
exit 0
`);
  const r = runBrain(chatArgs.concat(out), {
    BRAIN_PROVIDER: 'claude',
    BRAIN_CLAUDE_BIN: claude,
  });
  assert.equal(r.status, 0, r.stderr);
  const content = readFileSync(out, 'utf8');
  assert.ok(!content.includes('STALE-JUNK-CONTENT'), 'stale content must be gone');
  assert.equal(JSON.parse(content).choices[0].message.content, 'fresh');
});

test('missing -o or -p exits 2', (t) => {
  const missingOut = runBrain(['chat', '-p', 'say hi'], {});
  assert.equal(missingOut.status, 2, `expected 2 without -o, got ${missingOut.status}: ${missingOut.stderr}`);

  const missingPrompt = runBrain(['chat', '-o', 'out.json'], {});
  assert.equal(missingPrompt.status, 2, `expected 2 without -p, got ${missingPrompt.status}: ${missingPrompt.stderr}`);

  const noArgs = runBrain(['chat'], {});
  assert.equal(noArgs.status, 2, `expected 2 with no args, got ${noArgs.status}: ${noArgs.stderr}`);
});
