// done-badge.test.mjs — done-badge contract: a self-verifying token for a verdict.
// WAVE-8: PINS-PLANNED — no issuer/verifier module exists; this file pins the
// planned contract against a local copy (zero repo imports).
// Pure logic inline (node:test + node:crypto only, stdlib, no build step).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

const SECRET = "steroids-done-badge-v1";

// canonical body covered by the signature: verdict, check count, manifest hash
function bodyOf({verdict, checks, manifestHash}) {
  return {v: verdict, c: checks, h: manifestHash};
}
function canon(b) { return JSON.stringify(b); }
function sign(b) {
  return crypto.createHmac("sha256", SECRET).update(canon(b)).digest("hex");
}

// buildToken: given {verdict, checks, manifestHash} builds a self-verifying token.
export function buildToken({verdict, checks, manifestHash}) {
  const body = bodyOf({verdict, checks, manifestHash});
  return JSON.stringify({...body, s: sign(body)});
}

// verifyToken: returns {ok:true, verdict, checks, manifestHash} or {ok:false, reason}.
export function verifyToken(token) {
  let parsed;
  try { parsed = JSON.parse(token); } catch { return {ok: false, reason: "token is not valid JSON"}; }
  const {v, c, h, s} = parsed;
  if (typeof v !== "string" || typeof c !== "number" || typeof h !== "string" || typeof s !== "string") {
    return {ok: false, reason: "token has missing fields"};
  }
  const expected = sign({v, c, h});
  if (s !== expected) return {ok: false, reason: "tampered token: signature does not match verdict/checks/manifestHash"};
  return {ok: true, verdict: v, checks: c, manifestHash: h};
}

function sha(text) { return crypto.createHash("sha256").update(text).digest("hex"); }

test("buildToken + verifyToken round-trip: DONE_PASS token verifies with its fields", () => {
  const manifestHash = sha("steroids.contract.json locked");
  const token = buildToken({verdict: "DONE_PASS", checks: 3, manifestHash});
  const out = verifyToken(token);
  assert.equal(out.ok, true);
  assert.equal(out.verdict, "DONE_PASS");
  assert.equal(out.checks, 3);
  assert.equal(out.manifestHash, manifestHash);
});

test("tampered manifestHash fails verify (self-verifying token)", () => {
  const token = buildToken({verdict: "DONE_PASS", checks: 3, manifestHash: sha("original")});
  const parsed = JSON.parse(token);
  parsed.h = sha("tampered"); // manifest hash changed after the fact
  const out = verifyToken(JSON.stringify(parsed));
  assert.equal(out.ok, false);
  assert.match(out.reason, /tampered/);
});

test("tampered verdict or check count fails verify", () => {
  const base = buildToken({verdict: "DONE_PASS", checks: 5, manifestHash: sha("m")});
  const parsed = JSON.parse(base);

  parsed.v = "DONE_FAIL";
  assert.equal(verifyToken(JSON.stringify(parsed)).ok, false, "tampered verdict must fail");

  parsed.v = "DONE_PASS";
  parsed.c = 999;
  assert.equal(verifyToken(JSON.stringify(parsed)).ok, false, "tampered check count must fail");

  parsed.c = 5;
  parsed.s = "deadbeef";
  assert.equal(verifyToken(JSON.stringify(parsed)).ok, false, "tampered signature must fail");
});

test("garbage / malformed token fails verify instead of throwing", () => {
  assert.equal(verifyToken("not json at all").ok, false);
  assert.equal(verifyToken("{}").ok, false);
  assert.equal(verifyToken(JSON.stringify({v: "DONE_PASS"})).ok, false);
});
