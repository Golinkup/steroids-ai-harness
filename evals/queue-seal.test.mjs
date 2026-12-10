// The seal: a task's inputs as they entered the queue, and nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sealTaskInputs, resealTaskInputs, sealedInputs, restoreSealedInputs, isSealed, dropStaleSeals } from '../scripts/queue-seal.mjs';

const INPUTS = ['fixtures/case.txt', 'ship.json', 'steroids.contract.json', 'task.md'];

// A task directory as the runner finds it: inputs, plus files that belong to
// the runner and to the verifier.
function world(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'qseal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const queue = path.join(root, 'queue');
  const taskdir = path.join(queue, '01-x');
  const write = (rel, text) => {
    mkdirSync(path.dirname(path.join(taskdir, rel)), { recursive: true });
    writeFileSync(path.join(taskdir, rel), text);
  };
  write('task.md', '# Task: x\n');
  write('steroids.contract.json', '{"goal":"x"}');
  write('ship.json', '[]');
  write('fixtures/case.txt', 'input\n');
  write('status.json', '{"status":"todo"}'); // the runner's
  write('error.log', 'an earlier failure\n'); // the runner's
  write('.steroids/evidence/latest.json', '{}'); // the verifier's
  return { queue, taskdir, write };
}

test('the seal holds the inputs and the inputs only', (t) => {
  const { queue, taskdir } = world(t);

  assert.deepEqual(sealTaskInputs(queue, taskdir), INPUTS);
  assert.ok(isSealed(queue, '01-x'));
  assert.deepEqual(sealedInputs(queue, '01-x'), INPUTS);
  assert.equal(readFileSync(path.join(queue, 'sealed', '01-x', 'files', 'steroids.contract.json'), 'utf8'), '{"goal":"x"}');
});

test('a changed or removed input is put back; the agent\'s own files are left alone', (t) => {
  const { queue, taskdir, write } = world(t);
  sealTaskInputs(queue, taskdir);
  assert.deepEqual(restoreSealedInputs(queue, taskdir), [], 'nothing changed, nothing put back');

  write('steroids.contract.json', '{"goal":"mine"}');
  rmSync(path.join(taskdir, 'task.md'));
  write('probe.txt', 'the work\n');

  assert.deepEqual(restoreSealedInputs(queue, taskdir), ['steroids.contract.json', 'task.md']);
  assert.equal(readFileSync(path.join(taskdir, 'steroids.contract.json'), 'utf8'), '{"goal":"x"}');
  assert.ok(existsSync(path.join(taskdir, 'task.md')), 'a removed input is put back too');
  assert.equal(readFileSync(path.join(taskdir, 'probe.txt'), 'utf8'), 'the work\n');
});

test('a reviewed task is sealed again on the same files: the sharpened contract holds and earlier work stays writable', (t) => {
  const { queue, taskdir, write } = world(t);
  sealTaskInputs(queue, taskdir);
  write('steroids.contract.json', '{"goal":"sharpened by the review"}');
  write('probe.txt', 'wrong\n'); // what the failed attempt left behind

  resealTaskInputs(queue, taskdir);

  assert.deepEqual(sealedInputs(queue, '01-x'), INPUTS, 'no file added later became an input');
  write('probe.txt', 'ok\n');
  assert.deepEqual(restoreSealedInputs(queue, taskdir), [], 'the agent can still correct its own earlier file');
  write('steroids.contract.json', '{"goal":"mine"}');
  assert.deepEqual(restoreSealedInputs(queue, taskdir), ['steroids.contract.json'], 'the reviewed contract is the one that is protected');
  assert.equal(readFileSync(path.join(taskdir, 'steroids.contract.json'), 'utf8'), '{"goal":"sharpened by the review"}');
});

test('a seal is kept while its task waits in the queue or is parked, and dropped once the task is gone', (t) => {
  const { queue, taskdir } = world(t);
  sealTaskInputs(queue, taskdir);
  assert.deepEqual(dropStaleSeals(queue), [], 'the task is waiting in the queue');

  mkdirSync(path.join(queue, 'failed'));
  renameSync(taskdir, path.join(queue, 'failed', '01-x'));
  assert.deepEqual(dropStaleSeals(queue), [], 'the task is parked for review');

  rmSync(path.join(queue, 'failed', '01-x'), { recursive: true });
  assert.deepEqual(dropStaleSeals(queue), ['01-x']);
  assert.ok(!existsSync(path.join(queue, 'sealed')), 'nothing is left behind');
});
