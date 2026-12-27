// done-schema.test.mjs — ROADMAP D7: contract schema versioning.
// Contracts carry `schema: <int>`; the harness understands 1..SCHEMA_VERSION and
// migrates older shapes on load, so every contract ever written keeps working.
// Migration is idempotent, never rewrites the locked fingerprint (the lock pins
// the RAW file), and refuses unknown future schemas instead of guessing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const {
  normalize, migrateContract, loadContract, writeContract, lock, lockStatus,
  fingerprint, SCHEMA_VERSION, CONTRACT_FILE,
} = await import("../harness/done/contract.mjs");

const project = (contract) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-schema-"));
  if (contract !== null) fs.writeFileSync(path.join(dir, CONTRACT_FILE), typeof contract === "string" ? contract : JSON.stringify(contract, null, 2));
  return dir;
};
const dirs = [];
const tmp = (c) => { const d = project(c); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } } });

const CHECKS = [{ id: "t", type: "file", path: "ok.txt" }];

test("current schema version is exported and sane", () => {
  assert.ok(Number.isInteger(SCHEMA_VERSION) && SCHEMA_VERSION >= 2, `SCHEMA_VERSION=${SCHEMA_VERSION}`);
});

test("schema-less (v1) contract normalizes to the current schema and still enforces", () => {
  const n = normalize({ goal: "g", checks: CHECKS });
  assert.equal(n.ok, true, n.errors.join(" | "));
  assert.equal(n.contract.schema, SCHEMA_VERSION);
  assert.deepEqual(n.contract.checks.map((c) => c.id), ["t"]);
});

test("explicit schema: 1 and schema: 2 both load; anything else is refused", () => {
  assert.equal(normalize({ schema: 1, checks: CHECKS }).ok, true);
  assert.equal(normalize({ schema: SCHEMA_VERSION, checks: CHECKS }).ok, true);
  const future = normalize({ schema: SCHEMA_VERSION + 1, checks: CHECKS });
  assert.equal(future.ok, false, "a contract from a newer harness must not be silently guessed at");
  assert.match(future.errors.join(" | "), /schema/);
  assert.match(normalize({ schema: 0, checks: CHECKS }).errors.join(" | "), /schema/);
  assert.match(normalize({ schema: "2", checks: CHECKS }).errors.join(" | "), /schema/, "a string version is not a version");
  assert.match(normalize({ schema: 1.5, checks: CHECKS }).errors.join(" | "), /schema/);
});

test("migration folds pre-schema top-level limits into `limits` (explicit limits still win)", () => {
  const folded = migrateContract({ checks: CHECKS, max_blocks: 3, timeout_s: 60 });
  assert.equal(folded.schema, SCHEMA_VERSION);
  assert.deepEqual(folded.limits, { max_blocks: 3, timeout_s: 60 });
  assert.equal(folded.max_blocks, undefined);
  assert.equal(folded.timeout_s, undefined);
  const viaNormalize = normalize({ checks: CHECKS, max_blocks: 3, timeout_s: 60 });
  assert.equal(viaNormalize.contract.limits.max_blocks, 3);
  assert.equal(viaNormalize.contract.limits.timeout_s, 60);
  const explicit = migrateContract({ checks: CHECKS, limits: { max_blocks: 5 }, max_blocks: 99 });
  assert.equal(explicit.limits.max_blocks, 5, "an explicit limits field wins over the folded top-level one");
  assert.equal(migrateContract({ checks: CHECKS, limits: { max_blocks: 5 }, timeout_s: 30 }).limits.timeout_s, 30,
    "missing keys still fold in");
});

test("migration is idempotent and never throws on junk", () => {
  const once = migrateContract({ checks: CHECKS, max_blocks: 2 });
  assert.deepEqual(migrateContract(once), once);
  assert.deepEqual(migrateContract({ schema: SCHEMA_VERSION, checks: CHECKS, goal: "g" }), { schema: SCHEMA_VERSION, checks: CHECKS, goal: "g" });
  for (const junk of [null, undefined, 42, "x", [], true]) assert.doesNotThrow(() => migrateContract(junk));
});

test("loadContract migrates on load: old contract works, raw file and fingerprint stay untouched", () => {
  const dir = tmp({ goal: "g", checks: CHECKS, max_blocks: 4 }); // pre-schema shape, no `schema` key
  const loaded = loadContract(dir);
  assert.equal(loaded.exists, true);
  assert.equal(loaded.ok, true, loaded.errors.join(" | "));
  assert.equal(loaded.contract.schema, SCHEMA_VERSION);
  assert.equal(loaded.migrated.schema, SCHEMA_VERSION);
  assert.equal(loaded.raw.schema, undefined, "the file on disk is never rewritten by a load");
  assert.equal(loaded.contract.limits.max_blocks, 4, "folded limits survive to enforcement");
  assert.equal(loaded.fingerprint, fingerprint(JSON.parse(fs.readFileSync(path.join(dir, CONTRACT_FILE), "utf8"))),
    "the lock fingerprint pins the RAW contract, migration cannot shift it");
});

test("lock/unlock survive migration: an old contract locks, verifies status, and detects tamper", () => {
  const dir = tmp({ goal: "g", checks: CHECKS });
  const loaded = loadContract(dir);
  assert.equal(lockStatus(dir, loaded.fingerprint), "unlocked");
  lock(dir, loaded.fingerprint, 8);
  assert.equal(lockStatus(dir, loadContract(dir).fingerprint), "locked");
  fs.writeFileSync(path.join(dir, CONTRACT_FILE), JSON.stringify({ schema: 1, goal: "g2", checks: [{ id: "easy", run: "true" }] }));
  assert.equal(lockStatus(dir, loadContract(dir).fingerprint), "tampered");
});

test("writeContract stamps the current schema so new files are future-migratable", () => {
  const dir = tmp(null);
  writeContract(dir, { goal: "g", checks: CHECKS });
  const written = JSON.parse(fs.readFileSync(path.join(dir, CONTRACT_FILE), "utf8"));
  assert.equal(written.schema, SCHEMA_VERSION);
  assert.equal(loadContract(dir).ok, true);
  // a hand-written schema-2 file round-trips unchanged
  const again = tmp({ schema: SCHEMA_VERSION, goal: "g", checks: CHECKS, limits: { max_blocks: 6 } });
  const l = loadContract(again);
  assert.equal(l.ok, true);
  assert.equal(l.contract.limits.max_blocks, 6);
});

test("a corrupt file still fails loud, not silent", () => {
  const dir = tmp("{ not json");
  const loaded = loadContract(dir);
  assert.equal(loaded.ok, false);
  assert.match(loaded.errors.join(" | "), /not valid JSON/);
});