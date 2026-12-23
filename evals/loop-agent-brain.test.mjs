// loop-agent-brain.test.mjs — loop-agent with a scripted LOOP_AGENT_BRAIN.
//
// Spawns scripts/loop-agent.mjs with LOOP_AGENT_BRAIN pointing at a fake brain
// script created in os.tmpdir(). The fake brain accepts `chat -p -t -o` args and
// writes a chat envelope whose content is a JSON `files` map. STEROIDS_PROMPT_FILE
// is set to a temp prompt. Asserts the target file is written with expected
// content and the agent exits 0. No real model is ever called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const AGENT = fileURLToPath(new URL('../scripts/loop-agent.mjs', import.meta.url));

const TARGET = 'target.txt';
const EXPECTED = 'expected content\n';

// Fake brain: accepts `chat -p <prompt> -t -o <out>` and writes a chat envelope
// whose content is the JSON `files` map loop-agent writes to disk.
const BRAIN_SRC = `#!/usr/bin/env node
import fs from 'node:fs';

const argv = process.argv.slice(2);
const after = (flag) => argv[argv.indexOf(flag) + 1];
const out = after('-o');
if (!out) { process.stderr.write('fake-brain: missing -o\\n'); process.exit(2); }

const files = { 'target.txt': 'expected content\\n' };
const envelope = { choices: [{ message: { content: JSON.stringify({ files }) } }] };
fs.writeFileSync(out, JSON.stringify(envelope));
`;

test('loop-agent writes the target file via a fake LOOP_AGENT_BRAIN, exit 0', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-agent-brain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const brain = join(dir, 'fake-brain.mjs');
  writeFileSync(brain, BRAIN_SRC, { mode: 0o755 });

  const promptFile = join(dir, 'task.md');
  writeFileSync(promptFile, 'Write target.txt with the expected content.\n');

  const r = spawnSync(process.execPath, [AGENT], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      LOOP_AGENT_BRAIN: brain,
      STEROIDS_PROMPT_FILE: promptFile,
    },
  });

  assert.equal(r.status, 0, `loop-agent exited ${r.status}: ${r.stderr}`);
  assert.equal(
    readFileSync(join(dir, TARGET), 'utf8'),
    EXPECTED,
    'target file was not written with the expected content',
  );
});
