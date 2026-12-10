// queue-seal.mjs — a task's inputs, kept out of the agent's reach.
//
// The agent works inside the task directory, where the files that define the
// task also live. A reply that writes steroids.contract.json would replace the
// definition of done before the verifier reads it; one that writes ship.json
// would send the work somewhere else in the repository. So the first time the
// runner picks a task up — before any agent has run on it — it seals the inputs:
// a copy and a hash of every file in the task directory at that moment, kept in
// <queue>/sealed/<task>/. After every agent run the directory is compared with
// the seal, and whatever changed is put back.
//
// The seal is the task as it entered the queue. It follows the task through
// parking and review: `--requeue` takes the reviewed contents of the same files
// as the new baseline, so sharpening a prompt or a contract is not undone. It
// is dropped when the task passes or is abandoned, so a name can be reused.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Written by the runner inside the task directory: state, not inputs.
const RUNNER_FILES = new Set(['status.json', 'error.log']);
// Written by the verifier's checks, after the inputs were read.
const NOT_INPUTS = new Set(['.steroids', '__pycache__', 'node_modules']);

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function sealDir(queueDir, name) { return path.join(queueDir, 'sealed', name); }

function readManifest(queueDir, name) {
  try { return JSON.parse(fs.readFileSync(path.join(sealDir(queueDir, name), 'manifest.json'), 'utf8')); } catch { return null; }
}

export function isSealed(queueDir, name) { return readManifest(queueDir, name) !== null; }

// Every file of the task directory that is an input, relative paths sorted.
function inputFiles(taskdir, dir = taskdir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (NOT_INPUTS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) inputFiles(taskdir, full, found);
    else if (!(dir === taskdir && RUNNER_FILES.has(entry.name))) found.push(path.relative(taskdir, full));
  }
  return found.sort();
}

function sealPaths(queueDir, taskdir, rels) {
  const dir = sealDir(queueDir, path.basename(taskdir));
  fs.rmSync(dir, { recursive: true, force: true });
  const files = {};
  for (const rel of rels) {
    const copy = path.join(dir, 'files', rel);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(taskdir, rel), copy);
    files[rel] = sha256(copy);
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify({ version: 1, sealed_at: new Date().toISOString(), files }, null, 2)}\n`);
  return Object.keys(files);
}

// Take the seal of a task that has none. Returns the sealed paths.
export function sealTaskInputs(queueDir, taskdir) { return sealPaths(queueDir, taskdir, inputFiles(taskdir)); }

// A reviewed task goes back in the queue as it is now: the same input files
// with the contents the review left. Files the review or an earlier attempt
// added are not sealed — the agent's own earlier work has to stay writable.
export function resealTaskInputs(queueDir, taskdir) {
  const sealed = Object.keys(readManifest(queueDir, path.basename(taskdir))?.files ?? {});
  if (!sealed.length) return sealTaskInputs(queueDir, taskdir);
  return sealPaths(queueDir, taskdir, sealed.filter((rel) => fs.existsSync(path.join(taskdir, rel))));
}

// The sealed paths of a task, sorted; empty when the task was never sealed.
export function sealedInputs(queueDir, name) { return Object.keys(readManifest(queueDir, name)?.files ?? {}); }

// Put back every sealed file that was changed or removed. Returns the paths
// that were put back: an empty list means the inputs are as they were sealed.
export function restoreSealedInputs(queueDir, taskdir) {
  const name = path.basename(taskdir);
  const manifest = readManifest(queueDir, name);
  if (!manifest) return [];
  const putBack = [];
  for (const [rel, hash] of Object.entries(manifest.files)) {
    const file = path.join(taskdir, rel);
    let intact = false;
    try { intact = sha256(file) === hash; } catch { /* missing or unreadable: put it back */ }
    if (intact) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(sealDir(queueDir, name), 'files', rel), file);
    putBack.push(rel);
  }
  return putBack;
}

export function dropSeal(queueDir, name) {
  fs.rmSync(sealDir(queueDir, name), { recursive: true, force: true });
  try { fs.rmdirSync(path.join(queueDir, 'sealed')); } catch { /* other seals are still there, or the directory is gone */ }
}

// A seal belongs to a task that is waiting in the queue or parked for review.
// When the task is gone — passed, or abandoned — the seal goes with it.
export function dropStaleSeals(queueDir) {
  const sealed = path.join(queueDir, 'sealed');
  if (!fs.existsSync(sealed)) return [];
  const dropped = [];
  for (const name of fs.readdirSync(sealed)) {
    if (fs.existsSync(path.join(queueDir, name)) || fs.existsSync(path.join(queueDir, 'failed', name))) continue;
    dropSeal(queueDir, name);
    dropped.push(name);
  }
  return dropped;
}
