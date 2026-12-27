#!/usr/bin/env node
// bench-verify.mjs — P6: measure the overhead of `done verify` per check type
// against the recorded targets (command < 50 ms, http < 100 ms).
//
//   node scripts/bench-verify.mjs [--iterations N] [--json]
//        [--write BENCHMARKS.md] [--out BENCHMARKS.md]
//
// Method (hermetic, local only — no external network, Docker or npm publish):
//   baselineMs = median wall time to do the check's action directly
//                (shell-spawn the same command / fetch the same loopback URL)
//   verifyMs   = median wall time for verifyContract() with one passing check
//   overheadMs = verifyMs - baselineMs (clamped at 0)
// One warm-up run precedes N timed samples; the cache inside the temp project
// is warm just like a re-run of `done verify`. Exit 0 when every target is met.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { verifyContract } from "../harness/done/verify.mjs";
import { shellQuote } from "../harness/done/hook.mjs";

export const BENCHMARK_SCHEMA = "steroids.bench-verify.v1";
export const THRESHOLDS = Object.freeze({ command: 50, http: 100 });

export function median(values = []) {
  const nums = values.filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (!nums.length) return NaN;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** Threshold verdict for one check type (strict `<` target). */
export function evaluateOverhead(type, overheadMs, thresholds = THRESHOLDS) {
  const targetMs = thresholds[type];
  const value = Number(overheadMs);
  return {
    type,
    overheadMs: value,
    targetMs,
    pass: Number.isFinite(targetMs) && Number.isFinite(value) && value >= 0 && value < targetMs,
  };
}

const roundSamples = (arr) => arr.map(round2);

function commandForBenchmark() {
  return `${shellQuote(process.execPath)} -e ${shellQuote("process.exit(0)")}`;
}

function runCommandBaseline(root, cmd) {
  const r = spawnSync(cmd, { shell: true, cwd: root, encoding: "utf8", timeout: 5000 });
  if (r.error || r.status !== 0) {
    throw new Error(`command baseline failed: ${r.error?.message ?? `exit ${r.status}`}`);
  }
}

async function runHttpBaseline(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  const body = await res.text();
  if (!res.ok || !body.includes("ok")) throw new Error(`http baseline failed: HTTP ${res.status}`);
}

async function startLoopbackServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/health`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function assertCheckPassed(report, id, kind) {
  const r = (report.results || []).find((x) => x.id === id);
  if (!r || r.status !== "pass") {
    throw new Error(`${kind} benchmark check did not pass: ${JSON.stringify(r ?? report.verdict)}`);
  }
}

async function measureCommand(root, iterations) {
  const cmd = commandForBenchmark();
  const contract = {
    checks: [{ id: "bench-command", type: "command", run: cmd, expect: { exit: 0 }, timeout_s: 5 }],
  };
  runCommandBaseline(root, cmd);
  assertCheckPassed(await verifyContract(contract, root), "bench-command", "command");
  const baselines = [];
  const verifies = [];
  for (let i = 0; i < iterations; i++) {
    let t0 = performance.now();
    runCommandBaseline(root, cmd);
    baselines.push(performance.now() - t0);
    t0 = performance.now();
    const report = await verifyContract(contract, root);
    verifies.push(performance.now() - t0);
    assertCheckPassed(report, "bench-command", "command");
  }
  return finishMeasurement("command", baselines, verifies, iterations);
}

async function measureHttp(root, iterations) {
  const { url, close } = await startLoopbackServer();
  try {
    const contract = {
      checks: [{
        id: "bench-http",
        type: "http",
        url,
        assert: { status: 200, body_contains: "ok" },
        timeout_s: 5,
      }],
    };
    await runHttpBaseline(url);
    assertCheckPassed(await verifyContract(contract, root), "bench-http", "http");
    const baselines = [];
    const verifies = [];
    for (let i = 0; i < iterations; i++) {
      let t0 = performance.now();
      await runHttpBaseline(url);
      baselines.push(performance.now() - t0);
      t0 = performance.now();
      const report = await verifyContract(contract, root);
      verifies.push(performance.now() - t0);
      assertCheckPassed(report, "bench-http", "http");
    }
    return finishMeasurement("http", baselines, verifies, iterations);
  } finally {
    await close();
  }
}

function finishMeasurement(type, baselines, verifies, iterations) {
  const baselineRaw = median(baselines);
  const verifyRaw = median(verifies);
  const overheadRaw = Math.max(0, verifyRaw - baselineRaw);
  const verdict = evaluateOverhead(type, round2(overheadRaw));
  return {
    type,
    iterations,
    baselineMs: round2(baselineRaw),
    verifyMs: round2(verifyRaw),
    overheadMs: verdict.overheadMs,
    targetMs: verdict.targetMs,
    pass: verdict.pass,
    samples: {
      baseline: roundSamples(baselines),
      verify: roundSamples(verifies),
    },
  };
}

/** Run command + http overhead benchmarks in a private temp project. */
export async function runBenchmarks({ iterations = 7 } = {}) {
  const n = Math.max(1, Math.min(100, Math.trunc(Number(iterations)) || 7));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-bench-"));
  try {
    const startedAt = new Date().toISOString();
    const command = await measureCommand(root, n);
    const httpResult = await measureHttp(root, n);
    const results = { command, http: httpResult };
    return {
      schema: BENCHMARK_SCHEMA,
      generatedAt: new Date().toISOString(),
      startedAt,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      iterations: n,
      method: "median(verifyContract for one passing check) - median(direct action); one warm-up, warm cache, local loopback HTTP only",
      thresholds: { ...THRESHOLDS },
      results,
      pass: Object.values(results).every((r) => r.pass),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const fmt = (n) => Number(n).toFixed(2);

/** Render the BENCHMARKS.md body for a report. */
export function renderBenchmarksMarkdown(report) {
  const rows = Object.values(report.results || {}).map((r) => (
    `| ${r.type} | ${fmt(r.baselineMs)} | ${fmt(r.verifyMs)} | ${fmt(r.overheadMs)} | < ${r.targetMs} ms | ${r.pass ? "PASS" : "FAIL"} |`
  ));
  return [
    "# Benchmarks",
    "",
    "Verify overhead for `done verify`, measured by",
    "[`scripts/bench-verify.mjs`](scripts/bench-verify.mjs) — zero dependencies, hermetic",
    "(local loopback HTTP only; no external network, Docker or npm publish).",
    "",
    `- Measured: ${report.generatedAt}`,
    `- Node: ${report.node}`,
    `- Platform: ${report.platform}`,
    `- Iterations: ${report.iterations} timed samples per row (one warm-up run first, median reported)`,
    "- Targets: command overhead < 50 ms · http overhead < 100 ms",
    "",
    "Overhead is the median wall time for `verifyContract()` with one passing",
    "check minus the median time to run the same action directly (spawn the same",
    "shell command; fetch the same loopback URL). The temp project's verify",
    "cache is warm, matching a re-run of `done verify`.",
    "",
    "| Check type | Baseline (ms) | Verify (ms) | Overhead (ms) | Target | Result |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
    ...rows,
    "",
    `Overall: **${report.pass ? "PASS" : "FAIL"}**`,
    "",
    "Reproduce:",
    "",
    "```bash",
    `node scripts/bench-verify.mjs --iterations ${report.iterations} --write BENCHMARKS.md`,
    "```",
    "",
  ].join("\n");
}

function parseArgs(argv) {
  const opts = { iterations: 7, json: false, write: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--iterations" || a.startsWith("--iterations=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error("--iterations must be an integer 1-100");
      opts.iterations = n;
    } else if (a === "--write" || a.startsWith("--write=") || a === "--out" || a.startsWith("--out=")) {
      const key = a.startsWith("--out") ? "--out" : "--write";
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      if (!v) throw new Error(`${key} needs a file path`);
      opts.write = v;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return opts;
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); }
  catch (e) {
    console.error(`bench-verify: ${e.message}`);
    return 64;
  }
  if (opts.help) {
    console.log("usage: node scripts/bench-verify.mjs [--iterations N] [--json] [--write BENCHMARKS.md]");
    return 0;
  }
  try {
    const report = await runBenchmarks({ iterations: opts.iterations });
    const markdown = renderBenchmarksMarkdown(report);
    if (opts.write) {
      const out = path.resolve(opts.write);
      fs.writeFileSync(out, markdown);
    }
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else console.log(markdown);
    return report.pass ? 0 : 1;
  } catch (e) {
    console.error(`bench-verify: ${e?.message ?? e}`);
    return 1;
  }
}

const invokedDirectly = (() => {
  try { return process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url; }
  catch { return false; }
})();

if (invokedDirectly) process.exit(await main());
