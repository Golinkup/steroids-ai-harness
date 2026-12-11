// clm-trajectory.test.mjs — CLM-8B AFTER-gate ranker wiring.
// The fake-embedder path proves the Engine/head plumbing offline (its
// rankings mean nothing); the missing-encoder path must exit 3 unverifiable,
// never a fake ranking. Live Qwen3-8B ranking is measured separately, not
// asserted here (16GB encoder + CPU minutes do not belong in CI).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const RATE = path.join(HERE, "..", "clm-rate.mjs");
const PYTHON = process.env.CLM_PYTHON || path.join(os.homedir(), "laya", ".venv", "bin", "python");
const CKPT = process.env.CLM_CKPT || path.join(os.homedir(), "clm", "CLM_v0.1-8B.pt");
const hasVenv = fs.existsSync(PYTHON);
const hasCkpt = fs.existsSync(CKPT);

function run(args, env = {}) {
  const res = spawnSync("node", [RATE, ...args], {
    encoding: "utf8", timeout: 120000,
    env: { ...process.env, ...env },
  });
  const line = (res.stdout || "").trim().split("\n").filter(Boolean).pop();
  return { status: res.status, json: line ? JSON.parse(line) : null };
}

test("missing encoder exits 3 unverifiable, never fakes a ranking", { skip: !hasVenv && "no CLM_PYTHON venv on this machine" }, () => {
  // --backend clm forces the judge: with a missing encoder it must exit 3.
  // Without it, auto legitimately falls back to the live Vega router.
  // Both encoder paths must be pointed at nothing: the GGUF file
  // (CLM_ENCODER_GGUF / --encoder-gguf) is preferred over the bf16 dir,
  // so overriding only CLM_ENCODER_DIR still finds the real GGUF.
  const { status, json } = run(
    ["--backend", "clm", "--encoder-gguf", "/nonexistent-clm-encoder-for-test.gguf", "--state", "fix the failing tests", "--candidate", "fixed and reran tests"],
    { CLM_ENCODER_DIR: "/nonexistent-clm-encoder-for-test", CLM_ENCODER_GGUF: "/nonexistent-clm-encoder-for-test.gguf" },
  );
  assert.equal(status, 3);
  assert.equal(json?.error, "unverifiable");
});

test("fake-embedder wiring ranks candidates through the real CLM heads", { skip: !(hasVenv && hasCkpt) && "CLM checkpoint or venv missing on this machine" }, () => {
  const { status, json } = run([
    "--state", "Which planet is known as the Red Planet?",
    "--candidate", "Mars is known as the Red Planet",
    "--candidate", "Venus is Earth's twin planet",
    "--candidate", "Jupiter has a prominent red spot",
    "--fake-embedder",
  ]);
  assert.equal(status, 0, JSON.stringify(json));
  assert.equal(json.model, "Contrastive-LM/CLM-v0.1-8B");
  assert.match(json.embedder, /fake-bow/);
  assert.equal(json.ranked.length, 3);
  const sum = json.ranked.reduce((a, r) => a + r.prob, 0);
  assert.ok(Math.abs(sum - 1) < 0.02, `probabilities sum to ${sum}`);
  assert.deepEqual(json.ranked.map(r => r.rank), [1, 2, 3]);
});
