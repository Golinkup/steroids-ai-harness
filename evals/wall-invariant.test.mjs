// wall-invariant.test.mjs — the wall around the brain must always cover the
// brain's own retry budget: scripts/brain.mjs makes up to 3 attempts with
// 1s then 2s backoff, so 3 x BRAIN_TIMEOUT_MS + 3000 (brain-adapter.md).
// Both walls — work-loop's spawn of loop-agent and loop-agent's spawn of the
// brain — come from scripts/loop-wall.mjs, so the invariant is pinned on the
// helper itself, on the override, and on both scripts really using it.
// Neither script exports its wall (both are side-effect scripts), so their
// agreement is checked structurally (same helper, no side constants) plus
// one behavioural check of the override through a stub brain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wallMs, BRAIN_BACKOFF_MS } from '../scripts/loop-wall.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the default wall covers 3 x BRAIN_TIMEOUT_MS + backoff for every budget', () => {
  for (const brainTimeout of [60000, 200000, 300000, 600000]) {
    const wall = wallMs({ BRAIN_TIMEOUT_MS: String(brainTimeout) });
    assert.ok(wall >= 3 * brainTimeout + BRAIN_BACKOFF_MS,
      `BRAIN_TIMEOUT_MS=${brainTimeout}: wall ${wall} < budget ${3 * brainTimeout + BRAIN_BACKOFF_MS}`);
  }
});

test('with no env the wall is the historical 660000 floor, covering the 200000 default', () => {
  assert.equal(wallMs({}), 660000);
  assert.ok(wallMs({}) >= 3 * 200000 + BRAIN_BACKOFF_MS); // 603000
});

test('LOOP_AGENT_TIMEOUT_MS overrides the derived wall; a bad value never becomes the wall', () => {
  assert.equal(wallMs({ LOOP_AGENT_TIMEOUT_MS: '1234', BRAIN_TIMEOUT_MS: '900000' }), 1234);
  assert.equal(wallMs({ LOOP_AGENT_TIMEOUT_MS: '0' }), 660000); // falls back, never wall 0
  assert.equal(wallMs({ LOOP_AGENT_TIMEOUT_MS: 'nonsense' }), 660000);
});

test('work-loop and loop-agent both take the wall from scripts/loop-wall.mjs', () => {
  const workLoop = readFileSync(path.join(REPO, 'scripts', 'work-loop.mjs'), 'utf8');
  const loopAgent = readFileSync(path.join(REPO, 'scripts', 'loop-agent.mjs'), 'utf8');
  assert.match(workLoop, /import \{ wallMs \} from '\.\/loop-wall\.mjs'/);
  assert.match(loopAgent, /import \{ wallMs \} from "\.\/loop-wall\.mjs"/);
  assert.match(workLoop, /timeout: wallMs\(\)/);
  assert.match(loopAgent, /BRAIN_WALL_MS = wallMs\(\)/);
  assert.doesNotMatch(workLoop, /timeout: 240000/); // the old hardcoded wall
});

test('loop-agent kills a brain that outlives LOOP_AGENT_TIMEOUT_MS (stub brain)', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wall-invariant-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const brain = path.join(dir, 'brain.mjs');
  // A stub that overruns any short wall: blocks 5s, writes nothing.
  writeFileSync(brain, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);\n');
  const prompt = path.join(dir, 'task.md');
  writeFileSync(prompt, '# Task: something\n');
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'loop-agent.mjs')], {
    cwd: dir, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, LOOP_AGENT_BRAIN: brain, STEROIDS_PROMPT_FILE: prompt, LOOP_AGENT_TIMEOUT_MS: '600' },
  });
  assert.equal(r.status, 1, `loop-agent should fail closed when the wall kills the brain: ${r.stderr}`);
  assert.ok(Date.now() - t0 < 5000, `the 600ms wall should end the run far before the stub's 5s`);
});
