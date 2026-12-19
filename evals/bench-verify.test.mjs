// bench-verify.test.mjs — acceptance for scripts/bench-verify.mjs (ROADMAP P6).
// Runs the real bench once (--json, reduced iterations) and asserts the
// structured table: every check type ran and passed, the row shape and order
// are stable, and overhead stays under a GENEROUS upper bound. Absolute ms
// are machine-dependent and never asserted tightly — BENCHMARKS.md records
// the measured numbers; this test only keeps the bench honest about shape,
// ordering and order-of-magnitude. Zero dependencies.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BENCH = path.join(ROOT, "scripts", "bench-verify.mjs");

const proc = spawnSync(process.execPath, [BENCH, "--json", "--iters=3"], {
  encoding: "utf8", cwd: ROOT, timeout: 120_000,
});
let report = null;
try { report = JSON.parse(proc.stdout); } catch { /* asserted below */ }

test("bench exits 0 and prints a parseable JSON table", () => {
  assert.equal(proc.status, 0, `bench exited ${proc.status}\nstdout: ${String(proc.stdout).slice(0, 400)}\nstderr: ${String(proc.stderr).slice(0, 400)}`);
  assert.ok(report, `stdout is not valid JSON: ${String(proc.stdout).slice(0, 400)}`);
  assert.equal(report.all_passed, true, "every fixture check must pass, or the timings are meaningless");
});

test("bench runs all check types in a stable order with a complete row shape", () => {
  assert.ok(report, "the bench did not print a JSON report");
  assert.deepEqual(report.rows.map((r) => r.type), ["command", "http", "json"], "fixture order is part of the bench's contract");
  for (const row of report.rows) {
    for (const field of ["run_ms_median", "direct_ms_median", "overhead_ms_median", "target_overhead_ms"]) {
      assert.equal(typeof row[field], "number", `${row.type}.${field} must be a number`);
      assert.ok(Number.isFinite(row[field]), `${row.type}.${field} must be finite`);
    }
    assert.equal(row.status, "pass", `${row.type} fixture check must pass`);
    assert.equal(typeof row.within_target, "boolean", `${row.type}.within_target must be a boolean`);
  }
});

test("overhead stays under a generous upper bound (no flaky absolute-time asserts)", () => {
  assert.ok(report, "the bench did not print a JSON report");
  for (const row of report.rows) {
    // Generous by design: the ROADMAP targets are 50ms (command/json) and
    // 100ms (http) overhead. Allow 10x headroom so a loaded CI box never
    // false-fails, while a real regression (the verifier doing seconds of
    // work per check) still trips. The verifier times with Date.now() and
    // the baseline with performance.now(), so small negative overheads are
    // measurement noise, not a bug — anything below -50ms would be one.
    assert.ok(row.overhead_ms_median <= 500, `${row.type}: overhead ${row.overhead_ms_median}ms exceeds the generous 500ms bound`);
    assert.ok(row.run_ms_median <= 5000, `${row.type}: run ${row.run_ms_median}ms exceeds the generous 5000ms bound`);
    assert.ok(row.overhead_ms_median >= -50, `${row.type}: overhead ${row.overhead_ms_median}ms is below the measurement-noise floor`);
  }
});

test("bench adds no new dependencies (node: builtins and repo files only)", () => {
  const src = fs.readFileSync(BENCH, "utf8");
  const pattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const bare = [];
  for (const m of src.matchAll(pattern)) {
    const spec = m[1] ?? m[2];
    if (!spec.startsWith(".") && !spec.startsWith("/") && !isBuiltin(spec)) bare.push(spec);
  }
  assert.deepEqual(bare, [], "bench-verify.mjs imports bare specifiers — zero new deps");
});