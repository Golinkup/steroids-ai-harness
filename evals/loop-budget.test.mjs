// loop-budget.test.mjs — director-authored after the hour soak showed the
// worker brain cannot reliably emit cli.mjs edits (attempts 1-3, no diff).
// Covers FEATURES #9: done loop --max-wall-s bounds attempts (fail-closed).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN = path.join(REPO, "harness", "run.mjs");

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-budget-"));
  // Failing check: `true` exits 0 but never prints the expected token.
  fs.writeFileSync(path.join(dir, "steroids.contract.json"), JSON.stringify({
    goal: "loop budget test fixture",
    checks: [{ id: "never", run: "true", expect: { stdout_contains: "BUDGET-NEVER-PRINTED" } }],
    limits: { max_blocks: 12 },
  }));
  fs.writeFileSync(path.join(dir, "task.md"), "do the thing\n");
  return dir;
}

function runLoop(dir, extra) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath,
    [RUN, "done", "loop", "--agent", "node -e \"\"", "--prompt-file", "task.md", ...extra],
    { cwd: dir, encoding: "utf8", timeout: 60000 });
  return { status: r.status, out: `${r.stdout || ""}\n${r.stderr || ""}`, ms: Date.now() - t0 };
}

test("wall budget stops the loop fail-closed before max attempts", () => {
  const dir = rig();
  const r = runLoop(dir, ["--max", "100", "--max-wall-s", "1"]);
  assert.equal(r.status, 1);
  assert.match(r.out, /budget exhausted/);
  assert.match(r.out, /wall-clock/);
  assert.ok(r.ms < 20000, `took ${r.ms}ms`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("under budget runs all attempts then fails on checks, not budget", () => {
  const dir = rig();
  const r = runLoop(dir, ["--max", "2", "--max-wall-s", "600"]);
  assert.equal(r.status, 1);
  assert.match(r.out, /still failing after 2 attempts/);
  assert.doesNotMatch(r.out, /budget exhausted/);
  fs.rmSync(dir, { recursive: true, force: true });
});
