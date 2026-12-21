// Shell-completion checks: the pure generator logic is exercised inline, and
// the shipped bash + zsh completion files are checked against the real CLI
// surface (top-level commands plus second-level subcommands).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const COMMAND = 'steroids';
const TOP_LEVEL = [
  'done', 'init-all', 'gate', 'status', 'evidence', 'check', 'lessons', 'memory',
  'context', 'probe', 'eval', 'sessions', 'replay', 'pin', 'graph', 'resume',
  'server', 'tools', 'browser', 'craft', 'compare', 'skill', 'doctor', 'audit',
  'watch', 'steroids', 'mcp:capabilities', 'mcp:inspect', 'help',
];
const SUBCOMMANDS = {
  done: ['init', 'verify', 'status', 'install', 'hook', 'loop', 'lock', 'unlock', 'reset'],
  graph: ['init', 'step', 'run', 'resume', 'checkpoint', 'state', 'plan'],
  tools: ['search', 'schema', 'call', 'catalog', 'meta', 'stats', 'progressive'],
  memory: ['retrieve', 'record', 'consolidate', 'stats'],
  eval: ['run', 'abc', 'code', 'llm-judge', 'agent-judge'],
  server: ['list', 'connect', 'disconnect', 'auto'],
};
const DONE_SUBCOMMANDS = SUBCOMMANDS.done;

// Pure function: shell name in, completion script out. Unknown shells throw.
function generateCompletion(shell) {
  const commands = TOP_LEVEL.join(' ');
  const doneSubcommands = DONE_SUBCOMMANDS.join(' ');
  const subcommandCase = Object.entries(SUBCOMMANDS)
    .map(([sub, words]) => `        ${sub}) subcommands=(${words.join(' ')}) ;;`)
    .join('\n');

  switch (shell) {
    case 'bash':
      return [
        `# bash completion for ${COMMAND}`,
        `_steroids() {`,
        `    local cur sub`,
        `    cur="\${COMP_WORDS[COMP_CWORD]}"`,
        `    sub="\${COMP_WORDS[1]}"`,
        `    if [[ "$COMP_CWORD" -eq 1 ]]; then`,
        `        local commands="${commands}"`,
        `        COMPREPLY=( $(compgen -W "$commands" -- "$cur") )`,
        `        return 0`,
        `    fi`,
        `    if [[ "$COMP_CWORD" -eq 2 && "$sub" == "done" ]]; then`,
        `        local words="${doneSubcommands}"`,
        `        COMPREPLY=( $(compgen -W "$words" -- "$cur") )`,
        `        return 0`,
        `    fi`,
        `    COMPREPLY=( $(compgen -f -- "$cur") )`,
        `}`,
        `complete -F _steroids ${COMMAND}`,
        '',
      ].join('\n');
    case 'zsh':
      return [
        `#compdef ${COMMAND}`,
        `# zsh completion for ${COMMAND}`,
        `_steroids() {`,
        `  local -a commands subcommands`,
        `  commands=(${commands})`,
        `  if (( CURRENT == 2 )); then`,
        `    _describe 'command' commands`,
        `    return`,
        `  fi`,
        `  if (( CURRENT == 3 )); then`,
        `    case "\${words[2]}" in`,
        subcommandCase,
        `    esac`,
        `    (( \${#subcommands} )) && _describe "\${words[2]} subcommand" subcommands`,
        `    return`,
        `  fi`,
        `  _files`,
        `}`,
        `compdef _steroids ${COMMAND}`,
        '',
      ].join('\n');
    case 'fish':
      return [
        `# fish completion for ${COMMAND}`,
        `complete -c ${COMMAND} -n "__fish_use_subcommand" -a "${commands}"`,
        `complete -c ${COMMAND} -n "__fish_seen_subcommand_from done" -a "${doneSubcommands}"`,
        '',
      ].join('\n');
    default:
      throw new Error(`unknown shell: ${shell} (expected bash, zsh, or fish)`);
  }
}

function assertCommon(output, shell) {
  assert.equal(typeof output, 'string', `${shell} completion should be a string`);
  assert.match(output, /\bsteroids\b/, `${shell} completion should name the steroids command`);
  assert.match(output, /\bdone\b/, `${shell} completion should contain the done subcommand`);
  assert.match(output, /\bgate\b/, `${shell} completion should contain the gate subcommand`);
}

test('bash completion contains steroids, done and gate', () => {
  const output = generateCompletion('bash');
  assertCommon(output, 'bash');
  assert.match(output, /complete -F _steroids steroids/);
});

test('zsh completion contains steroids, done and gate', () => {
  const output = generateCompletion('zsh');
  assertCommon(output, 'zsh');
  assert.match(output, /#compdef steroids/);
});

test('fish completion contains steroids, done and gate', () => {
  const output = generateCompletion('fish');
  assertCommon(output, 'fish');
  assert.match(output, /complete -c steroids/);
});

test('unknown shell is rejected', () => {
  for (const shell of ['powershell', 'tcsh', '', undefined]) {
    assert.throws(() => generateCompletion(shell), /unknown shell/, `shell ${String(shell)} should be rejected`);
  }
});

test('zsh generator covers second-level subcommands for done/graph/tools/memory/eval/server', () => {
  const output = generateCompletion('zsh');
  for (const [sub, words] of Object.entries(SUBCOMMANDS)) {
    assert.match(output, new RegExp(`${sub}\\) subcommands=\\(`), `zsh generator missing case for ${sub}`);
    for (const word of words) assert.ok(output.includes(word), `zsh generator missing ${sub} ${word}`);
  }
});

const readCompletion = (name) =>
  readFileSync(fileURLToPath(new URL(`../completions/${name}`, import.meta.url)), 'utf8');

test('shipped zsh completion defines compdef and covers all top-level commands', () => {
  const zsh = readCompletion('steroids-completion.zsh');
  assert.match(zsh, /^#compdef steroids/);
  assert.match(zsh, /compdef _steroids steroids/);
  assert.match(zsh, /\b_files\b/);
  for (const command of TOP_LEVEL) {
    assert.ok(zsh.includes(command), `zsh completion missing top-level command: ${command}`);
  }
});

test('shipped zsh completion mirrors bash second-level subcommands', () => {
  const zsh = readCompletion('steroids-completion.zsh');
  const bash = readCompletion('steroids-completion.bash');
  for (const [sub, words] of Object.entries(SUBCOMMANDS)) {
    assert.match(zsh, new RegExp(`${sub}\\)\\s+subcommands=\\(`), `zsh completion missing group ${sub}`);
    assert.match(bash, new RegExp(`${sub}\\)\\s+words="`), `bash completion missing group ${sub}`);
    for (const word of words) {
      assert.ok(zsh.includes(word), `zsh completion missing ${sub} subcommand: ${word}`);
      assert.ok(bash.includes(word), `bash completion missing ${sub} subcommand: ${word}`);
    }
  }
  for (const command of TOP_LEVEL) {
    assert.ok(bash.includes(command), `bash completion missing top-level command: ${command}`);
  }
});
