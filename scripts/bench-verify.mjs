// bench-verify.mjs — ROADMAP P6: per-check-type overhead of the done verifier.
//
// The verifier (harness/done/verify.mjs) runs on every Stop hook, so what it
// adds ON TOP of each check's own work decides how fast an agent's
// verify-feedback loop feels. This bench measures exactly that delta:
//
//   command / json : verifier time − direct spawnSync of the same command
//   http           : verifier time − direct fetch of the same URL
//
// Both sides run under identical conditions: same machine, same env (the
// bench reuses the verifier's own exported checkEnv), median of N iterations
// after one discarded warmup. The http fixture server is started by the bench
// itself on an ephemeral 127.0.0.1 port, so no fixture check ever pays server
// startup — that is server cost, not verifier overhead, and nothing here
// touches the network beyond loopback.
//
// Usage:
//   node scripts/bench-verify.mjs              human-readable table
//   node scripts/bench-verify.mjs --json       structured table (machine)
//   node scripts/bench-verify.mjs --iters=9    more iterations
//
// Exit 0 only when every fixture check passed. Target overruns are reported
// (within_target: false), not failed: absolute ms are machine-dependent and
// are recorded in BENCHMARKS.md, while evals/bench-verify.test.mjs asserts
// structure, ordering and a generous upper bound instead. Zero dependencies.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { verifyContract, checkEnv } from "../harness/done/verify.mjs";

// ROADMAP P6 targets: command < 50ms overhead, http < 100ms. json shares the
// command spawn path, so it carries the same target as command.
const TARGETS = { command: 50, http: 100, json: 50 };

const JSON_DOC = JSON.stringify({ ok: true, n: 42 });
// Both fixtures pay the same node startup, so the command↔json overhead delta
// is the verifier's json work (parse + path assertion), not a different command.
const COMMAND_RUN = `node -e ${JSON.stringify(`process.stdout.write('bench')`)}`;
const JSON_RUN = `node -e ${JSON.stringify(`console.log('${JSON_DOC}')`)}`;

const args = process.argv.slice(2);
const jsonOut = args.includes("--json");
const iters = Math.max(1, Number(args.find((a) => a.startsWith("--iters="))?.split("=")[1]) || 5);

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const r1 = (x) => Math.round(x * 10) / 10;
const now = () => performance.now();

/** Direct baseline: the check's own work with none of the verifier around it,
 *  spawned with the same options runCommand uses (shell, cwd, env). */
function directCommand(run, root) {
  const t0 = now();
  spawnSync(run, { shell: true, cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env: checkEnv() });
  return now() - t0;
}
async function directHttp(url) {
  const t0 = now();
  const res = await fetch(url);
  await res.text();
  return now() - t0;
}

function printTable(report) {
  console.log(`done-verifier overhead — node ${report.node} (${report.platform}), ${report.iterations} iterations, median of run vs direct baseline`);
  console.log();
  const head = ["type", "status", "run ms", "direct ms", "overhead ms", "target ms", "within target"];
  const rows = report.rows.map((r) => [r.type, r.status, String(r.run_ms_median), String(r.direct_ms_median), String(r.overhead_ms_median), String(r.target_overhead_ms), r.within_target ? "yes" : "NO"]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  console.log(line(head));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of rows) console.log(line(row));
  console.log();
  console.log(report.all_passed ? "all fixture checks passed" : "WARNING: a fixture check did not pass — the timings above are not meaningful");
  console.log("overhead = verifier time − the check's own work (direct spawn/fetch baseline). Recorded in BENCHMARKS.md.");
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "st-bench-verify-"));
const server = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON_DOC);
});
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/health`;
  // Fixed fixture set, stable order — tests assert this exact shape.
  const fixtures = [
    { type: "command", check: { id: "bench-command", type: "command", run: COMMAND_RUN, timeout_s: 30 }, direct: () => directCommand(COMMAND_RUN, root) },
    { type: "http", check: { id: "bench-http", type: "http", url, assert: { status: 200, body_contains: '"ok"' }, timeout_s: 30 }, direct: () => directHttp(url) },
    { type: "json", check: { id: "bench-json", type: "json", run: JSON_RUN, expect: { path: "ok", equals: true }, timeout_s: 30 }, direct: () => directCommand(JSON_RUN, root) },
  ];
  const rows = [];
  for (const f of fixtures) {
    const contract = { checks: [f.check] };
    await verifyContract(contract, root); // warmup: the first run pays page-cache and first-fetch costs
    const runMs = []; const directMs = []; let status = "fail";
    for (let i = 0; i < iters; i++) {
      const report = await verifyContract(contract, root);
      status = report.results[0].status;
      runMs.push(report.results[0].ms);
      directMs.push(await f.direct());
    }
    const runMed = median(runMs);
    const directMed = median(directMs);
    rows.push({
      type: f.type,
      status,
      run_ms_median: r1(runMed),
      direct_ms_median: r1(directMed),
      overhead_ms_median: r1(runMed - directMed),
      target_overhead_ms: TARGETS[f.type],
      within_target: runMed - directMed <= TARGETS[f.type],
    });
  }
  const allPassed = rows.every((r) => r.status === "pass");
  const report = {
    benchmark: "done-verify-overhead",
    generated_at: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    iterations: iters,
    all_passed: allPassed,
    rows,
  };
  if (jsonOut) console.log(JSON.stringify(report, null, 2));
  else printTable(report);
  process.exitCode = allPassed ? 0 : 1;
} finally {
  server.closeAllConnections?.();
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
}