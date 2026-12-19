// Pure shell-completion generator logic, defined inline so the bash, zsh and
// fish completion outputs can be unit-tested without those shells installed,
// spawning processes, or reading completion files from disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const COMMAND = 'steroids';
const TOP_LEVEL = ['done', 'gate', 'status', 'graph', 'tools', 'memory', 'eval', 'server', 'help'];
const DONE_SUBCOMMANDS = ['init', 'verify', 'status', 'install', 'hook', 'loop', 'lock', 'unlock', 'reset'];

// Pure function: shell name in, completion script out. Unknown shells throw.
function generateCompletion(shell) {
  const commands = TOP_LEVEL.join(' ');
  const doneSubcommands = DONE_SUBCOMMANDS.join(' ');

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
        `  local -a commands`,
        `  commands=(${commands})`,
        `  _arguments '1:command:($commands)' '*::arg:_files'`,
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
