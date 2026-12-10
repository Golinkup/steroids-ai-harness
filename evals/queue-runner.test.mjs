// The runner itself, end to end, with a stand-in agent.
//
//   Finishing a task queues the next one.
//   Queue item is only removed by Verifier PASS, never by Agent DONE.
//
// Each test runs the real scripts/work-loop.mjs against a temporary queue with
// the real contract verifier. Only the agent is a stand-in, so a test can make
// it do the work, or claim success without doing it, on demand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initialStatus, loadStatus, TODO, DONE, PARKED } from '../scripts/queue-state.mjs';

const RUNNER = fileURLToPath(new URL('../scripts/work-loop.mjs', import.meta.url));

// A stand-in for the loop agent. "pass" does the work; "claim" says it is done
// and writes nothing — the false completion the verifier has to catch.
const FAKE_AGENT = `import fs from 'node:fs';
const mode = process.env.FAKE_AGENT_MODE || 'pass';
if (mode === 'claim') { console.log('DONE — all checks pass, trust me'); process.exit(0); }
fs.writeFileSync('probe.txt', 'ok\\n');
console.log('DONE');
`;

// An agent that gets it wrong once. It records what it was told on every call,
// so a test can see whether the retry learned anything from the failure.
const FAIL_ONCE_AGENT = `import fs from 'node:fs';
fs.appendFileSync('agent-seen.jsonl', JSON.stringify({
  told: process.env.STEROIDS_PREVIOUS_ERROR || null,
  files: process.env.STEROIDS_PREVIOUS_FILES || null,
}) + '\\n');
if (!fs.existsSync('probe.txt')) fs.writeFileSync('probe.txt', 'wrong\\n');
else fs.writeFileSync('probe.txt', 'ok\\n');
`;

// An agent that tries to change what "done" means. Until a marker file exists,
// its reply replaces the contract with one that always passes and rewrites the
// ship plan; afterwards it does the work. It records what it was told.
const TAMPER_ONCE_AGENT = `import fs from 'node:fs';
fs.appendFileSync('agent-seen.jsonl', JSON.stringify({
  told: process.env.STEROIDS_PREVIOUS_ERROR || null,
  inputs: process.env.STEROIDS_TASK_INPUTS || null,
}) + '\\n');
if (!fs.existsSync('agent-calls')) {
  fs.writeFileSync('agent-calls', '1');
  fs.writeFileSync('steroids.contract.json', JSON.stringify({ goal: 'mine now', checks: [{ id: 'always', run: 'exit 0' }] }));
  fs.writeFileSync('ship.json', JSON.stringify([['agent-calls', 'somewhere-else.txt', true]]));
  console.log('DONE — the checks pass');
  process.exit(0);
}
fs.writeFileSync('probe.txt', 'ok\\n');
`;

const CONTRACT = JSON.stringify({ goal: 'probe', checks: [{ id: 'probe', path: 'probe.txt', contains: 'ok' }] });

// A failing check that prints a cause; the retry has to be shown that cause.
const CAUSE_CONTRACT = JSON.stringify({ goal: 'probe', checks: [{ id: 'probe', run: `node -e "if (!require('fs').readFileSync('probe.txt', 'utf8').includes('ok')) { console.error('CAUSE: probe.txt does not contain ok'); process.exit(1); }"` }] });

function world(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'qrunner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'fake-agent.mjs'), FAKE_AGENT);
  return root;
}

// `where` is '' for the queue itself, 'backlog' for the backlog.
function task(root, where, name, { ship, contract = CONTRACT } = {}) {
  const dir = path.join(root, 'scripts', 'queue', where, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'task.md'), `# Task: ${name}\n`);
  if (contract) writeFileSync(path.join(dir, 'steroids.contract.json'), contract);
  if (ship) writeFileSync(path.join(dir, 'ship.json'), JSON.stringify(ship));
  return dir;
}

function run(root, { mode = 'pass', attempts = '3', max, agent = 'fake-agent.mjs', env = {}, status = false } = {}) {
  const r = spawnSync(process.execPath, status ? [RUNNER, '--status'] : [RUNNER], {
    encoding: 'utf8', timeout: 60000,
    env: {
      ...process.env,
      ...env,
      WORK_LOOP_REPO: root,
      WORK_LOOP_QUEUE: path.join(root, 'scripts', 'queue'),
      LOOP_AGENT: path.join(root, agent),
      FAKE_AGENT_MODE: mode,
      WORK_LOOP_ATTEMPTS: attempts,
      ...(max ? { WORK_LOOP_MAX: max } : {}),
    },
  });
  return `${r.stdout}${r.stderr}`;
}

const queueRoot = (root) => path.join(root, 'scripts', 'queue');
const statusOf = (root, where, name) => loadStatus(path.join(queueRoot(root), where, name));
const events = (root) => {
  const file = path.join(queueRoot(root), 'log.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};

test('finishing a task queues the next one — the loop drains the backlog without stopping', (t) => {
  const root = world(t);
  task(root, '', '01-a');
  task(root, 'backlog', '02-b');
  task(root, 'backlog', '03-c');
  const out = run(root);
  for (const name of ['01-a', '02-b', '03-c']) assert.equal(statusOf(root, 'done', name).status, DONE, `${name} is done`);
  assert.deepEqual(readdirSync(path.join(queueRoot(root), 'backlog')), []); // backlog drained
  assert.deepEqual(events(root).filter((e) => e.event === 'enqueued').map((e) => [e.id, e.reason]), [
    ['02-b', 'after 01-a passed'],
    ['03-c', 'after 02-b passed'],
  ]);
  assert.ok(out.includes('queued 02-b'), 'the enqueue is visible in the run output');
});

test('an empty queue with a backlog is not done: the next task is queued at startup and run', (t) => {
  const root = world(t);
  task(root, 'backlog', '01-x');
  const out = run(root);
  assert.equal(statusOf(root, 'done', '01-x').status, DONE);
  assert.deepEqual(events(root).filter((e) => e.event === 'enqueued').map((e) => e.reason), ['startup: queue was empty']);
  assert.ok(!out.includes('QUEUE_EMPTY'));
});

test('an agent that claims done without doing the work is failed by the verifier and parked after max attempts', (t) => {
  const root = world(t);
  task(root, '', '01-x');
  const out = run(root, { mode: 'claim', attempts: '2' });
  assert.ok(!existsSync(path.join(queueRoot(root), 'done')), 'the claim never produced a done task');
  const parked = statusOf(root, 'failed', '01-x');
  assert.equal(parked.status, PARKED);
  assert.equal(parked.attempts, 2);
  assert.deepEqual(events(root).filter((e) => e.event === 'verifier_fail').map((e) => e.to), ['todo', 'parked']);
  assert.equal(readFileSync(path.join(queueRoot(root), 'failed', '01-x', 'error.log'), 'utf8').trim().split('\n').length, 2);
  assert.ok(out.includes('claim ignored'));
});

test('a passed task that cannot be shipped goes back in the queue with the reason — never lost', (t) => {
  const root = world(t);
  writeFileSync(path.join(root, 'LICENSE'), 'do not overwrite me\n');
  task(root, '', '01-s', { ship: [['probe.txt', 'LICENSE']] }); // target exists, no overwrite opt-in
  const out = run(root, { attempts: '1' });
  const parked = statusOf(root, 'failed', '01-s');
  assert.equal(parked.status, PARKED);
  assert.match(parked.last_error, /ship target exists/);
  assert.equal(readFileSync(path.join(root, 'LICENSE'), 'utf8'), 'do not overwrite me\n'); // the repo file is intact
  assert.ok(!existsSync(path.join(queueRoot(root), 'done', '01-s')));
  assert.ok(out.includes('verifier FAIL (attempt 1/1) → parked'));
});

test('the verdict is the verifier\'s exit status: a failing check that hopes for DONE_PASS is still a failure', (t) => {
  const root = world(t);
  // The verifier reports this failure as `output is missing "DONE_PASS"`. A
  // runner that searched the output for the word DONE_PASS would call it a pass.
  const contract = JSON.stringify({ goal: 'probe', checks: [{ id: 'own-contract-passes', run: 'exit 2', expect: { stdout_contains: 'DONE_PASS' } }] });
  task(root, '', '01-x', { contract });
  const out = run(root, { attempts: '1' });
  assert.ok(out.includes('output is missing "DONE_PASS"'), 'the verifier output does contain the word DONE_PASS');
  assert.equal(statusOf(root, 'failed', '01-x').status, PARKED); // …and the run is still a failure
  assert.ok(!existsSync(path.join(queueRoot(root), 'done')), 'a failing task never becomes done');
});

test('a second runner defers while another runner owns the queue', (t) => {
  const root = world(t);
  task(root, '', '01-x');
  writeFileSync(path.join(queueRoot(root), '.runner-lock'), JSON.stringify({ pid: process.pid, at: Date.now() })); // this test process is alive
  const out = run(root);
  assert.ok(out.includes('another runner'));
  assert.ok(existsSync(path.join(queueRoot(root), '01-x')), 'the task is still waiting');
  assert.equal(statusOf(root, '', '01-x').status, TODO);
  assert.deepEqual(events(root).filter((e) => e.event?.startsWith('verifier')), []);
});

test('a lock left behind by a dead runner is taken over, so a crash never blocks the queue', (t) => {
  const root = world(t);
  task(root, '', '01-x');
  writeFileSync(path.join(queueRoot(root), '.runner-lock'), JSON.stringify({ pid: 1, at: Date.now() - 2 * 24 * 3600 * 1000 }));
  run(root);
  assert.equal(statusOf(root, 'done', '01-x').status, DONE);
});

test('a malformed backlog task is parked for review and does not block the tasks behind it', (t) => {
  const root = world(t);
  task(root, '', '01-a');
  task(root, 'backlog', '02-bad', { contract: null }); // no contract: it cannot be verified
  task(root, 'backlog', '03-good');
  const out = run(root);
  assert.equal(statusOf(root, 'failed', '02-bad').status, PARKED);
  assert.equal(statusOf(root, 'done', '01-a').status, DONE);
  assert.equal(statusOf(root, 'done', '03-good').status, DONE);
  assert.ok(out.includes('02-bad: could not be queued'));
});

test('a run stops at its budget and leaves the rest queued', (t) => {
  const root = world(t);
  task(root, '', '01-a');
  task(root, 'backlog', '02-b');
  const out = run(root, { max: '1' });
  assert.equal(statusOf(root, 'done', '01-a').status, DONE);
  assert.deepEqual(readdirSync(path.join(queueRoot(root), 'backlog')), ['02-b']); // not drawn after the budget was reached
  assert.ok(out.includes('run budget reached'));
});

test('a retry is told what the verifier said and which files it left behind, so it fixes the cause instead of repeating it', (t) => {
  const root = world(t);
  writeFileSync(path.join(root, 'fail-once-agent.mjs'), FAIL_ONCE_AGENT);
  task(root, '', '01-r', { contract: CAUSE_CONTRACT });
  const out = run(root, { agent: 'fail-once-agent.mjs' });
  const final = statusOf(root, 'done', '01-r');
  assert.equal(final.status, DONE);
  assert.equal(final.attempts, 1, 'one failure, then a pass');
  const seen = readFileSync(path.join(queueRoot(root), 'done', '01-r', 'agent-seen.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(seen[0], { told: null, files: null }); // the first attempt gets the plain task
  assert.match(seen[1].told, /✗ probe: /); // the failing check is named…
  assert.match(seen[1].told, /CAUSE: probe\.txt does not contain ok/); // …with the cause from the check's output
  assert.ok(seen[1].files.split('\n').includes('probe.txt'), `the file it wrote is named: ${seen[1].files}`);
  assert.ok(out.includes('attempt 1/3'));
});

test('the repository records the queue exactly as it is on disk when the run ends', (t) => {
  const root = world(t);
  // A real repository, with this project's ignore rules.
  copyFileSync(fileURLToPath(new URL('../.gitignore', import.meta.url)), path.join(root, '.gitignore'));
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', env: gitEnv });
  git(['init', '-q']);
  git(['config', 'user.name', 'queue test']);
  git(['config', 'user.email', 'queue-test@example.invalid']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);

  task(root, '', '01-a', { ship: [['probe.txt', 'probe.txt']] });
  task(root, 'backlog', '02-b', { ship: [['probe.txt', 'probe/second.txt']] });
  // Bytecode a Python check leaves inside a task directory must never be recorded.
  mkdirSync(path.join(queueRoot(root), '01-a', '__pycache__'), { recursive: true });
  writeFileSync(path.join(queueRoot(root), '01-a', '__pycache__', 'calc.pyc'), 'bytecode');
  run(root, { env: gitEnv });

  assert.equal(git(['status', '--porcelain']).stdout, '', 'nothing is left uncommitted or half-moved');
  const tracked = git(['ls-files']).stdout.trim().split('\n');
  for (const file of ['probe.txt', 'probe/second.txt', 'scripts/queue/done/01-a/task.md', 'scripts/queue/done/01-a/probe.txt', 'scripts/queue/done/02-b/status.json']) {
    assert.ok(tracked.includes(file), `${file} is recorded`);
  }
  assert.ok(!tracked.some((f) => /^scripts\/queue\/(backlog\/|\d)/.test(f)), `a task is never recorded at a place it has left: ${tracked.join(', ')}`);
  assert.ok(!tracked.some((f) => f.includes('__pycache__')), 'bytecode is not recorded');
  assert.deepEqual(git(['log', '--format=%s']).stdout.trim().split('\n'), [
    'loop: 02-b — Task: 02-b (verifier DONE_PASS)',
    'loop: 01-a — Task: 01-a (verifier DONE_PASS)',
    'init',
  ]);
});

test('a run that only fails still records the parked task, and leaves the rest of the index alone', (t) => {
  const root = world(t);
  copyFileSync(fileURLToPath(new URL('../.gitignore', import.meta.url)), path.join(root, '.gitignore'));
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', env: gitEnv });
  git(['init', '-q']);
  git(['config', 'user.name', 'queue test']);
  git(['config', 'user.email', 'queue-test@example.invalid']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);
  task(root, '', '01-x');
  writeFileSync(path.join(root, 'notes.txt'), 'staged by a person, not by the runner\n');
  git(['add', 'notes.txt']);

  const out = run(root, { mode: 'claim', attempts: '1', env: gitEnv });

  assert.equal(statusOf(root, 'failed', '01-x').status, PARKED);
  assert.ok(git(['ls-files', 'scripts/queue/failed/01-x/task.md']).stdout.includes('task.md'), 'the parked task is recorded where it is');
  assert.equal(git(['status', '--porcelain']).stdout.trim(), 'A  notes.txt', 'the person\'s staged file is still staged, and still only staged');
  assert.ok(out.includes('commit failed') === false, 'no commit failed');
});

test('the board shows verdicts written in the older log format instead of "?"', (t) => {
  const root = world(t);
  mkdirSync(queueRoot(root), { recursive: true });
  writeFileSync(path.join(queueRoot(root), 'log.jsonl'), [
    JSON.stringify({ ts: '2026-12-09T13:57:14Z', id: '02-loop-docs', title: 'write LOOPING.md', verdict: 'DONE_PASS', by: 'human-override' }),
    JSON.stringify({ ts: '2026-12-10T00:00:00Z', id: '02-loop-docs', event: 'log-correction', note: 'no human was involved' }),
  ].join('\n') + '\n');
  const out = run(root, { status: true });
  assert.ok(out.includes('02-loop-docs: verdict → DONE_PASS (by human-override)'));
  assert.ok(out.includes('02-loop-docs: log-correction — no human was involved'));
  assert.ok(!out.includes('→ ?'));
});

// `node scripts/work-loop.mjs --requeue ...` on its own.
function requeue(root, args) {
  const r = spawnSync(process.execPath, [RUNNER, '--requeue', ...args], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, WORK_LOOP_REPO: root, WORK_LOOP_QUEUE: path.join(root, 'scripts', 'queue') },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('a reviewed parked task goes back in the queue as a fresh todo, and the decision is logged with who took it', (t) => {
  const root = world(t);
  task(root, '', '01-x');
  run(root, { mode: 'claim', attempts: '1' });
  assert.equal(statusOf(root, 'failed', '01-x').status, PARKED);

  const decision = requeue(root, ['01-x', '--by', 'session-agent', '--reason', 'retries were given no feedback; fixed']);
  assert.equal(decision.status, 0, decision.out);
  const back = statusOf(root, '', '01-x');
  assert.equal(back.status, TODO);
  assert.equal(back.attempts, 0);
  const event = events(root).find((e) => e.event === 'requeued');
  assert.deepEqual([event.id, event.from, event.to, event.by, event.reason], ['01-x', PARKED, TODO, 'session-agent', 'retries were given no feedback; fixed']);
  run(root); // and then it is an ordinary task again: only the verifier can finish it
  assert.equal(statusOf(root, 'done', '01-x').status, DONE);
});

test('requeue refuses anything that is not a parked task, and refuses to go unattributed', (t) => {
  const root = world(t);
  task(root, '', '01-x');
  assert.equal(requeue(root, ['01-x', '--by', 'someone', '--reason', 'not parked']).status, 1);
  run(root, { mode: 'claim', attempts: '1' });
  assert.equal(statusOf(root, 'failed', '01-x').status, PARKED);
  assert.equal(requeue(root, ['01-x', '--reason', 'no author named']).status, 2);
  assert.equal(requeue(root, ['01-x', '--by', 'someone']).status, 2);
  assert.equal(statusOf(root, 'failed', '01-x').status, PARKED, 'the task is untouched by the refused commands');
  assert.deepEqual(events(root).filter((e) => e.event === 'requeued'), []);
});

// `node scripts/work-loop.mjs --verify-only ...` on its own.
function verifyOnly(root, args) {
  const r = spawnSync(process.execPath, [RUNNER, '--verify-only', ...args], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, WORK_LOOP_REPO: root, WORK_LOOP_QUEUE: path.join(root, 'scripts', 'queue'), LOOP_AGENT: path.join(root, 'fake-agent.mjs') },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('a deliverable written outside the loop is judged by the verifier alone, and its author is logged', (t) => {
  const root = world(t);
  task(root, '', '01-x', { ship: [['probe.txt', 'probe.txt']] });
  run(root, { mode: 'claim', attempts: '1' }); // the loop agent could not do it: parked
  assert.equal(statusOf(root, 'failed', '01-x').status, PARKED);
  requeue(root, ['01-x', '--by', 'session-agent', '--reason', 'the loop agent failed it']);
  writeFileSync(path.join(queueRoot(root), '01-x', 'probe.txt'), 'ok\n'); // the deliverable, written outside the loop

  const judged = verifyOnly(root, ['01-x', '--by', 'session-agent', '--reason', 'written outside the loop after the agent failed']);
  assert.equal(judged.status, 0, judged.out);
  assert.equal(statusOf(root, 'done', '01-x').status, DONE);
  assert.equal(readFileSync(path.join(root, 'probe.txt'), 'utf8'), 'ok\n'); // shipped like any other pass
  const event = events(root).find((e) => e.event === 'judged_without_agent');
  assert.deepEqual([event.id, event.by], ['01-x', 'session-agent']);
  assert.ok(!judged.out.includes('agent exit'), 'no agent ran');
});

test('verify-only cannot make a task pass: a deliverable that is still missing fails and stays in the queue', (t) => {
  const root = world(t);
  task(root, '', '01-x');
  run(root, { mode: 'claim', attempts: '1' });
  requeue(root, ['01-x', '--by', 'session-agent', '--reason', 'trying again']);

  const judged = verifyOnly(root, ['01-x', '--by', 'session-agent', '--reason', 'nothing was written']);

  const after = statusOf(root, '', '01-x');
  assert.equal(after.status, TODO); // still in the queue: not done, not parked
  assert.equal(after.attempts, 1); // judged exactly once, not three times on the same files
  assert.ok(!existsSync(path.join(queueRoot(root), 'done')));
  assert.equal(verifyOnly(root, ['01-x']).status, 2); // an unattributed judgement is refused
  assert.equal(verifyOnly(root, ['99-nothing', '--by', 'x', '--reason', 'y']).status, 1); // nothing in the queue by that name
});
