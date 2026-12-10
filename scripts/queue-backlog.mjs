// queue-backlog.mjs — where the next task comes from.
//
//   Finishing a task queues the next one.
//
// Upcoming tasks wait in <queue>/backlog/<NN-id>/ — fully specified (task.md +
// steroids.contract.json + optional ship.json), with the contract written by
// whoever feeds the queue, NOT by the agent that will do the work. enqueueNext()
// moves the oldest one into the queue as a fresh todo. The runner calls it after
// every verifier PASS and at startup when the queue is empty, so the loop
// continues instead of running dry.
import fs from 'node:fs';
import path from 'node:path';
import { initialStatus, saveStatus } from './queue-state.mjs';

export function listBacklog(queueDir) {
  const backlogDir = path.join(queueDir, 'backlog');
  if (!fs.existsSync(backlogDir)) return [];
  return fs.readdirSync(backlogDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d+-/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]));
}

// Move the oldest backlog task into the queue as a todo. Returns { id, reason },
// or null when the backlog is empty. A backlog task that is missing its inputs
// throws instead of entering the queue: a broken task must not start silently.
export function enqueueNext(queueDir, reason) {
  const next = listBacklog(queueDir)[0];
  if (!next) return null;
  const from = path.join(queueDir, 'backlog', next);
  const to = path.join(queueDir, next);
  if (fs.existsSync(to)) throw new Error(`queue already has a task named ${next}`);
  for (const required of ['task.md', 'steroids.contract.json']) {
    if (!fs.existsSync(path.join(from, required))) throw new Error(`backlog task ${next} is missing ${required}`);
  }
  fs.renameSync(from, to);
  saveStatus(to, initialStatus());
  return { id: next, reason };
}
