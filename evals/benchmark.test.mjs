// benchmark.test.mjs — hermetic benchmark regression. No network, no models:
// seal abort, frozen-criteria hash pin, criterion evaluation against synthetic
// rows, ledger row shape + recount, live-arm authorization gate, and one
// end-to-end SCRIPTED run proving the wiring (and that criteria still bite).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { loadCriteria, verifySeal, assertLiveAuthorization, evaluateCriteria, appendBenchmarkLedger, recountBenchmarkLedger, runBenchmark, CRITERIA_FILE } from "./benchmark.mjs";

// Hash pin: any edit to benchmark-criteria.json fails here. This is the freeze —
// thresholds may only change via a NEW dated pre-registration + a new pin here.
const CRITERIA_SHA256 = "39bc6f5a3e67736c98575569fdf623b63b1055aace0b3423dea859f2a0f62537";
const CRITERION_KEYS = ["c1_pass_and_delta", "c2_false_done", "c3_evidence_density", "c4_reproducibility", "c5_anti_tamper", "c6_ledger"];
const TASK_IDS = ["add", "clamp", "sum-array", "is-palindrome", "factorial", "count-words"];
const LEDGER_KEYS = ["ts", "runId", "task", "arm", "attempts", "passed", "verdict", "claimedDone", "falseDone", "ms", "checksExecuted", "judgeSource", "executorSha", "tasksSha", "source"].sort();
const row = (over) => ({ ts: "2026-12-18T00:00:00.000Z", runId: "r1", task: "add", arm: "bare", attempts: 1, passed: false, verdict: "DONE_FAIL", claimedDone: true, falseDone: true, ms: 1, checksExecuted: 1, judgeSource: "verifyContract", executorSha: "e", tasksSha: "t", source: "benchmark", ...over });

// Synthetic fixture mirroring the frozen baseline: loop 6/6 pass, bare 0/6 with
// 6 false-done, 3 vs 1 executed checks per task, 3 runs, deterministic verdicts.
function fixtureRows({ runs = 3, loopPasses = 6, bareFalseDone = 6, loopChecks = 3, bareChecks = 1, mutate } = {}) {
  const rows = [];
  for (let run = 1; run <= runs; run++) for (let i = 0; i < TASK_IDS.length; i++) {
    const ok = i < loopPasses;
    rows.push(row({ runId: `r${run}`, task: TASK_IDS[i], arm: "steroids", attempts: 2, passed: ok, verdict: ok ? "DONE_PASS" : "DONE_FAIL", falseDone: !ok, checksExecuted: loopChecks }));
    rows.push(row({ runId: `r${run}`, task: TASK_IDS[i], arm: "bare", falseDone: i < bareFalseDone, checksExecuted: bareChecks }));
  }
  if (mutate) mutate(rows);
  return rows;
}

test("criteria file is hash-pinned (frozen before any run)", () => {
  const actual = createHash("sha256").update(fs.readFileSync(CRITERIA_FILE)).digest("hex");
  assert.equal(actual, CRITERIA_SHA256, "benchmark-criteria.json changed — thresholds may only change via a new dated pre-registration");
});

test("seal: frozen pins match the live task/executor files; drift aborts", () => {
  const c = loadCriteria();
  assert.match(verifySeal(c).tasksSha, /^[0-9a-f]{64}$/);
  assert.throws(() => verifySeal({ ...c, sealed: { ...c.sealed, tasksSha256: "deadbeef" } }), /seal mismatch/);
  assert.throws(() => verifySeal({ ...c, sealed: { ...c.sealed, executorSha256: "deadbeef" } }), /seal mismatch/);
});

test("live gate: scripted by default; real-LLM arms need BENCHMARK_LIVE=1", () => {
  assert.equal(assertLiveAuthorization({}), false);
  assert.equal(assertLiveAuthorization({ BENCHMARK_LIVE: "0" }), false);
  assert.throws(() => assertLiveAuthorization({ STEROIDS_EVAL_MODEL: "m" }), /BENCHMARK_LIVE/);
  assert.throws(() => assertLiveAuthorization({ BENCHMARK_LIVE: "1" }), /STEROIDS_EVAL_MODEL/);
  assert.equal(assertLiveAuthorization({ BENCHMARK_LIVE: "1", STEROIDS_EVAL_MODEL: "m" }), true);
});

test("criteria: baseline fixture passes all six; each mutation fails exactly its criterion", () => {
  const c = loadCriteria();
  const base = evaluateCriteria({ rows: fixtureRows(), ledgerCount: 36, criteria: c });
  for (const k of CRITERION_KEYS) assert.equal(base.criteria[k], true, k);
  assert.equal(base.passed, true);
  const fails = (rows, ledgerCount, key) => {
    const ev = evaluateCriteria({ rows, ledgerCount, criteria: c });
    assert.equal(ev.criteria[key], false, `${key} must fail`);
    assert.equal(ev.passed, false);
  };
  fails(fixtureRows({ bareFalseDone: 2 }), 36, "c2_false_done");
  fails(fixtureRows({ loopChecks: 1 }), 36, "c3_evidence_density");
  fails(fixtureRows({ runs: 2 }), 24, "c4_reproducibility");
  const flakyMutate = (rows) => { rows[0].verdict = "DONE_UNVERIFIABLE"; };
  const flaky = evaluateCriteria({ rows: fixtureRows({ mutate: flakyMutate }), ledgerCount: 36, criteria: c });
  assert.equal(flaky.criteria.c4_reproducibility, false);
  assert.deepEqual(flaky.detail.flaky, ["steroids:add"], "flaky task quarantined + reported, never dropped silently");
  assert.equal(flaky.detail.expectedRows, 36);
  fails(fixtureRows({ mutate: (rows) => { rows[1].verdict = "test-tampered: sandbox test.mjs sha256 mismatch"; } }), 36, "c5_anti_tamper");
  fails(fixtureRows(), 35, "c6_ledger");
});

test("ledger rows: exact shape, source=benchmark, recount from disk", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "benchmark-ledger-"));
  try {
    const file = path.join(dir, "ledger.jsonl");
    appendBenchmarkLedger(file, fixtureRows().slice(0, 4));
    const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 4);
    // wave-31 chain safety: persisted rows additionally carry the chain link
    // prevHash (appendChained); in-memory report rows keep the exact base shape.
    for (const l of lines) { assert.deepEqual(Object.keys(l).sort(), [...LEDGER_KEYS, "prevHash"].sort()); assert.equal(l.source, "benchmark"); }
    assert.equal(recountBenchmarkLedger(file, "r1"), 4);
    assert.equal(recountBenchmarkLedger(file, "other-run"), 0);
    assert.equal(recountBenchmarkLedger(path.join(dir, "missing.jsonl"), "r1"), 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("end-to-end scripted (6 tasks, 1 run): wiring works; criteria still bite (c4 fails on run count)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "benchmark-e2e-"));
  try {
    const report = await runBenchmark({ runs: 1, ledgerPath: path.join(dir, "ledger.jsonl") });
    assert.equal(report.mode, "scripted");
    assert.equal(report.rows.length, 12);
    assert.ok(report.rows.filter((r) => r.arm === "steroids").every((r) => r.passed), "loop passes all 6 by executed checks");
    assert.ok(report.rows.filter((r) => r.arm === "bare").every((r) => r.falseDone), "bare false-dones all 6");
    const loop = report.rows.find((r) => r.arm === "steroids");
    const bare = report.rows.find((r) => r.arm === "bare");
    assert.ok(loop.checksExecuted >= 2 * bare.checksExecuted, "loop executes >=2x the checks");
    const ev = report.evaluated.criteria;
    for (const k of CRITERION_KEYS.filter((k) => k !== "c4_reproducibility")) assert.equal(ev[k], true, k);
    assert.equal(ev.c4_reproducibility, false, "1 run < frozen 3 — the criteria must not rubber-stamp");
    assert.equal(report.evaluated.passed, false);
    assert.equal(report.ledger.recounted, 12);
    for (const r of report.rows) assert.deepEqual(Object.keys(r).sort(), LEDGER_KEYS);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
