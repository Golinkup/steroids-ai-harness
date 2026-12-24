// Shell completions ship as repository files (bash + zsh). These tests read
// the real files and check required commands/subcommands instead of only
// generating expected strings: bash syntax is executed with `bash -n` when
// bash is available; zsh syntax is checked with `zsh -n` only when zsh exists
// (the environment may not have zsh, so textual assertions always run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASH_FILE = fileURLToPath(new URL('../completions/steroids-completion.bash', import.meta.url));
const ZSH_FILE = fileURLToPath(new URL('../completions/steroids-completion.zsh', import.meta.url));
const bash = readFileSync(BASH_FILE, 'utf8');
const zsh = readFileSync(ZSH_FILE, 'utf8');

const TOP_LEVEL = [
  'done', 'gate', 'status', 'graph', 'tools', 'memory', 'eval', 'server',
  'queue', 'watch', 'init-all', 'help',
];

const SUBCOMMANDS = {
  done: ['init', 'verify', 'status', 'install', 'hook', 'loop', 'lock', 'unlock', 'reset'],
  graph: ['init', 'step', 'run', 'resume', 'checkpoint', 'state', 'plan'],
  tools: ['search', 'schema', 'call', 'catalog', 'meta', 'stats', 'progressive'],
  memory: ['retrieve', 'record', 'consolidate', 'stats'],
  eval: ['run', 'abc', 'code', 'llm-judge', 'agent-judge', 'metrics'],
  server: ['list', 'connect', 'disconnect', 'auto'],
};

function hasWord(text, word) {
  return new RegExp(`(^|[\\s'"(])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([\\s'"):]|$)`).test(text);
}

function syntaxCheck(shell, file) {
  const r = spawnSync(shell, ['-n', file], { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') return { available: false };
  return { available: true, status: r.status, stderr: r.stderr };
}

test('bash completion file exists and defines the steroids completion', () => {
  assert.match(bash, /_steroids\(\)/);
  assert.match(bash, /complete -F _steroids steroids/);
  assert.ok(!bash.includes('\r'), 'bash completion should use LF line endings');
});

test('bash completion covers top-level commands including new CLI commands', () => {
  for (const cmd of TOP_LEVEL) assert.ok(hasWord(bash, cmd), `bash completion missing top-level command: ${cmd}`);
  assert.ok(hasWord(bash, 'queue'));
  assert.ok(hasWord(bash, 'watch'));
  assert.ok(hasWord(bash, 'init-all'));
});

test('bash completion covers subcommands for done|graph|tools|memory|eval|server', () => {
  for (const [group, words] of Object.entries(SUBCOMMANDS)) {
    const block = bash.match(new RegExp(`\\b${group}\\)[^\\n]*`));
    assert.ok(block, `bash completion has no case for ${group}`);
    for (const word of words) assert.ok(hasWord(block[0], word), `bash ${group} completion missing ${word}`);
  }
  assert.match(bash, /status.*--watch/s, 'bash done status should offer --watch');
});

test('bash completion parses with bash -n when bash is available', () => {
  const check = syntaxCheck('bash', BASH_FILE);
  if (!check.available) return;
  assert.equal(check.status, 0, check.stderr);
});

test('zsh completion exists and is registered with compdef', () => {
  assert.match(zsh, /#compdef steroids/);
  assert.match(zsh, /_steroids\(\)/);
  assert.match(zsh, /_describe/);
  assert.match(zsh, /_arguments/);
  assert.ok(!zsh.includes('\r'), 'zsh completion should use LF line endings');
});

test('zsh completion covers top-level commands and shell groups', () => {
  for (const cmd of TOP_LEVEL) assert.ok(hasWord(zsh, cmd), `zsh completion missing top-level command: ${cmd}`);
  assert.ok(hasWord(zsh, 'queue'));
  assert.ok(hasWord(zsh, 'watch'));
  assert.ok(hasWord(zsh, 'init-all'));
});

test('zsh completion covers subcommands for done|gate|graph|tools|memory|eval|server', () => {
  for (const [group, words] of Object.entries(SUBCOMMANDS)) {
    const block = zsh.match(new RegExp(`\\b${group}\\)[\\s\\S]*?;;`));
    assert.ok(block, `zsh completion has no case for ${group}`);
    for (const word of words) assert.ok(hasWord(block[0], word), `zsh ${group} completion missing ${word}`);
  }
  assert.match(zsh, /\bgate\)/, 'zsh completion should handle gate');
});

test('zsh completion parses with zsh -n when zsh is available', () => {
  const check = syntaxCheck('zsh', ZSH_FILE);
  if (!check.available) {
    // Most CI images do not ship zsh; textual assertions above still cover the file.
    return;
  }
  assert.equal(check.status, 0, check.stderr);
});
