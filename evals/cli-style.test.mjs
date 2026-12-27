// X7: colored + plain output helper driven by NO_COLOR / --plain / TTY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODES, stripAnsi, detectColorMode, createStyler, stylerFor } from '../harness/cli/style.mjs';

const ESC = String.fromCharCode(27);
const tty = { isTTY: true };
const pipe = { isTTY: false };

test('detectColorMode: plain for non-TTY, color for TTY by default', () => {
  assert.deepEqual(detectColorMode({ env: {}, stream: pipe }), { color: false, plain: true, reason: 'not-tty' });
  assert.deepEqual(detectColorMode({ env: {}, stream: tty }), { color: true, plain: false, reason: 'tty' });
});

test('NO_COLOR disables color unless it is the empty string', () => {
  assert.equal(detectColorMode({ env: { NO_COLOR: '1' }, stream: tty }).color, false);
  assert.equal(detectColorMode({ env: { NO_COLOR: 'false' }, stream: tty }).plain, true);
  assert.equal(detectColorMode({ env: { NO_COLOR: '' }, stream: tty }).color, true);
  assert.equal(detectColorMode({ env: { NO_COLOR: '1', NO_COLOR_ALWAYS: '1' }, stream: tty }).reason, 'NO_COLOR');
});

test('--plain / --no-color overrides TTY and FORCE_COLOR', () => {
  const env = { FORCE_COLOR: '1' };
  for (const argv of [['--plain'], ['--no-color'], ['--json', '--plain']]) {
    const mode = detectColorMode({ argv, env, stream: tty });
    assert.equal(mode.color, false, argv.join(' '));
    assert.equal(mode.plain, true);
    assert.equal(mode.reason, '--plain');
  }
  // NO_COLOR beats --color: disabling is the safer choice.
  assert.equal(detectColorMode({ argv: ['--color'], env: { NO_COLOR: '1' }, stream: tty }).color, false);
});

test('FORCE_COLOR enables color off a TTY; 0 and TERM=dumb disable it', () => {
  for (const value of ['1', '2', '3', 'true']) {
    assert.equal(detectColorMode({ env: { FORCE_COLOR: value }, stream: pipe }).color, true, value);
  }
  assert.equal(detectColorMode({ env: { FORCE_COLOR: '0' }, stream: tty }).color, false);
  assert.equal(detectColorMode({ env: { TERM: 'dumb' }, stream: tty }).color, false);
  assert.equal(detectColorMode({ argv: ['--color'], env: {}, stream: pipe }).reason, '--color');
});

test('colored styler wraps roles with ANSI codes and resets', () => {
  const style = createStyler({ argv: ['--color'], env: {}, stream: pipe });
  assert.equal(style.enabled, true);
  assert.equal(style.red('x'), `${ESC}[${CODES.red}mx${ESC}[0m`);
  assert.equal(style.green('ok'), `${ESC}[32mok${ESC}[0m`);
  assert.equal(style.yellow('warn'), `${ESC}[33mwarn${ESC}[0m`);
  assert.equal(style.bold('t'), `${ESC}[1mt${ESC}[0m`);
  assert.equal(style.paint(36, 'c'), `${ESC}[36mc${ESC}[0m`);
  assert.equal(style.verdict('DONE_PASS'), `${ESC}[32mDONE_PASS${ESC}[0m`);
  assert.equal(style.verdict('DONE_FAIL'), `${ESC}[31mDONE_FAIL${ESC}[0m`);
  assert.equal(style.verdict('DONE_UNVERIFIABLE'), `${ESC}[33mDONE_UNVERIFIABLE${ESC}[0m`);
  assert.equal(style.verdict('DONE_TAMPERED'), `${ESC}[31mDONE_TAMPERED${ESC}[0m`);
  assert.equal(style.verdict('OTHER', 'other'), 'other');
});

test('plain styler returns input unchanged with zero ANSI bytes', () => {
  const style = createStyler({ argv: ['--plain'], env: { FORCE_COLOR: '1' }, stream: tty });
  assert.equal(style.enabled, false);
  for (const [name, fn] of Object.entries({
    red: style.red, green: style.green, yellow: style.yellow, blue: style.blue,
    magenta: style.magenta, cyan: style.cyan, gray: style.gray, bold: style.bold, dim: style.dim,
  })) {
    const out = fn('hello');
    assert.equal(out, 'hello', name);
    assert.equal(out.includes(ESC), false, `${name} leaked ANSI`);
  }
  assert.equal(style.paint(31, 'x'), 'x');
  assert.equal(style.verdict('DONE_PASS'), 'DONE_PASS');
  assert.equal(style.strip(`${ESC}[31mred${ESC}[0m`), 'red');
});

test('NO_COLOR produces a plain styler even on a TTY', () => {
  const style = createStyler({ env: { NO_COLOR: '1' }, stream: tty });
  assert.equal(style.color, false);
  assert.equal(style.plain, true);
  assert.equal(style.reason, 'NO_COLOR');
  assert.equal(style.green('ok'), 'ok');
  assert.equal(style.green('ok').includes(ESC), false);
});

test('stylerFor reads --plain from CLI argv and forwards env/stream', () => {
  const plain = stylerFor(['--plain'], { env: { FORCE_COLOR: '1' }, stream: tty });
  assert.equal(plain.enabled, false);
  const colored = stylerFor([], { env: { FORCE_COLOR: '1' }, stream: pipe });
  assert.equal(colored.enabled, true);
});

test('stripAnsi removes SGR and cursor sequences', () => {
  const text = `${ESC}[1;31merror${ESC}[0m ${ESC}[2Knext`;
  assert.equal(stripAnsi(text), 'error next');
  assert.equal(stripAnsi('plain'), 'plain');
  assert.equal(stripAnsi(null), '');
});
