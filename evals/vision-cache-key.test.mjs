// vision-cache-key.test.mjs — content-addressed vision cache keys (ROADMAP LA7).
// The cache key used to be basename:size:mtime; it is now sha256 of the file's
// bytes, so (a) a touched/re-checked-out image still hits the cache instead of
// paying for a re-caption, and (b) changed content under the same
// name+size+mtime can never serve a stale caption as fresh evidence.
// Pure-function tests of the exported contentKey(): HOME is redirected to a
// temp dir before importing vision-core (it mkdirs its cache dir at import
// time), so nothing touches the real home. No network, no providers —
// contentKey never calls them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-key-home-'));
process.env.HOME = HOME;
const { contentKey } = await import('../harness/core/vision-core.mjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-key-files-'));
// write(name, sub, content, mtimeSec) -> absolute path; mtime is pinned so
// only content can differ between keys (or not differ at all).
function write(name, sub, content, mtimeSec) {
  const file = path.join(dir, sub, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.utimesSync(file, mtimeSec, mtimeSec);
  return file;
}

test('the key is a sha256 hex digest and stable across calls', () => {
  const file = write('a.png', 'x', 'IMAGE-A', 1700000000);
  const key = contentKey(file);
  assert.match(key, /^[0-9a-f]{64}$/, `expected a sha256 hex digest, got ${key}`);
  assert.equal(key, contentKey(file), 'the key must be deterministic');
});

test('mtime changes never invalidate the key (touch/checkout keeps the cache hot)', () => {
  const file = write('b.png', 'x', 'IMAGE-B', 1700000000);
  const before = contentKey(file);
  fs.utimesSync(file, 1800000000, 1800000000); // touch: a year later
  assert.equal(contentKey(file), before,
    'a touched file with identical content must keep its cache key (LA7: CI reruns)');
});

test('same name, same size, different content, same mtime -> different keys', () => {
  // The stale-caption failure mode: name+size+mtime identical, bytes different.
  const a = write('shot.png', 'left', 'AAAAAAAAAA', 1700000000);
  const b = write('shot.png', 'right', 'BBBBBBBBBB', 1700000000);
  assert.equal(fs.statSync(a).size, fs.statSync(b).size, 'fixture: sizes must match');
  assert.notEqual(contentKey(a), contentKey(b),
    'changed content under one name+size+mtime must not share a cache entry');
});

test('identical content in different files shares one key (cross-run cache hit)', () => {
  const a = write('run1.png', 'r1', 'SHARED-BYTES', 1700000000);
  const b = write('run2.png', 'r2', 'SHARED-BYTES', 1799999999);
  assert.equal(contentKey(a), contentKey(b),
    'the same bytes must hit the same cache entry regardless of path or mtime');
});
