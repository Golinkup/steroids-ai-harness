// The loop agent's protocol, with the model replaced by a script.
//
// The agent is the only writer that acts on the model's reply, so what it
// refuses and what it tells the model are part of the verifier's protection:
// a reply that rewrites the contract must never reach the task directory, and a
// retry must be shown why the attempt before it failed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AGENT = fileURLToPath(new URL('../scripts/loop-agent.mjs', import.meta.url));

// A stand-in for `z-ai chat`: it writes the canned reply to the file named
// after -o, and keeps the prompt it was given (after -p) in the task directory.
const BRAIN = `import fs from 'node:fs';
const after = (flag) => process.argv[process.argv.indexOf(flag) + 1];
fs.writeFileSync('prompt-seen.txt', after('-p'));
fs.writeFileSync(after('-o'), JSON.stringify({ choices: [{ message: { content: fs.readFileSync('reply.json', 'utf8') } }] }));
`;

// `before` runs in the task directory before the agent starts.
function attempt(t, { reply, env = {}, before = () => {} }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-agent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const brain = path.join(dir, 'brain.mjs');
  writeFileSync(brain, BRAIN);
  writeFileSync(path.join(dir, 'reply.json'), reply);
  writeFileSync(path.join(dir, 'task.md'), '# Task: something\n');
  before(dir);
  const r = spawnSync(process.execPath, [AGENT], {
    cwd: dir, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, LOOP_AGENT_BRAIN: brain, STEROIDS_PROMPT_FILE: path.join(dir, 'task.md'), ...env },
  });
  return { dir, status: r.status, out: `${r.stdout}${r.stderr}`, prompt: readFileSync(path.join(dir, 'prompt-seen.txt'), 'utf8') };
}

const INPUTS = 'ship.json\nsteroids.contract.json\ntask.md';

test('a reply that rewrites the contract is refused as a whole: nothing is written, and the reason is said', (t) => {
  const reply = JSON.stringify({ files: { './steroids.contract.json': '{"goal":"mine","checks":[]}', 'probe.txt': 'ok\n' } });
  const run = attempt(t, { reply, env: { STEROIDS_TASK_INPUTS: INPUTS } });

  assert.equal(run.status, 1);
  assert.ok(!existsSync(path.join(run.dir, 'steroids.contract.json')), 'the contract was not written');
  assert.ok(!existsSync(path.join(run.dir, 'probe.txt')), 'nothing else from the refused reply was written either');
  assert.match(run.out, /refusing to write \.\/steroids\.contract\.json/);
});

test('a reply that stays on its own files is written', (t) => {
  const reply = JSON.stringify({ files: { 'probe.txt': 'ok\n', 'nested/other.txt': 'x' } });
  const run = attempt(t, { reply, env: { STEROIDS_TASK_INPUTS: INPUTS } });

  assert.equal(run.status, 0, run.out);
  assert.equal(readFileSync(path.join(run.dir, 'probe.txt'), 'utf8'), 'ok\n');
  assert.equal(readFileSync(path.join(run.dir, 'nested', 'other.txt'), 'utf8'), 'x');
});

test('the model is told which files belong to the task, after the task itself', (t) => {
  const reply = JSON.stringify({ files: { 'probe.txt': 'ok\n' } });
  const sealed = attempt(t, { reply, env: { STEROIDS_TASK_INPUTS: INPUTS } });
  const plain = attempt(t, { reply });

  assert.ok(sealed.prompt.startsWith('# Task: something\n'), 'the task is still the first thing the model reads');
  assert.match(sealed.prompt, /must not be in your reply: ship\.json, steroids\.contract\.json, task\.md/);
  assert.equal(plain.prompt, '# Task: something\n', 'with nothing sealed, the prompt is the task and nothing else');
});

test('a retry is shown the verifier\'s finding and its own earlier file', (t) => {
  const run = attempt(t, {
    reply: JSON.stringify({ files: { 'probe.txt': 'ok\n' } }),
    before: (dir) => writeFileSync(path.join(dir, 'probe.txt'), 'wrong\n'), // what the failed attempt left behind
    env: {
      STEROIDS_TASK_INPUTS: 'steroids.contract.json',
      STEROIDS_PREVIOUS_ERROR: '✗ probe: probe.txt does not contain ok',
      STEROIDS_PREVIOUS_FILES: 'probe.txt',
    },
  });

  assert.match(run.prompt, /Previous attempt — it FAILED verification/);
  assert.match(run.prompt, /✗ probe: probe\.txt does not contain ok/);
  assert.match(run.prompt, /Your previous version of probe\.txt/);
  assert.match(run.prompt, /wrong\n/, 'the earlier file is quoted, so the model can correct it');
  assert.equal(run.status, 0, run.out);
});
