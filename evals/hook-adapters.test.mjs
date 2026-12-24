// evals/hook-adapters.test.mjs — ROADMAP D10 (finish-event payload adapters) + D9
// (Windows-safe hook command quoting). REAL PIN (was WAVE-8 PINS-PLANNED inline
// copy): every assertion imports the real harness/done/hook.mjs — detectCli,
// normalizeHookPayload, decideStop, toHookOutput, shellQuote, hookCommand — and
// drives decideStop against real temp projects. The decision stays CLI-agnostic:
// adapters only map native payloads (OpenCode session.idle, Gemini CLI
// AfterAgent, Aider done, Codex agent-turn-complete, Claude Code Stop) onto the
// canonical fields; decideStop never branches on which CLI sent them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const { decideStop, toHookOutput, detectCli, normalizeHookPayload, shellQuote, hookCommand } =
  await import('../harness/done/hook.mjs');

process.env.STEROIDS_DISABLE_BROWSER = '1'; // hook decisions here use file checks only

const project = (files = {}, contract = null) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-hookad-'));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  if (contract) fs.writeFileSync(path.join(dir, 'steroids.contract.json'), JSON.stringify(contract, null, 2));
  return dir;
};
const FAIL = { goal: 'g', checks: [{ id: 't', type: 'file', path: 'ok.txt' }], limits: { max_blocks: 3 } };

// ─── detectCli: which CLI produced this finish event ───

test('detectCli: Claude Code Stop payload', () => {
  assert.equal(detectCli({ session_id: 's', transcript_path: '/t.jsonl', cwd: '/p', hook_event_name: 'Stop', stop_hook_active: false }), 'claude');
});

test('detectCli: OpenCode session.idle finish event (event-bus shape)', () => {
  assert.equal(detectCli({ event: { type: 'session.idle', properties: { sessionID: 'ses_1' } } }), 'opencode');
  assert.equal(detectCli({ event: 'session.idle', sessionID: 'ses_2' }), 'opencode');
  assert.equal(detectCli({ cli: 'opencode', event: { type: 'session.idle', properties: {} } }), 'opencode');
});

test('detectCli: Gemini CLI lifecycle events', () => {
  assert.equal(detectCli({ hookEventName: 'AfterAgent', sessionId: 'g1', directory: '/p' }), 'gemini');
  assert.equal(detectCli({ event_name: 'BeforeTool', cli: 'gemini-cli' }), 'gemini');
});

test('detectCli: Aider completion events', () => {
  assert.equal(detectCli({ event: 'done', cwd: '/p' }), 'aider');
  assert.equal(detectCli({ hook_event_name: 'aider.done' }), 'aider');
});

test('detectCli: Codex CLI notify payload (agent-turn-complete)', () => {
  const codex = { type: 'agent-turn-complete', 'turn-id': 'turn-9', 'last-assistant-message': 'done', 'input-messages': [] };
  assert.equal(detectCli(codex), 'codex');
  assert.equal(detectCli({ payload: codex }), 'codex', 'wrapper keys unwrap');
});

test('detectCli: unknown / empty payloads are generic, never crash', () => {
  assert.equal(detectCli({}), 'generic');
  assert.equal(detectCli({ hello: 'world' }), 'generic');
  assert.equal(detectCli(null), 'generic');
  assert.equal(detectCli('a string'), 'generic');
});

// ─── normalizeHookPayload: native shape → canonical fields ───

test('normalizeHookPayload: Claude payload keeps session_id/cwd, names the event', () => {
  const n = normalizeHookPayload({ session_id: 'claude-1', cwd: '/repo', hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(n.cli, 'claude');
  assert.equal(n.session_id, 'claude-1');
  assert.equal(n.cwd, '/repo');
  assert.equal(n.event, 'Stop');
});

test('normalizeHookPayload: OpenCode nested sessionID + cwd reach canonical fields', () => {
  const n = normalizeHookPayload({ event: { type: 'session.idle', properties: { sessionID: 'ses_abc', cwd: '/work' } } });
  assert.equal(n.cli, 'opencode');
  assert.equal(n.session_id, 'ses_abc');
  assert.equal(n.cwd, '/work');
  assert.equal(n.event, 'session.idle');
});

test('normalizeHookPayload: Codex turn-id becomes the session id', () => {
  const n = normalizeHookPayload({ type: 'agent-turn-complete', 'turn-id': 'turn-42', 'last-assistant-message': 'ok', 'input-messages': [] });
  assert.equal(n.cli, 'codex');
  assert.equal(n.session_id, 'turn-42');
});

test('normalizeHookPayload: Gemini sessionId/directory map to session_id/cwd', () => {
  const n = normalizeHookPayload({ hookEventName: 'AfterAgent', sessionId: 'gem-7', directory: '/proj' });
  assert.equal(n.cli, 'gemini');
  assert.equal(n.session_id, 'gem-7');
  assert.equal(n.cwd, '/proj');
});

test('normalizeHookPayload: garbage in, canonical-empty out (never throws)', () => {
  for (const bad of [null, undefined, 'x', 42, [], { payload: 'not-an-object' }]) {
    const n = normalizeHookPayload(bad);
    assert.equal(typeof n, 'object');
    assert.equal(n.session_id, undefined);
  }
});

// ─── decideStop stays CLI-agnostic: same canonical state, same decision ───

test('decideStop: OpenCode finish event blocks on a failing contract, passes once fixed', async () => {
  const dir = project({}, FAIL);
  const opencodeInput = { event: { type: 'session.idle', properties: { sessionID: 'oc-session', cwd: dir } } };
  const d1 = await decideStop({ root: dir, input: opencodeInput });
  assert.equal(d1.action, 'block');
  assert.equal(d1.verdict, 'DONE_FAIL');
  assert.match(d1.reason, /ok\.txt does not exist/);
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'x');
  const d2 = await decideStop({ root: dir, input: opencodeInput });
  assert.equal(d2.action, 'allow');
  assert.equal(d2.verdict, 'DONE_PASS');
});

test('decideStop: Codex, Gemini, Aider and Claude payloads decide identically on identical state', async () => {
  const payloads = {
    claude: { session_id: 'p-claude', hook_event_name: 'Stop', stop_hook_active: false },
    codex: { session_id: 'p-codex', type: 'agent-turn-complete', 'turn-id': 'p-codex', 'input-messages': [] },
    gemini: { session_id: 'p-gemini', hookEventName: 'AfterAgent' },
    aider: { session_id: 'p-aider', event: 'done' },
  };
  const outputs = [];
  for (const [name, input] of Object.entries(payloads)) {
    // a fresh project per CLI: identical state, no accumulated attempt history
    const dir = project({}, FAIL);
    const d = await decideStop({ root: dir, input: { ...input, cwd: dir } });
    outputs.push([name, toHookOutput(d)]);
  }
  const first = JSON.stringify(outputs[0][1]);
  for (const [name, out] of outputs.slice(1)) {
    assert.equal(JSON.stringify(out), first, `${name} payload must produce the same Stop-hook decision as Claude's`);
  }
  assert.equal(outputs[0][1].decision, 'block');
});

test('toHookOutput: block carries decision+reason, allow-with-message carries systemMessage, bare allow is {}', () => {
  assert.deepEqual(toHookOutput({ action: 'block', reason: 'why' }), { decision: 'block', reason: 'why' });
  assert.deepEqual(toHookOutput({ action: 'allow', message: 'm' }), { systemMessage: 'm' });
  assert.deepEqual(toHookOutput({ action: 'allow' }), {});
});

test('hook: a tampered contract blocks every CLI payload the same way', async () => {
  const dir = project({}, FAIL);
  const { loadContract, lock } = await import('../harness/done/contract.mjs');
  lock(dir, loadContract(dir).fingerprint, 3);
  fs.writeFileSync(path.join(dir, 'steroids.contract.json'), JSON.stringify({ checks: [{ id: 'easy', type: 'file', path: 'ok.txt' }] }));
  for (const input of [
    { session_id: 't-claude', hook_event_name: 'Stop' },
    { event: { type: 'session.idle', properties: { sessionID: 't-opencode' } } },
  ]) {
    const d = await decideStop({ root: dir, input });
    assert.equal(d.action, 'block');
    assert.equal(d.verdict, 'DONE_TAMPERED');
  }
});

// ─── D9: Windows-safe hook command quoting ───

test('shellQuote: POSIX single-quote escaping (real hook.mjs)', () => {
  assert.equal(shellQuote("plain", 'linux'), "'plain'");
  assert.equal(shellQuote("with space", 'linux'), "'with space'");
  assert.equal(shellQuote("it's", 'linux'), "'it'\\''s'");
  assert.equal(shellQuote('', 'linux'), '""');
});

test('shellQuote: win32 double quotes, % doubled (cmd.exe expands %VAR% inside quotes), embedded quotes escaped', () => {
  assert.equal(shellQuote('C:\\Users\\me\\run.mjs', 'win32'), '"C:\\Users\\me\\run.mjs"');
  assert.equal(shellQuote('C:\\100%\\run.mjs', 'win32'), '"C:\\100%%\\run.mjs"');
  assert.equal(shellQuote('say "hi"', 'win32'), '"say \\"hi\\""');
  assert.equal(shellQuote('', 'win32'), '""');
});

test('hookCommand: resolves the run.mjs path on the native platform, leaves foreign paths as given', () => {
  const here = path.resolve('harness', 'run.mjs');
  assert.equal(hookCommand(here), `node ${shellQuote(here)} done hook`, 'native platform: absolute, quoted for this shell');
  const win = hookCommand('C:\\steroids\\run.mjs', 'win32');
  assert.equal(win, 'node "C:\\steroids\\run.mjs" done hook', 'win32: quoted, never resolved against a POSIX path');
  const posix = hookCommand('/opt/steroids/run.mjs', 'linux');
  assert.equal(posix, "node '/opt/steroids/run.mjs' done hook");
});

test('hookCommand quoting survives a real POSIX shell: the quoted path arrives as ONE argument', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-quote-'));
  try {
    const weird = path.join(root, "dir with 'quote' and space");
    fs.mkdirSync(weird, { recursive: true });
    const file = path.join(weird, 'run.mjs');
    fs.writeFileSync(file, '');
    // This is how a hook command is consumed: the quoted string is part of the
    // command line a shell parses. `sh -c "printf %s <quoted>"` must print the
    // original path verbatim — one argument, quotes stripped by the shell.
    const r = spawnSync('/bin/sh', ['-c', `printf %s ${shellQuote(file, 'linux')}`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, file);
    assert.match(hookCommand(file), /done hook$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});