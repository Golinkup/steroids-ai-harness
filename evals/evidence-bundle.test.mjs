// evidence-bundle.test.mjs — ROADMAP E1: one evidence-bundle.zip per verify run.
// The bundle is written by the zero-dependency ZIP encoder in harness/evidence.mjs
// (node:zlib only). These tests prove the archive is a real, readable ZIP by
// decoding it with a tiny pure-Node reader (EOCD -> central directory -> local
// headers -> inflateRaw), then check the sha256 manifest against the actual
// bytes, the verify-run collector, and the task evidence pack. No external
// tools, no network, no real HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  EVIDENCE_BUNDLE_SCHEMA,
  createZip,
  createEvidenceBundle,
  writeEvidenceBundle,
  bundleVerifyEvidence,
  evidencePackEntries,
  bundleEvidencePack,
} from '../harness/evidence.mjs';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// --- minimal pure-Node ZIP reader (validates the writer end to end) ---------
function readZip(buf) {
  assert.ok(Buffer.isBuffer(buf), 'zip output must be a Buffer');
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.notEqual(eocd, -1, 'zip has no end-of-central-directory record');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(off), 0x02014b50, `central header ${i} bad signature`);
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, `local header for ${name} bad signature`);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    assert.equal(data.length, uncompSize, `${name}: decoded size must match the central directory`);
    entries.set(name, { data, method });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// --- createZip ---------------------------------------------------------------
test('createZip round-trips stored and deflated entries through a real ZIP layout', () => {
  const text = 'evidence'.repeat(500); // compressible -> deflate must win
  const buf = createZip([
    { name: 'shots/a.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
    { name: 'notes.txt', data: text },
  ]);
  const entries = readZip(buf);
  assert.deepEqual([...entries.keys()].sort(), ['notes.txt', 'shots/a.png']);
  assert.equal(entries.get('notes.txt').data.toString('utf8'), text);
  assert.equal(entries.get('notes.txt').method, 8, 'compressible data must be deflated');
  assert.deepEqual(entries.get('shots/a.png').data, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal(entries.get('shots/a.png').method, 0, 'tiny incompressible data stays stored');
});

test('createZip reads file entries from disk and rejects duplicates or unsafe names', () => {
  const dir = tmp('zipdisk-');
  const file = path.join(dir, 'shot.png');
  fs.writeFileSync(file, 'PNGDATA');
  const entries = readZip(createZip([{ name: 'shot.png', path: file }]));
  assert.equal(entries.get('shot.png').data.toString('utf8'), 'PNGDATA');
  assert.throws(() => createZip([{ name: 'a.txt', data: 'x' }, { name: 'a.txt', data: 'y' }]), /duplicate/i);
  assert.throws(() => createZip([{ name: '../escape.txt', data: 'x' }]), /unsafe|empty/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- createEvidenceBundle ----------------------------------------------------
test('createEvidenceBundle embeds a sha256 manifest that matches the real bytes', () => {
  const { buffer, manifest } = createEvidenceBundle([
    { name: 'report.json', data: { verdict: 'DONE_FAIL' } },
    { name: 'shots/one.png', data: Buffer.from('one-bytes') },
  ], { now: Date.UTC(2026, 11, 23), metadata: { verdict: 'DONE_FAIL' } });
  const entries = readZip(buffer);
  const manifestEntry = entries.get('manifest.json');
  assert.ok(manifestEntry, 'bundle must contain manifest.json');
  const parsed = JSON.parse(manifestEntry.data.toString('utf8'));
  assert.deepEqual(JSON.parse(entries.get('report.json').data.toString('utf8')), { verdict: 'DONE_FAIL' });
  assert.equal(parsed.schema, EVIDENCE_BUNDLE_SCHEMA);
  assert.equal(parsed.verdict, 'DONE_FAIL');
  assert.equal(parsed.count, manifest.count);
  assert.equal(parsed.count, 2);
  for (const file of parsed.files) {
    const entry = entries.get(file.path);
    assert.ok(entry, `manifest file ${file.path} must be in the zip`);
    assert.equal(file.bytes, entry.data.length);
    assert.equal(file.sha256, sha256(entry.data), `manifest sha256 must match ${file.path} bytes`);
  }
  assert.deepEqual(parsed.files.map((f) => f.path), ['report.json', 'shots/one.png'], 'manifest is sorted');
});

// --- writeEvidenceBundle -----------------------------------------------------
test('writeEvidenceBundle writes atomically and reports the archive sha256', () => {
  const dir = tmp('zipwrite-');
  const out = path.join(dir, 'nested', 'evidence-bundle.zip');
  const result = writeEvidenceBundle(out, [{ name: 'a.txt', data: 'hello' }]);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.file, out);
  assert.equal(result.count, 1);
  assert.equal(result.sha256, sha256(fs.readFileSync(out)));
  const entries = readZip(fs.readFileSync(out));
  assert.equal(entries.get('a.txt').data.toString('utf8'), 'hello');
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ['evidence-bundle.zip'], 'no temp files may remain');
  // Duplicate names surface as ok:false instead of throwing at the caller.
  const bad = writeEvidenceBundle(path.join(dir, 'b.zip'), [
    { name: 'x.txt', data: '1' }, { name: 'x.txt', data: '2' },
  ]);
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /duplicate/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- bundleVerifyEvidence (the per-verify-run collector) ----------------------
test('bundleVerifyEvidence packs report.json plus referenced artifacts and notes missing ones', () => {
  const root = tmp('bundle-verify-');
  fs.writeFileSync(path.join(root, 'shot.png'), 'SCREENSHOT-BYTES');
  const treeFile = path.join(root, '.steroids', 'evidence', 'web.elements.json');
  fs.mkdirSync(path.dirname(treeFile), { recursive: true });
  fs.writeFileSync(treeFile, '{"schema":"steroids.element-tree.v1","nodes":[]}');
  const report = {
    verdict: 'DONE_FAIL',
    results: [
      { id: 'web-check', evidence: { screenshot: 'shot.png', har: 'missing.har', elementTree: '.steroids/evidence/web.elements.json' } },
    ],
  };
  const result = bundleVerifyEvidence(root, report, { now: Date.UTC(2026, 11, 23) });
  assert.equal(result.ok, true, result.reason);
  const entries = readZip(fs.readFileSync(result.file));
  assert.equal(result.file, path.join(root, '.steroids', 'evidence', 'evidence-bundle.zip'));
  assert.ok(entries.has('report.json'), 'the verify report itself must be bundled');
  assert.equal(JSON.parse(entries.get('report.json').data.toString('utf8')).verdict, 'DONE_FAIL');
  assert.equal(entries.get('shot.png').data.toString('utf8'), 'SCREENSHOT-BYTES');
  const manifest = JSON.parse(entries.get('manifest.json').data.toString('utf8'));
  assert.deepEqual(manifest.missing, ['missing.har'], 'missing artifacts are noted, not fatal');
  assert.deepEqual(manifest.files.map((f) => f.path).sort(),
    ['.steroids/evidence/web.elements.json', 'report.json', 'shot.png']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('bundleVerifyEvidence packs multi-page screenshots and baselines once each', () => {
  const root = tmp('bundle-pages-');
  for (const name of ['a.png', 'b.png', 'baseline.png']) fs.writeFileSync(path.join(root, name), name);
  const report = {
    verdict: 'DONE_FAIL',
    results: [{
      id: 'crawl',
      evidence: {
        file: 'a.png',
        pages: [{ file: 'a.png', path: '/' }, { file: 'b.png', path: '/checkout' }],
        baseline: 'baseline.png',
      },
    }],
  };
  const result = bundleVerifyEvidence(root, report, { now: Date.UTC(2026, 11, 24) });
  assert.equal(result.ok, true, result.reason);
  const entries = readZip(fs.readFileSync(result.file));
  assert.deepEqual([...entries.keys()].sort(), ['a.png', 'b.png', 'baseline.png', 'manifest.json', 'report.json']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('bundleVerifyEvidence accepts an explicit outFile and in-memory extra files', () => {
  const root = tmp('bundle-extra-');
  const out = path.join(root, 'custom.zip');
  const result = bundleVerifyEvidence(root, { verdict: 'DONE_PASS', results: [] }, {
    outFile: out,
    extraFiles: [{ name: 'extra/log.txt', data: 'log-line' }],
  });
  assert.equal(result.ok, true, result.reason);
  const entries = readZip(fs.readFileSync(out));
  assert.equal(entries.get('extra/log.txt').data.toString('utf8'), 'log-line');
  assert.ok(entries.has('report.json'));
  fs.rmSync(root, { recursive: true, force: true });
});

// --- evidence pack bundling ---------------------------------------------------
test('evidencePackEntries + bundleEvidencePack zip the task evidence records and screenshots', () => {
  const home = tmp('bundle-home-');
  const taskDir = path.join(home, 'HARNESS-TASKS');
  fs.mkdirSync(taskDir, { recursive: true });
  const shot = path.join(home, 'shot.png');
  fs.writeFileSync(shot, 'SHOT');
  fs.writeFileSync(path.join(taskDir, 'ses_a.evidence.json'), JSON.stringify({
    taskId: 't', screenshots: [{ path: shot }],
  }));
  fs.writeFileSync(path.join(taskDir, 'ses_b.evidence.json'), JSON.stringify({ taskId: 't2' }));
  const entries = evidencePackEntries(home);
  const names = entries.map((e) => e.name).sort();
  assert.deepEqual(names, ['HARNESS-TASKS/ses_a.evidence.json', 'HARNESS-TASKS/ses_b.evidence.json', 'shot.png']);
  const result = bundleEvidencePack(home, { outFile: path.join(home, 'pack.zip') });
  assert.equal(result.ok, true, result.reason);
  const zip = readZip(fs.readFileSync(result.file));
  assert.ok(zip.has('HARNESS-TASKS/ses_a.evidence.json'));
  assert.equal(zip.get('shot.png').data.toString('utf8'), 'SHOT');
  const manifest = JSON.parse(zip.get('manifest.json').data.toString('utf8'));
  assert.equal(manifest.kind, 'evidence-pack');
  fs.rmSync(home, { recursive: true, force: true });
});