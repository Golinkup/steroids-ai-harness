// bench-verify.test.mjs — P6: verify overhead benchmark (command < 50 ms,
// http < 100 ms). Pure threshold/markdown checks plus a real hermetic run
// against a loopback HTTP server and shell command (no external network,
// Docker or npm publish). Also guards the recorded BENCHMARKS.md table.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const {
  THRESHOLDS,
  BENCHMARK_SCHEMA,
  median,
  evaluateOverhead,
  runBenchmarks,
  renderBenchmarksMarkdown,
} = await import("../scripts/bench-verify.mjs");

test("thresholds: command < 50 ms and http < 100 ms (strict boundary)", () => {
  assert.equal(THRESHOLDS.command, 50);
  assert.equal(THRESHOLDS.http, 100);
  assert.equal(evaluateOverhead("command", 49.99).pass, true);
  assert.equal(evaluateOverhead("command", 50).pass, false);
  assert.equal(evaluateOverhead("http", 99.99).pass, true);
  assert.equal(evaluateOverhead("http", 100).pass, false);
  assert.equal(evaluateOverhead("command", NaN).pass, false);
  assert.equal(evaluateOverhead("command", -1).pass, false);
});

test("median: odd, even, unsorted, and empty", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([10, 2, 4, 8]), 6);
  assert.ok(Number.isNaN(median([])));
});

test("renderBenchmarksMarkdown: table rows carry target and PASS/FAIL", () => {
  const report = {
    schema: BENCHMARK_SCHEMA,
    generatedAt: "2026-12-24T00:00:00.000Z",
    node: "v22.0.0",
    platform: "linux x64",
    iterations: 7,
    pass: false,
    results: {
      command: { type: "command", baselineMs: 30.5, verifyMs: 33.25, overheadMs: 2.75, targetMs: 50, pass: true },
      http: { type: "http", baselineMs: 1.5, verifyMs: 102.5, overheadMs: 101, targetMs: 100, pass: false },
    },
  };
  const md = renderBenchmarksMarkdown(report);
  assert.match(md, /# Benchmarks/);
  assert.match(md, /scripts\/bench-verify\.mjs/);
  assert.match(md, /command overhead < 50 ms/);
  assert.match(md, /http overhead < 100 ms/);
  assert.match(md, /^\| command \| 30\.50 \| 33\.25 \| 2\.75 \| < 50 ms \| PASS \|$/m);
  assert.match(md, /^\| http \| 1\.50 \| 102\.50 \| 101\.00 \| < 100 ms \| FAIL \|$/m);
  assert.match(md, /Overall: \*\*FAIL\*\*/);
});

test("runBenchmarks: measures real command + loopback http verify overhead under targets", async () => {
  const report = await runBenchmarks({ iterations: 3 });
  assert.equal(report.schema, BENCHMARK_SCHEMA);
  assert.equal(report.iterations, 3);
  assert.equal(report.results.command.type, "command");
  assert.equal(report.results.http.type, "http");
  for (const [type, target] of [["command", 50], ["http", 100]]) {
    const r = report.results[type];
    assert.equal(r.type, type);
    assert.equal(r.targetMs, target);
    assert.ok(Number.isFinite(r.baselineMs) && r.baselineMs >= 0, `${type} baselineMs`);
    assert.ok(Number.isFinite(r.verifyMs) && r.verifyMs >= 0, `${type} verifyMs`);
    assert.ok(Number.isFinite(r.overheadMs) && r.overheadMs >= 0, `${type} overheadMs`);
    assert.equal(r.pass, r.overheadMs < target, `${type} pass matches threshold`);
    assert.equal(r.samples.baseline.length, 3);
    assert.equal(r.samples.verify.length, 3);
    assert.ok(r.overheadMs < target, `${type} overhead ${r.overheadMs}ms must be under ${target}ms: ${JSON.stringify(r)}`);
  }
  assert.equal(report.pass, true);
});

test("BENCHMARKS.md records measured command/http overheads under their targets", () => {
  const md = fs.readFileSync(path.join(ROOT, "BENCHMARKS.md"), "utf8");
  assert.match(md, /scripts\/bench-verify\.mjs/);
  assert.match(md, /command overhead < 50 ms/);
  assert.match(md, /http overhead < 100 ms/);
  const cmd = md.match(/^\| command \| ([\d.]+) \| ([\d.]+) \| ([\d.]+) \| < 50 ms \| PASS \|$/m);
  const http = md.match(/^\| http \| ([\d.]+) \| ([\d.]+) \| ([\d.]+) \| < 100 ms \| PASS \|$/m);
  assert.ok(cmd, "BENCHMARKS.md must contain a recorded command row");
  assert.ok(http, "BENCHMARKS.md must contain a recorded http row");
  assert.ok(Number(cmd[1]) > 0 && Number(cmd[2]) > 0, "command timings must be measured");
  assert.ok(Number(http[1]) > 0 && Number(http[2]) > 0, "http timings must be measured");
  assert.ok(Number(cmd[3]) < 50, `recorded command overhead ${cmd[3]}ms must be < 50ms`);
  assert.ok(Number(http[3]) < 100, `recorded http overhead ${http[3]}ms must be < 100ms`);
  assert.match(md, /Overall: \*\*PASS\*\*/);
});
