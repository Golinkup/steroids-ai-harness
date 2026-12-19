#!/usr/bin/env node
// work-loop.mjs — the chained queue runner, built on queue-state.mjs.
//
//   Queue item is only removed by Verifier PASS, never by Agent DONE.
//   Finishing a task queues the next one.
//
// Tasks live in scripts/queue/<NN-id>/ (task.md + steroids.contract.json +
// optional ship.json); upcoming tasks wait in scripts/queue/backlog/<NN-id>/.
// Each task dir carries status.json, so the state is visible on disk:
// todo → in_progress → done|parked. The runner consumes tasks back-to-back and,
// after every verifier PASS, queues the next backlog task — the loop continues
// instead of running dry. The agent's exit code and claims feed NOTHING into
// the state machine: even an agent crash still goes through the verifier (which
// fails on missing files), so every state change has executed evidence behind it.
//
// One runner owns the queue at a time (.runner-lock in the queue dir): this
// session and the scheduled continuation fleet drain the same queue, and a
// second runner defers instead of working the same task dir twice.
//
// The agent works in the task directory, where the contract lives. Before any
// agent runs on a task, its inputs are sealed (a copy in <queue>/sealed/<task>/,
// see queue-seal.mjs) and whatever the agent changes among them is put back
// before the verifier reads anything. status.json is in the same directory, so
// a status file that says done while the task is still in the queue is not
// believed: the files are verified again.
//
// Usage: node scripts/work-loop.mjs [--status]
//        --status prints the waiting board without running anything.
//        --requeue <task> --by <who> --reason "<why>" puts a parked task back
//        in the queue as a fresh todo (a review decision; it is logged).
//        --verify-only <task> --by <who> --reason "<why>" judges the files
//        already in the task directory without running the agent.
// Env:   LOOP_AGENT (default <repo>/scripts/loop-agent.mjs)
//        LOOP_AGENT_TIMEOUT_MS (wall around each agent run; default derived
//        from BRAIN_TIMEOUT_MS, floor 660000 — see scripts/loop-wall.mjs)
//        WORK_LOOP_MAX (max completed tasks per run, default 10)
//        WORK_LOOP_ATTEMPTS (max verifier attempts per task, default 3)
//        WORK_LOOP_REPO / WORK_LOOP_QUEUE (location overrides, used by the runner tests)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initialStatus, loadStatus, saveStatus, transition, TERMINAL, TODO, IN_PROGRESS, DONE, PARKED } from './queue-state.mjs';
import { enqueueNext, listBacklog } from './queue-backlog.mjs';
import { isSealed, sealTaskInputs, resealTaskInputs, sealedInputs, restoreSealedInputs, dropSeal, dropStaleSeals } from './queue-seal.mjs';
import { acquire, heartbeat, release } from './runner-lock.mjs';
import { wallMs } from './loop-wall.mjs';

const HARNESS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); // where the verifier lives
const REPO = process.env.WORK_LOOP_REPO ? path.resolve(process.env.WORK_LOOP_REPO) : HARNESS; // where shipped files go
const QUEUE = process.env.WORK_LOOP_QUEUE ? path.resolve(process.env.WORK_LOOP_QUEUE) : path.join(REPO, 'scripts', 'queue');
const BACKLOG = path.join(QUEUE, 'backlog');
const LOCK = path.join(QUEUE, '.runner-lock');
const MAX = Number(process.env.WORK_LOOP_MAX) || 10;
const ATTEMPTS = Number(process.env.WORK_LOOP_ATTEMPTS) || 3;
const LOOP_AGENT = process.env.LOOP_AGENT || path.join(HARNESS, 'scripts', 'loop-agent.mjs');

const log = (obj) => fs.appendFileSync(path.join(QUEUE, 'log.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...obj }) + '\n');

function title(taskdir) {
  try {
    const md = fs.readFileSync(path.join(taskdir, 'task.md'), 'utf8');
    const h = md.match(/^#\s+(.+)$/m);
    return h ? h[1].trim() : path.basename(taskdir);
  } catch { return path.basename(taskdir); }
}

// Copy a task's outputs into the repo. Every entry is validated before anything
// is copied, so a bad entry leaves no half-shipped files behind. An existing
// target is never overwritten unless the entry opts in: [src, dst, true].
function ship(taskdir) {
  const shipFile = path.join(taskdir, 'ship.json');
  if (!fs.existsSync(shipFile)) return [];
  const plan = [];
  for (const [src, dst, overwrite] of JSON.parse(fs.readFileSync(shipFile, 'utf8'))) {
    const from = path.join(taskdir, src);
    const to = path.resolve(REPO, dst);
    if (!fs.existsSync(from)) throw new Error(`ship source missing: ${src}`);
    if (!to.startsWith(REPO + path.sep)) throw new Error(`ship target escapes repo: ${dst}`);
    if (fs.existsSync(to) && !overwrite) {
      throw new Error(`ship target exists (use [src, dst, true] to allow overwrite): ${dst}`);
    }
    plan.push([from, to]);
  }
  const shipped = [];
  for (const [from, to] of plan) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    shipped.push(path.relative(REPO, to));
  }
  return shipped;
}

function commit(msg, paths) {
  const git = (args) => spawnSync('git', args, { encoding: 'utf8', cwd: REPO });
  if (git(['rev-parse', '--is-inside-work-tree']).status !== 0) return null; // not a git checkout — nothing to commit
  // Stage only what the run produced: the shipped files and the queue's own
  // state (when the queue lives inside the repo). The commit is limited to the
  // same paths, so anything else a person has staged is left alone.
  const staged = [...paths];
  const rel = path.relative(REPO, QUEUE);
  if (rel && !rel.startsWith('..')) staged.push(rel);
  if (!staged.length) return null;
  const add = git(['add', '-A', '--', ...staged]);
  if (add.status !== 0) throw new Error(`git add failed: ${add.stderr.slice(-200)}`);
  if (git(['diff', '--cached', '--quiet', '--', ...staged]).status === 0) return null; // nothing of ours changed
  const c = git(['commit', '-q', '-m', msg, '--', ...staged]);
  if (c.status !== 0) {
    git(['reset', '-q', '--', ...staged]); // unstage only our paths, never anyone else's work
    throw new Error(`git commit failed: ${(c.stderr || c.stdout).slice(-200)}`);
  }
  return git(['rev-parse', '--short', 'HEAD']).stdout.trim();
}

// A commit is the record of the work, not the work: when it fails the files
// are still in place, so the failure is said out loud and the run goes on.
function record(msg, paths) {
  try { return commit(msg, paths); } catch (e) {
    console.error(`[work-loop] commit failed: ${e.message} — the files are in place; commit them by hand`);
    return null;
  }
}

function verifyTask(taskdir) {
  const v = spawnSync(process.execPath, [path.join(HARNESS, 'harness', 'run.mjs'), 'done', 'verify'], {
    cwd: taskdir,
    env: { ...process.env, CLAUDE_PROJECT_DIR: taskdir },
    encoding: 'utf8', timeout: 180000,
  });
  // The verdict is the verifier's exit status: 0 is the only passing code.
  // It is NOT a search for "DONE_PASS" in the text. When a check that hopes
  // for "DONE_PASS" fails, the verifier prints `output is missing "DONE_PASS"`,
  // and a text search would turn that failure into a pass.
  const stdout = String(v.stdout || '');
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const verdict = v.status === null ? `verifier killed (${v.signal ?? 'no exit code'})` : lines[lines.length - 1] ?? `verifier exited ${v.status}`;
  const detail = [...lines.filter((l) => l.startsWith('✗')), verdict].join(' | ').slice(-500);
  return { passed: v.status === 0, detail };
}

// What the verifier said about a failed attempt, in a form the next attempt can
// act on. The summary only says "exited 1"; the cause is in the evidence the
// verifier keeps for each check (the end of that check's output).
function failureReport(taskdir, limit = 3000) {
  let evidence;
  try { evidence = JSON.parse(fs.readFileSync(path.join(taskdir, '.steroids', 'evidence', 'latest.json'), 'utf8')); } catch { return null; }
  const blocks = [];
  for (const check of evidence.results ?? []) {
    if (check.status === 'pass') continue;
    const tail = String(check.tail ?? '').replaceAll('\u0000', '').trim().split('\n').slice(-12).join('\n').slice(-700);
    blocks.push(`✗ ${check.id}: ${check.detail ?? 'failed'}${tail ? `\n${tail}` : ''}`);
  }
  return blocks.join('\n\n').slice(-limit) || null;
}

// The files an attempt left in the task directory: everything that is not one
// of the task's own inputs.
const TASK_INPUTS = new Set(['task.md', 'steroids.contract.json', 'ship.json', 'status.json', 'error.log']);
const SKIP_DIRS = new Set(['.steroids', '__pycache__', 'node_modules']);
function producedFiles(taskdir) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(full); }
      else if (!(dir === taskdir && TASK_INPUTS.has(entry.name))) found.push(path.relative(taskdir, full));
    }
  };
  walk(taskdir);
  return found;
}

function archive(taskdir, subdir) {
  fs.mkdirSync(path.join(QUEUE, subdir), { recursive: true });
  fs.renameSync(taskdir, path.join(QUEUE, subdir, path.basename(taskdir)));
}

function listAll() {
  return fs.readdirSync(QUEUE, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d+-/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]));
}

function pickTasks() { return listAll().slice(0, MAX); }

// A backlog task that cannot enter the queue (missing inputs, name clash) goes
// to failed/ for human review — it must not block the tasks queued behind it.
function parkBacklogHead(message) {
  const head = listBacklog(QUEUE)[0];
  if (!head || !fs.existsSync(path.join(BACKLOG, head))) return;
  const parked = transition(initialStatus(), { type: 'verifier_park', error: message });
  fs.mkdirSync(path.join(QUEUE, 'failed'), { recursive: true });
  const target = path.join(QUEUE, 'failed', head);
  if (fs.existsSync(target)) return; // already parked once; leave it for review
  fs.renameSync(path.join(BACKLOG, head), target);
  saveStatus(target, parked);
  log({ id: head, event: 'verifier_park', from: 'backlog', to: PARKED, reason: `could not be queued: ${message}` });
  console.error(`[work-loop] ${head}: could not be queued (${message}) — parked for review`);
}

// Finishing a task queues the next one. Returns the id that was queued, or null
// when the backlog is empty. A malformed backlog task is parked, not skipped.
function queueNext(reason) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const next = enqueueNext(QUEUE, reason);
      if (next) console.error(`[work-loop] queued ${next.id} from the backlog (${reason}) — continuing`);
      return next ? next.id : null;
    } catch (e) {
      parkBacklogHead(String(e.message).slice(0, 200));
    }
  }
  return null;
}

function recordFailure(name, taskdir, what, back, detail, agent = {}) {
  saveStatus(taskdir, back);
  fs.appendFileSync(path.join(taskdir, 'error.log'), `[${new Date().toISOString()}] attempt ${back.attempts}: ${detail}\n`);
  log({ id: name, title: what, event: 'verifier_fail', from: IN_PROGRESS, to: back.status, attempts: back.attempts, error: String(detail).slice(0, 200), agent_exit: agent.status, agent_error: agent.error });
  console.error(`[work-loop] ${name}: verifier FAIL (attempt ${back.attempts}/${ATTEMPTS}) → ${back.status}`);
}

// The waiting board — the message that stays behind when this process stops.
// Written to STATUS.md in the queue dir AND printed to stderr on every entry
// and exit, so anything that finds the queue later (human or scheduled agent)
// sees exactly what is waiting and the one command that resumes it.
const STATUS_BOARD = path.join(QUEUE, 'STATUS.md');

function writeBoard() {
  const waiting = [], working = [], parked = [];
  for (const name of listAll()) {
    const dir = path.join(QUEUE, name);
    const st = loadStatus(dir);
    const line = `- ${name} — ${title(dir)} (attempts ${st.attempts}/${ATTEMPTS}${st.last_error ? `, last error: ${st.last_error}` : ''})`;
    if (st.status === TODO) waiting.push(line);
    // Anything else in the queue is work in progress: a task the runner has
    // finished with is never left here, whatever its status file says.
    else working.push(line);
  }
  const failedDir = path.join(QUEUE, 'failed');
  if (fs.existsSync(failedDir)) {
    for (const name of fs.readdirSync(failedDir).filter((n) => /^\d+-/.test(n)).sort()) {
      const st = loadStatus(path.join(failedDir, name));
      parked.push(`- ${name} — ${st.last_error ?? 'parked'}`);
    }
  }
  const upcoming = listBacklog(QUEUE).map((name) => `- ${name} — ${title(path.join(BACKLOG, name))}`);
  const lines = ['# QUEUE — WORK IS WAITING HERE', '', `Updated: ${new Date().toISOString()}`, ''];
  if (!waiting.length && !working.length && !parked.length && !upcoming.length) {
    lines.push('**QUEUE EMPTY — nothing waiting.**', '',
      'Add a task: scripts/queue/<NN-id>/ with task.md + steroids.contract.json (+ optional ship.json), then run the resume command.', '');
  } else {
    lines.push(`**Waiting (todo): ${waiting.length}**`, ...(waiting.length ? waiting : ['- none']), '');
    lines.push(`**In progress (resumable): ${working.length}**`, ...(working.length ? working : ['- none']), '');
    lines.push(`**Parked (needs human review): ${parked.length}**`, ...(parked.length ? parked : ['- none']), '');
    lines.push(`**Up next (backlog): ${upcoming.length}** — each is queued automatically when the task before it passes`,
      ...(upcoming.length ? upcoming : ['- none']), '');
    if (!waiting.length && !working.length && upcoming.length) {
      lines.push('Nothing is in the queue this second — the next backlog task is queued the moment the loop runs.', '');
    }
  }
  const logFile = path.join(QUEUE, 'log.jsonl');
  if (fs.existsSync(logFile)) {
    const tail = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-8);
    lines.push('**Last verdicts:**', ...tail.map((l) => {
      try {
        const j = JSON.parse(l);
        const state = j.to ?? j.status ?? j.verdict;
        return `- ${j.ts} ${j.id}: ${j.event ?? 'verdict'}${state ? ` → ${state}` : ''}${j.by ? ` (by ${j.by})` : ''}${j.note ? ` — ${String(j.note).slice(0, 160)}` : ''}`;
      } catch { return `- ${l.slice(0, 80)}`; }
    }), '');
  }
  lines.push(`**Resume:** \`cd ${REPO} && node scripts/work-loop.mjs\``, '',
    '**Check only:** `node scripts/work-loop.mjs --status`', '',
    'Law: queue item is only removed by Verifier PASS, never by Agent DONE.', '');
  fs.writeFileSync(STATUS_BOARD, lines.join('\n'));
  console.error(lines.join('\n'));
}

if (process.argv.includes('--status')) { writeBoard(); process.exit(0); }

// --requeue <task> --by <who> --reason "<why>": a parked task goes back in the
// queue as a fresh todo. Parking is terminal in the state machine, so this is
// a review decision taken outside the machine, and it is logged with who took
// it and why. It can only ADD work: it never removes a task and never completes one.
const requeueAt = process.argv.indexOf('--requeue');
const flag = (name) => { const at = process.argv.indexOf(name); return at === -1 ? null : process.argv[at + 1] ?? null; };
if (requeueAt !== -1) {
  const name = process.argv[requeueAt + 1];
  const by = flag('--by');
  const reason = flag('--reason');
  if (!name || !by || !reason) {
    console.error('usage: node scripts/work-loop.mjs --requeue <task> --by <who> --reason "<why>"');
    process.exit(2);
  }
  const from = path.join(QUEUE, 'failed', name);
  const to = path.join(QUEUE, name);
  if (!fs.existsSync(from)) { console.error(`[work-loop] ${name} is not parked: nothing named that in failed/`); process.exit(1); }
  if (fs.existsSync(to)) { console.error(`[work-loop] a task named ${name} is already in the queue`); process.exit(1); }
  fs.renameSync(from, to);
  saveStatus(to, initialStatus());
  // The task goes back as it was reviewed: the sealed inputs take the reviewed
  // contents, so a sharpened prompt or contract is not undone by the seal.
  resealTaskInputs(QUEUE, to);
  log({ id: name, event: 'requeued', from: PARKED, to: TODO, by, reason });
  console.error(`[work-loop] ${name}: parked task put back in the queue as todo (by ${by}: ${reason})`);
  writeBoard();
  process.exit(0);
}

// --verify-only <task> --by <who> --reason "<why>": judge the files already in
// the task directory WITHOUT running the agent. This is the review path for a
// task the loop agent could not finish: the deliverable is written outside the
// loop, and the verifier alone decides whether it passes. Nothing here can make
// the task pass: a missing or wrong deliverable still fails and goes back.
const verifyOnly = process.argv.includes('--verify-only') ? { task: flag('--verify-only'), by: flag('--by'), reason: flag('--reason') } : null;
if (verifyOnly && (!verifyOnly.task || !verifyOnly.by || !verifyOnly.reason)) {
  console.error('usage: node scripts/work-loop.mjs --verify-only <task> --by <who> --reason "<why>"');
  process.exit(2);
}

const lock = acquire(LOCK);
writeBoard(); // the waiting message goes up BEFORE any work starts
if (!lock.held) {
  console.error(`[work-loop] another runner (pid ${lock.holder?.pid ?? '?'}) owns the queue right now — it continues the work; nothing was started here`);
  process.exit(0);
}
process.on('exit', () => release(LOCK));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
for (const name of dropStaleSeals(QUEUE)) console.error(`[work-loop] dropped the seal of ${name}: that task is no longer in the queue`);

// An empty queue with a backlog is not "done": queue the next task and go.
let worklist = pickTasks();
if (verifyOnly) {
  // Only the named task, and no agent for it. A task that is not waiting
  // cannot be judged: there is nothing in the queue to verify.
  worklist = listAll().filter((name) => name === verifyOnly.task);
  if (!worklist.length) { console.error(`[work-loop] ${verifyOnly.task} is not waiting in the queue — nothing to verify`); process.exit(1); }
} else if (!worklist.length) {
  const first = queueNext('startup: queue was empty');
  if (first) {
    log({ id: first, event: 'enqueued', from: 'backlog', to: TODO, reason: 'startup: queue was empty' });
    worklist.push(first);
  }
}
if (!worklist.length) { console.error('[work-loop] QUEUE_EMPTY — queue and backlog are drained'); process.exit(0); }
console.error(`[work-loop] ${worklist.length} task(s) queued; agent does not touch the state machine — only the verifier does`);

// The worklist: a verifier_fail puts the task back (todo), so it re-enters the
// worklist and gets another real attempt — until the verifier has failed it
// maxAttempts times, at which point the machine parks it for human review.
let passed = 0, parkedNow = 0;
// What an attempt did that the next one has to know (kept for one attempt).
const restoredInputs = new Map(); // task → the inputs that were put back
const unusedReply = new Map(); // task → why the agent's reply was not written
while (worklist.length) {
  const name = worklist.shift();
  const taskdir = path.join(QUEUE, name);
  const what = title(taskdir);
  // A task judged without the agent is judged once per command: the same files
  // verified again would fail again. It stays in the queue with the error.
  const judgeOnce = Boolean(verifyOnly && name === verifyOnly.task);
  let pre = loadStatus(taskdir);
  heartbeat(LOCK); // this run is alive; the lock stays ours
  // done and parked end a task's time in the queue: the runner moves its
  // directory the moment either is reached. A terminal status inside a
  // directory that is still in the queue was not left there by the runner —
  // status.json lives where the agent writes. It is not believed. The files
  // are judged as they are, without an agent run; only the verifier can then
  // finish the task, and a failure sends it back for a real attempt.
  let judgeFirst = false;
  if (TERMINAL.has(pre.status)) {
    judgeFirst = true;
    log({ id: name, title: what, event: 'status_not_believed', found: pre.status, to: IN_PROGRESS });
    console.error(`[work-loop] ${name}: its status file says ${pre.status}, but the task is still in the queue — not believed; verifying the files`);
    pre = { ...pre, status: IN_PROGRESS };
  }

  if (!fs.existsSync(path.join(taskdir, 'task.md')) || !fs.existsSync(path.join(taskdir, 'steroids.contract.json'))) {
    // Missing inputs is a verifier finding, not an agent claim: park it.
    const next = transition(pre, { type: 'verifier_park', error: 'missing task.md or steroids.contract.json' });
    saveStatus(taskdir, next);
    archive(taskdir, 'failed');
    parkedNow++;
    log({ id: name, title: what, event: 'verifier_park', from: pre.status, to: next.status, reason: 'missing inputs' });
    console.error(`[work-loop] ${name}: parked (missing inputs)`);
    continue;
  }

  // pickup → in_progress, visible on disk before the agent even starts.
  const working = transition(pre, { type: 'pickup' });
  saveStatus(taskdir, working);

  // The inputs are sealed before the agent's first run on the task. A task
  // judged without the agent that was never picked up is left unsealed here:
  // what is in it may be the deliverable itself, not an input.
  if (!judgeOnce && !isSealed(QUEUE, name)) sealTaskInputs(QUEUE, taskdir);

  // The agent's word is deliberately discarded: its exit code is logged, and
  // its work is judged ONLY by the contract. Even a crash still gets verified.
  // A retry is not the same prompt again: the agent is told what the verifier
  // said about the previous attempt and which files it left behind, so it can
  // fix the cause instead of repeating it.
  let agent = { status: null };
  let agentError;
  if (judgeOnce || judgeFirst) {
    if (judgeOnce) {
      // No agent runs: the deliverable was written outside the loop, so only
      // the verifier decides whether the work is really there.
      log({ id: name, event: 'judged_without_agent', by: verifyOnly.by, reason: verifyOnly.reason });
      console.error(`[work-loop] ${name}: no agent run — verifying the files already in the task directory (by ${verifyOnly.by}: ${verifyOnly.reason})`);
    } else {
      console.error(`[work-loop] ${name}: judging the files as they are, without an agent run`);
    }
  } else {
    const agentEnv = { ...process.env, STEROIDS_PROMPT_FILE: path.join(taskdir, 'task.md') };
    if (working.attempts > 0) {
      const notes = [failureReport(taskdir) ?? working.last_error ?? ''];
      const changed = restoredInputs.get(name);
      if (changed) notes.push(`You also wrote ${changed.join(', ')}. Those are the task's own inputs, not yours to change, and they were put back. Write only the files the task asks for.`);
      const unused = unusedReply.get(name);
      if (unused) notes.push(`Your previous reply was not used: ${unused}`);
      agentEnv.STEROIDS_PREVIOUS_ERROR = notes.filter(Boolean).join('\n\n');
      agentEnv.STEROIDS_PREVIOUS_FILES = producedFiles(taskdir).join('\n');
    }
    restoredInputs.delete(name);
    unusedReply.delete(name);
    // The inputs the runner sealed are named, so the agent can refuse to write them.
    agentEnv.STEROIDS_TASK_INPUTS = sealedInputs(QUEUE, name).join('\n');
    // Same derived wall loop-agent gives its brain (scripts/loop-wall.mjs):
    // the old hardcoded 240000 truncated brain runs the agent's wall allows.
    agent = spawnSync(process.execPath, [LOOP_AGENT], { cwd: taskdir, env: agentEnv, encoding: 'utf8', timeout: wallMs() });
    const lastLine = (text) => String(text || '').trim().split('\n').filter(Boolean).pop() ?? '';
    agentError = agent.status === 0 ? undefined : (lastLine(agent.stderr) || lastLine(agent.stdout)).slice(-200);
    if (agent.status !== 0 && agentError) unusedReply.set(name, agentError);
    console.error(`[work-loop] ${name}: agent exit ${agent.status}${agentError ? ` — ${agentError}` : ''}; claim ignored, verifying`);
  }

  // Whatever the agent wrote over the task's own inputs is put back before the
  // verifier reads anything — the contract that runs is the one the task was
  // queued with — and the change is on record.
  let changed;
  try { changed = restoreSealedInputs(QUEUE, taskdir); }
  catch (e) {
    // An input that cannot be put back cannot be verified against. The task is
    // parked for review instead of blocking the queue or of being judged by
    // files the agent chose.
    const parked = transition(working, { type: 'verifier_park', error: `task inputs could not be put back: ${e.message}` });
    saveStatus(taskdir, parked);
    archive(taskdir, 'failed');
    parkedNow++;
    log({ id: name, title: what, event: 'verifier_park', from: IN_PROGRESS, to: PARKED, reason: `inputs could not be put back: ${e.message}` });
    console.error(`[work-loop] ${name}: parked — its inputs could not be put back (${e.message})`);
    continue;
  }
  if (changed.length) {
    restoredInputs.set(name, changed);
    log({ id: name, title: what, event: 'inputs_restored', files: changed, note: `put back from the seal: ${changed.join(', ')}` });
    console.error(`[work-loop] ${name}: the agent changed ${changed.join(', ')} — put back from the seal before verifying`);
  }

  const v = verifyTask(taskdir);
  if (v.passed) {
    let shipped = [];
    try {
      shipped = ship(taskdir); // shipping is part of passing: the files must land
    } catch (e) {
      // Not shipped means not passed. The task goes back in the queue with the
      // reason — never left half-done, never lost.
      const back = transition(working, { type: 'verifier_fail', error: `ship: ${e.message}` }, { maxAttempts: ATTEMPTS });
      recordFailure(name, taskdir, what, back, `ship: ${e.message}`);
      if (back.status === PARKED) { archive(taskdir, 'failed'); parkedNow++; } else if (!judgeOnce) worklist.push(name);
      continue;
    }
    const done = transition(working, { type: 'verifier_pass' }); // the only way out of the queue
    saveStatus(taskdir, done);
    archive(taskdir, 'done');
    dropSeal(QUEUE, name); // the task has left the queue; its seal goes with it
    passed++;
    log({ id: name, title: what, event: 'verifier_pass', from: IN_PROGRESS, to: DONE, attempts: done.attempts, shipped });
    console.error(`[work-loop] ${name}: verifier PASS → done; shipped ${shipped.length} file(s)`);

    // Finishing a task queues the next one (within this run's budget).
    let nextId = null;
    if (passed < MAX) nextId = queueNext(`after ${name} passed`);
    if (nextId) {
      log({ id: nextId, event: 'enqueued', from: 'backlog', to: TODO, reason: `after ${name} passed` });
      worklist.push(nextId);
    }

    // The commit comes last, when the task is archived and the next one is
    // queued: what gets recorded is then exactly what is on disk. Nothing is
    // written to the log after it, so a run that ends here leaves a clean tree.
    const id = record(`loop: ${name} — ${what} (verifier DONE_PASS)`, shipped);
    if (id) console.error(`[work-loop] ${name}: recorded in commit ${id}`);
  } else {
    const back = transition(working, { type: 'verifier_fail', error: v.detail }, { maxAttempts: ATTEMPTS });
    recordFailure(name, taskdir, what, back, v.detail, { status: agent.status, error: agentError });
    if (back.status === PARKED) { archive(taskdir, 'failed'); parkedNow++; } else if (!judgeOnce) worklist.push(name); // TODO again — the queue did NOT lose the task
  }
}
// Whatever the run changed without a pass of its own — a task put back or
// parked, the last log lines — is recorded too, so the repository never ends a
// run describing a state that no longer exists on disk.
record(`loop: queue state after the run — ${passed} passed, ${parkedNow} parked`, []);
writeBoard(); // refresh the waiting board on every exit — never stop silently
console.error(`[work-loop] run complete: ${passed} passed, ${parkedNow} parked this run; audit trail: log.jsonl + per-task status.json`);
if (passed >= MAX && (listAll().length || listBacklog(QUEUE).length)) {
  console.error(`[work-loop] run budget reached (${MAX} tasks) — the rest stays queued; run again to continue`);
}
