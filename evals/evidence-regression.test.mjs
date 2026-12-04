import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evidenceStatus, parityStatus } from '../harness/evidence.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-evidence-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const taskFile = path.join(dir, 'task.json');
  const file = path.join(dir, 'artifact.txt');
  fs.writeFileSync(taskFile, '{}');
  fs.writeFileSync(file, 'x'.repeat(200));
  const task = {
    id: 'evidence-test', taskFile, parityThreshold: 95,
    pinnedAt: new Date(Date.now() - 10000).toISOString(),
  };
  const shot = { path: file, bytes: 200, exists: true };
  const record = {
    ts: new Date().toISOString(), taskId: task.id,
    screenshot: shot, screenshots: [shot],
    imageProofs: [{ ok: true, decodable: true, colors: 2 }],
  };
  return { dir, task, file, record };
}

test('fabricated imageProofs cannot make a text file valid evidence', (t) => {
  const { dir, task, record } = fixture(t);
  const verdict = evidenceStatus(record, task, Date.now(), fs, dir);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /not a PNG\/JPEG image/);
});

test('evidence revalidates the current file and detects byte changes', (t) => {
  const { dir, task, file, record } = fixture(t);
  let calls = 0;
  const validator = (p) => {
    calls += 1;
    return { ok: true, decodable: true, colors: 2, path: p };
  };
  assert.equal(evidenceStatus(record, task, Date.now(), fs, dir, validator).ok, true);
  assert.equal(calls, 1);
  fs.appendFileSync(file, 'changed');
  const changed = evidenceStatus(record, task, Date.now(), fs, dir, validator);
  assert.equal(changed.ok, false);
  assert.match(changed.reason, /changed since evidence/);
});

test('recorded parity cannot disagree with recomputed parity', (t) => {
  const { dir, task, file } = fixture(t);
  const record = {
    ts: new Date().toISOString(), taskId: task.id, score: 100,
    widths: [{ similarity: 100, targetPath: file, buildPath: file }],
  };
  const verdict = parityStatus(record, task, Date.now(), fs, () => 20);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /does not match recomputed 20/);
});

test('real identical images pass fresh screenshot and parity validation', (t) => {
  const { dir, task, record } = fixture(t);
  const target = path.join(dir, 'target.png');
  const build = path.join(dir, 'build.png');
  const made = spawnSync('python3', ['-c', `
from PIL import Image
import sys
im = Image.new('RGB', (64, 64), 'white')
for x in range(32):
    for y in range(64):
        im.putpixel((x, y), (20, 40, 60))
im.save(sys.argv[1])
im.save(sys.argv[2])
`, target, build], { encoding: 'utf8', timeout: 10000 });
  if (made.status !== 0) {
    t.skip(`Pillow unavailable: ${made.stderr}`);
    return;
  }
  const bytes = fs.statSync(target).size;
  record.screenshot = { path: target, bytes, exists: true };
  record.screenshots = [record.screenshot];
  record.imageProofs = [];
  assert.equal(evidenceStatus(record, task, Date.now(), fs, dir).ok, true);
  const parity = {
    ts: new Date().toISOString(), taskId: task.id, score: 100,
    widths: [{ similarity: 100, targetPath: target, buildPath: build }],
  };
  assert.deepEqual(parityStatus(parity, task), {
    ok: true,
    reason: 'task evidence-test: visual parity 100/95 across 1 width(s)',
    checks: { record: true, task: true, fresh: true, shots: true, score: true },
  });
});
