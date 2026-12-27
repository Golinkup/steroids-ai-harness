// M4 + B8: gate-cache integrity and fail-closed stale reporting.
// M4: vm-loop-status.json is HMAC-signed (vm-lessons.mjs) so a forged or
// tampered "green" row is detectable — unsigned, malformed, key-mismatched or
// stripped signatures all fail closed instead of passing.
// B8: when the gate fails closed it prints the EXACT stale age and the 15-minute
// TTL, via gate-core.staleCacheAge/describeStaleCache and gate-cache.describeGate.
// Hermetic: temp dirs + HARNESS_GATE_SECRET/HOME overrides only, no real key file.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GATE_CACHE_SIG_FIELD,
  gateCachePayload,
  signGateCache,
  verifyGateCache,
  writeSignedGateCache,
} from '../harness/vm-lessons.mjs';
import {
  GATE_TTL_MS,
  describeGate,
  formatAge,
  readGateCache,
  vmVerdict,
} from '../harness/gate-cache.mjs';
import { describeStaleCache, gateText, staleCacheAge } from '../harness/core/gate-core.mjs';

const ORIGINAL_SECRET = process.env.HARNESS_GATE_SECRET;
const ORIGINAL_HOME = process.env.HOME;
const SECRET_A = 'gate-integrity-test-secret-a';
const SECRET_B = 'gate-integrity-test-secret-b';
process.env.HARNESS_GATE_SECRET = SECRET_A;
after(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.HARNESS_GATE_SECRET;
  else process.env.HARNESS_GATE_SECRET = ORIGINAL_SECRET;
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
});

const tempDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `steroids-gate-${label}-`));
const MIN = 60 * 1000;
const greenRow = (overrides = {}) => ({
  ts: new Date().toISOString(),
  vm: 'testvm',
  ok: true,
  score: 100,
  threshold: 90,
  complete: true,
  nextAction: 'ship',
  ...overrides,
});

test('M4: sign -> verify round trip; signature is stable across key order and whitespace', () => {
  const row = greenRow();
  const signed = signGateCache(row);
  assert.match(signed[GATE_CACHE_SIG_FIELD], /^sha256=[0-9a-f]{64}$/);
  assert.equal(signed.score, row.score, 'payload fields are preserved');
  const check = verifyGateCache(signed);
  assert.equal(check.ok, true);
  assert.equal(check.signed, true);

  // Canonical payload excludes every signature field name.
  const payload = gateCachePayload(signed);
  assert.doesNotMatch(payload, /"sig"/);
  assert.doesNotMatch(payload, /"hmac"/);
  assert.doesNotMatch(payload, /"signature"/);

  // A rewrite that only reorders keys / re-indents JSON must still verify.
  const reordered = {};
  for (const key of Object.keys(signed).reverse()) reordered[key] = signed[key];
  const rewritten = JSON.stringify(reordered, null, 4);
  assert.equal(verifyGateCache(JSON.parse(rewritten)).ok, true, 'key-order rewrite stays valid');
  assert.equal(verifyGateCache({ ...JSON.parse(rewritten), sig: signed[GATE_CACHE_SIG_FIELD].replace('sha256=', '') }).ok, true, 'bare hex sig accepted');
});

test('M4: a tampered score is forged — detectable, never trusted', () => {
  const signed = signGateCache(greenRow());
  const forged = { ...signed, score: 999, complete: true };
  const check = verifyGateCache(forged);
  assert.equal(check.ok, false);
  assert.equal(check.signed, true);
  assert.match(check.reason, /mismatch/i);

  const dir = tempDir('forged');
  try {
    const file = path.join(dir, 'vm-loop-status.json');
    fs.writeFileSync(file, `${JSON.stringify(forged)}\n`);
    const cache = readGateCache(file);
    assert.equal(cache.stale, true, 'tampered row fails closed');
    assert.equal(cache.forged, true);
    assert.equal(cache.signature, 'invalid');
    const described = describeGate(cache);
    assert.match(described.text, /INVALID HMAC/);
    assert.match(described.text, /NOT trusted/);
    assert.equal(vmVerdict(cache).label, 'VM_UNKNOWN', 'a forged green must not read as VM_PASS');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M4: stripping the signature (unsigned) fails closed — no legacy free pass', () => {
  const dir = tempDir('unsigned');
  try {
    const file = path.join(dir, 'vm-loop-status.json');
    fs.writeFileSync(file, `${JSON.stringify(greenRow())}\n`);
    const cache = readGateCache(file);
    assert.equal(cache.unsigned, true);
    assert.equal(cache.stale, true, 'unsigned fresh rows are not trusted');
    assert.equal(cache.signature, 'unsigned');
    assert.match(describeGate(cache).text, /UNSIGNED cache/);
    assert.equal(vmVerdict(cache).label, 'VM_UNKNOWN');

    const direct = verifyGateCache(greenRow());
    assert.equal(direct.ok, false);
    assert.equal(direct.signed, false);
    assert.equal(direct.reason, 'unsigned');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M4: a genuine signature under the wrong key is a mismatch, not a pass', () => {
  const signed = signGateCache(greenRow(), { secret: SECRET_A });
  const wrongKey = verifyGateCache(signed, { secret: SECRET_B });
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.signed, true);
  assert.match(wrongKey.reason, /mismatch/i);

  // readGateCache takes no options, so simulate the key change via env.
  const dir = tempDir('wrongkey');
  try {
    const file = path.join(dir, 'vm-loop-status.json');
    writeSignedGateCache(file, greenRow(), { secret: SECRET_A });
    process.env.HARNESS_GATE_SECRET = SECRET_B;
    const cache = readGateCache(file);
    assert.equal(cache.stale, true);
    assert.equal(cache.forged, true);
    assert.match(describeGate(cache).text, /INVALID HMAC/);
  } finally {
    process.env.HARNESS_GATE_SECRET = SECRET_A;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M4: signed write -> fresh trusted read; key loss is unverifiable, never a pass', (t) => {
  const dir = tempDir('roundtrip');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'vm-loop-status.json');

  writeSignedGateCache(file, greenRow());
  const fresh = readGateCache(file);
  assert.equal(fresh.stale, false, 'a fresh signed cache is trusted');
  assert.equal(fresh.signatureValid, true);
  assert.equal(fresh.signature, 'valid');
  assert.equal(vmVerdict(fresh).label, 'VM_PASS');

  // Losing the key (no env secret, no key file) must fail closed as
  // unverifiable — we cannot prove the row is ours, so we do not trust it.
  const lostHome = tempDir('nokey');
  try {
    delete process.env.HARNESS_GATE_SECRET;
    process.env.HOME = lostHome;
    const cache = readGateCache(file);
    assert.equal(cache.stale, true);
    assert.equal(cache.unverifiable, true);
    assert.equal(cache.signature, 'unverifiable');
    assert.equal(vmVerdict(cache).label, 'VM_UNKNOWN');
  } finally {
    process.env.HARNESS_GATE_SECRET = SECRET_A;
    process.env.HOME = ORIGINAL_HOME;
    fs.rmSync(lostHome, { recursive: true, force: true });
  }
});

test('M4: signing generates a 0600 key file under HOME when no secret is set', (t) => {
  const home = tempDir('keyfile-home');
  const other = tempDir('keyfile-other');
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  });
  const savedSecret = process.env.HARNESS_GATE_SECRET;
  const savedHome = process.env.HOME;
  try {
    delete process.env.HARNESS_GATE_SECRET;
    process.env.HOME = home;
    const signed = signGateCache(greenRow());
    const keyPath = path.join(home, '.steroids/harness/state/gate-cache.key');
    assert.ok(fs.existsSync(keyPath), 'key file is generated on first sign');
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600, 'key file is private');
    assert.equal(verifyGateCache(signed).ok, true, 'generated key verifies its own signature');

    // A different HOME has no key: the same signature becomes unverifiable.
    process.env.HOME = other;
    const lost = verifyGateCache(signed);
    assert.equal(lost.ok, false);
    assert.match(lost.reason, /key unavailable/i);
  } finally {
    if (savedSecret === undefined) delete process.env.HARNESS_GATE_SECRET;
    else process.env.HARNESS_GATE_SECRET = savedSecret;
    process.env.HOME = savedHome;
  }
});

test('B8: a stale signed cache reports its exact age and the 15-minute TTL, failing closed', (t) => {
  const dir = tempDir('stale');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'vm-loop-status.json');
  const written = Date.now() - 20 * MIN;
  writeSignedGateCache(file, greenRow({ ts: new Date(written).toISOString() }));

  const cache = readGateCache(file);
  assert.equal(cache.stale, true);
  assert.equal(cache.signatureValid, true, 'stale is about age here, not the signature');
  assert.ok(cache.ageSeconds >= 20 * 60, `age ${cache.ageSeconds}s should be >= 1200s`);

  // describeGate (gate-cache.mjs) prints the exact age + TTL on fail-closed.
  // (Seconds digits allow for the ms gap between write and read; the exact
  // 1200s arithmetic is asserted below via a fixed `now`.)
  const described = describeGate(cache);
  assert.equal(described.stale, true);
  assert.match(described.text, /STALE 20m \d+s old \(TTL 15m 0s\)/);
  assert.match(described.text, /NOT trusted/);

  // staleCacheAge (gate-core.mjs) gives the structured exact age; a fixed
  // `now` makes the arithmetic exact.
  const info = staleCacheAge(cache, { now: written + 20 * MIN });
  assert.equal(info.stale, true);
  assert.equal(info.reason, 'stale');
  assert.equal(info.ageSeconds, 1200);
  assert.equal(info.age, '20m 0s');
  assert.equal(info.ttlSeconds, Math.round(GATE_TTL_MS / 1000));
  assert.equal(info.ttl, '15m 0s');
  assert.match(info.text, /STALE CACHE 20m 0s old \(TTL 15m 0s\)/);
  assert.match(info.text, /fails closed/);
  assert.equal(describeStaleCache(cache, { now: written + 20 * MIN }), info.text);

  // gateText appends the stale-cache line when a cache is supplied.
  assert.match(gateText(null, { cacheOrFile: cache }), /STALE CACHE 20m \d+s old \(TTL 15m 0s\)/);
});

test('B8: missing, fresh and unsigned caches each say exactly why the gate closed', (t) => {
  const dir = tempDir('reasons');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Missing cache.
  const missing = staleCacheAge(path.join(dir, 'does-not-exist.json'));
  assert.equal(missing.stale, true);
  assert.equal(missing.reason, 'missing');
  assert.equal(missing.age, 'unknown');
  assert.match(missing.text, /fails closed/);
  assert.match(describeGate(readGateCache(path.join(dir, 'does-not-exist.json'))).text, /no usable status cache/);

  // Fresh signed cache: no stale line anywhere.
  const freshFile = path.join(dir, 'fresh.json');
  writeSignedGateCache(freshFile, greenRow());
  const fresh = staleCacheAge(freshFile);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.reason, 'fresh');
  assert.match(fresh.text, /^cache fresh/);
  assert.doesNotMatch(gateText(null, { cacheOrFile: freshFile }), /STALE CACHE/);

  // Unsigned cache: reason names the missing HMAC.
  const unsignedFile = path.join(dir, 'unsigned.json');
  fs.writeFileSync(unsignedFile, `${JSON.stringify(greenRow())}\n`);
  const unsigned = staleCacheAge(unsignedFile);
  assert.equal(unsigned.stale, true);
  assert.equal(unsigned.reason, 'unsigned');
  assert.match(unsigned.text, /unsigned/);

  // formatAge boundaries used by the exact-age text.
  assert.equal(formatAge(45), '45s');
  assert.equal(formatAge(200), '3m 20s');
  assert.equal(formatAge(90 * 60), '1h 30m');
});