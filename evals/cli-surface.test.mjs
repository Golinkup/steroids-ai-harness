// End-to-end checks for the CLI surface: every advertised command must either
// work or fail honestly, and a session id must round-trip through graph state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUN = fileURLToPath(new URL('../harness/run.mjs', import.meta.url));
const run = (args, env = {}) =>
  spawnSync(process.execPath, [RUN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60000,
  });

test('tools stats reports servers without crashing', () => {
  const r = run(['tools', 'stats']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(typeof JSON.parse(r.stdout).servers, 'number');
});

test('mcp:capabilities and mcp:inspect are real commands', () => {
  for (const cmd of ['mcp:capabilities', 'mcp:inspect']) {
    const r = run([cmd]);
    assert.equal(r.status, 0, `${cmd}: ${r.stderr}`);
    assert.doesNotThrow(() => JSON.parse(r.stdout), cmd);
  }
});

test('unknown command exits 64 and the usage lists the real command groups', () => {
  const r = run(['nope']);
  assert.equal(r.status, 64);
  for (const cmd of ['graph', 'tools', 'memory', 'mcp:capabilities']) {
    assert.ok(r.stderr.includes(cmd), `usage missing ${cmd}: ${r.stderr}`);
  }
});

test('graph session roundtrip works with a ses_ id', () => {
  const env = { HARNESS_GRAPH_DIR: mkdtempSync(join(tmpdir(), 'graph-cli-')) };
  const s = 'ses_cli_test';
  const init = run(['graph', 'init', '--session', s, '--goal', 'cli roundtrip'], env);
  assert.equal(init.status, 0, init.stderr);

  const plan = run(['graph', 'plan', '--session', s, 'one', 'two'], env);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /Plan set with 2 steps/);

  const state = run(['graph', 'state', '--session', s], env);
  assert.equal(state.status, 0, state.stderr);
  assert.equal(JSON.parse(state.stdout).task.plan.length, 2);

  const stats = run(['memory', 'stats', '--session', s], env);
  assert.equal(stats.status, 0, stats.stderr);

  const recorded = run(['memory', 'record', '--session', s, '--content', 'deploy uses pm2', '--type', 'semantic'], env);
  assert.equal(recorded.status, 0, recorded.stderr);
  const after = JSON.parse(run(['memory', 'stats', '--session', s], env).stdout);
  assert.equal(after.semantic.facts, 1);
  const retrieved = run(['memory', 'retrieve', '--session', s, '--query', 'deploy'], env);
  assert.equal(retrieved.status, 0, retrieved.stderr);
  assert.match(retrieved.stdout, /deploy uses pm2/);

  const done = run(['graph', 'run', '--session', s], env);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /Graph run completed/);
});

test('watch --help documents loop flags and --plain/--json status stay clean', () => {
  const help = run(['watch', '--help']);
  assert.equal(help.status, 0, help.stderr);
  for (const flag of ['--once', '--debounce', '--interval', '--max-runs', '--json', '--plain']) {
    assert.ok(help.stdout.includes(flag), `watch --help missing ${flag}: ${help.stdout}`);
  }

  const plain = run(['status', '--plain'], { FORCE_COLOR: '1' });
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(!plain.stdout.includes('\u001b['), '--plain status must not contain ANSI escapes');

  const json = run(['status', '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(typeof JSON.parse(json.stdout).verdict, 'string');
});

test('skills and after-gate aliases resolve to the real commands', () => {
  const skills = run(['skills']);
  assert.equal(skills.status, 64);
  assert.match(skills.stderr, /run\.mjs skill/);

  const afterGate = run(['after-gate']);
  assert.equal(afterGate.status, 64);
  assert.match(afterGate.stderr, /run\.mjs after/);

  // The alias must carry its arguments through to the real command.
  const skillsList = run(['skills', 'list']);
  assert.equal(skillsList.status, 0, skillsList.stderr);
  assert.ok(skillsList.stdout.trim().length > 0);
});

test('memory inert path points at the standalone MCP memory tools', () => {
  const env = { HARNESS_GRAPH_DIR: mkdtempSync(join(tmpdir(), 'graph-cli-inert-')) };
  const r = run(['memory', 'stats'], env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No active task/);
  assert.match(r.stderr, /steroids_memory_recall/);
});
