// WAVE-8: PINS-PLANNED + RETIRED SCHEME — real resume is checkpoint-ID based
// (run.mjs:358,418-424 -> graph-engine.mjs:86); the token/checkpointSeq scheme
// exists nowhere else. Kept as a planned-API pin only.
// Tests for a pure session-resume token helper (no I/O): a token built from
// session id + checkpoint seq + checkpoint hash round-trips, a tampered hash
// fails verification, and a stale checkpoint seq is rejected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, timingSafeEqual } from 'node:crypto';

const SECRET = 'session-resume-test-secret';

function signResumeToken(sessionId, checkpointSeq, checkpointHash, secret) {
  return createHash('sha256')
    .update(`${sessionId}.${checkpointSeq}.${checkpointHash}.${secret}`)
    .digest('hex');
}

function createResumeToken({ sessionId, checkpointSeq, checkpointHash }, secret = SECRET) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.includes('.')) {
    throw new TypeError('sessionId must be a non-empty string without dots');
  }
  if (!Number.isInteger(checkpointSeq) || checkpointSeq < 0) {
    throw new TypeError('checkpointSeq must be a non-negative integer');
  }
  if (typeof checkpointHash !== 'string' || !checkpointHash || checkpointHash.includes('.')) {
    throw new TypeError('checkpointHash must be a non-empty string without dots');
  }
  const signature = signResumeToken(sessionId, checkpointSeq, checkpointHash, secret);
  return `${sessionId}.${checkpointSeq}.${checkpointHash}.${signature}`;
}

function parseResumeToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [sessionId, seqText, checkpointHash, signature] = parts;
  const checkpointSeq = Number(seqText);
  if (!sessionId || !checkpointHash || !signature) return null;
  if (!Number.isInteger(checkpointSeq) || checkpointSeq < 0) return null;
  return { sessionId, checkpointSeq, checkpointHash, signature };
}

function verifyResumeToken(token, { secret = SECRET, minCheckpointSeq = 0 } = {}) {
  const parsed = parseResumeToken(token);
  if (!parsed) return { ok: false, reason: 'malformed' };
  if (parsed.checkpointSeq < minCheckpointSeq) return { ok: false, reason: 'stale_seq' };
  const expected = signResumeToken(parsed.sessionId, parsed.checkpointSeq, parsed.checkpointHash, secret);
  const actualBuf = Buffer.from(parsed.signature);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'bad_signature' };
  }
  return { ok: true, ...parsed };
}

const HASH = createHash('sha256').update('checkpoint-payload').digest('hex');

test('resume token built from session id + checkpoint seq + hash round-trips', () => {
  const token = createResumeToken({ sessionId: 'ses_resume1', checkpointSeq: 7, checkpointHash: HASH });
  assert.deepEqual(parseResumeToken(token), {
    sessionId: 'ses_resume1',
    checkpointSeq: 7,
    checkpointHash: HASH,
    signature: signResumeToken('ses_resume1', 7, HASH, SECRET),
  });
  const result = verifyResumeToken(token, { minCheckpointSeq: 7 });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'ses_resume1');
  assert.equal(result.checkpointSeq, 7);
  assert.equal(result.checkpointHash, HASH);
});

test('tampered hash in a resume token fails verify', () => {
  const token = createResumeToken({ sessionId: 'ses_resume1', checkpointSeq: 7, checkpointHash: HASH });
  const parts = token.split('.');
  // Flip the first hex char of the checkpoint hash, keep the old signature.
  parts[2] = (parts[2][0] === 'a' ? 'b' : 'a') + parts[2].slice(1);
  const tampered = parts.join('.');
  assert.notEqual(tampered, token);
  const result = verifyResumeToken(tampered);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'bad_signature');
});

test('stale checkpoint seq in a resume token is rejected', () => {
  const stale = createResumeToken({ sessionId: 'ses_resume1', checkpointSeq: 2, checkpointHash: HASH });
  // The signature is still valid; staleness alone must reject it.
  assert.equal(verifyResumeToken(stale, { minCheckpointSeq: 2 }).ok, true);
  const result = verifyResumeToken(stale, { minCheckpointSeq: 3 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'stale_seq');
});

test('resume token signed with a different secret fails verify', () => {
  const token = createResumeToken({ sessionId: 'ses_resume1', checkpointSeq: 1, checkpointHash: HASH });
  const result = verifyResumeToken(token, { secret: 'wrong-secret' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'bad_signature');
});
