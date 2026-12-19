// queue-tick-identity.test.mjs — director-authored after hour-6 soak found the
// brain contract cannot emit whole-file edits of bin/steroids-queue.mjs.
// Asserts tick() claimed/working returns carry sessionID + fingerprint so the
// autonomous worker can adopt an item without re-reading queue.json.
// Side-effect free: reads source text and runs node --check (never spawns tick).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUEUE = path.join(REPO, "bin", "steroids-queue.mjs");
const src = fs.readFileSync(QUEUE, "utf8");

test("claimed return carries sessionID and fingerprint", () => {
  const m = src.match(/return \{ status: "claimed",[^}]+\}/);
  assert.ok(m, "claimed return not found");
  assert.match(m[0], /sessionID:\s*item\.sessionID/);
  assert.match(m[0], /fingerprint:\s*item\.fingerprint/);
});

test("working returns carry sessionID and fingerprint", () => {
  const hits = [...src.matchAll(/return \{ status: "working",[^}]+\}/g)];
  assert.ok(hits.length >= 2, `expected >=2 working returns, got ${hits.length}`);
  for (const h of hits) {
    assert.match(h[0], /sessionID:\s*item\.sessionID/, h[0]);
    assert.match(h[0], /fingerprint:\s*item\.fingerprint/, h[0]);
  }
});

test("queue.mjs parses (node --check)", () => {
  const r = spawnSync(process.execPath, ["--check", QUEUE], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});
