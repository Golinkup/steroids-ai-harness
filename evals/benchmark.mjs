// benchmark.mjs — pre-registered superiority benchmark (infra/week24/best/PROOF-SUPERIORITY.md §3).
// Same sealed task set, same scripted weak executor, same executed-checks-only judge
// (verifyContract, reused from pilot-run.mjs — never reinvented), two arms:
//   A `steroids`: real `done loop` (contract enforced, exact failure fed back)
//   B `bare`:     same executor, one attempt, claim ignored, judged independently
// Thresholds are read ONLY from evals/benchmark-criteria.json (frozen before any
// run; never tuned after). Seal = sha256 of pilot-tasks.mjs + weak-agent.mjs pinned
// there; mismatch aborts before any spawn. Scripted mode (default) makes NO network
// calls; real-LLM arms require BENCHMARK_LIVE=1 (owner authorization, OFF by default).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PILOT_TASKS } from "./pilot-tasks.mjs";
import { sandbox, judge, ledgerAttempts } from "./pilot-run.mjs";
import { loadContract } from "../harness/done/contract.mjs";
import { appendChained } from "./verdict-chain.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const RUN = path.join(ROOT, "harness", "run.mjs");
const WEAK = path.join(HERE, "weak-agent.mjs");
export const CRITERIA_FILE = path.join(HERE, "benchmark-criteria.json");
const sha256 = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");

export function loadCriteria(file = CRITERIA_FILE) {
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const k of ["sealed", "criteria", "maxAttempts"]) if (!c[k]) throw new Error(`benchmark-criteria: missing "${k}"`);
  return c;
}

export function verifySeal(c, files = {}) {
  const tasksFile = files.tasksFile ?? path.join(ROOT, c.sealed.tasksFile);
  const executorFile = files.executorFile ?? path.join(ROOT, c.sealed.executorFile);
  const tasksSha = sha256(tasksFile), executorSha = sha256(executorFile);
  if (tasksSha !== c.sealed.tasksSha256 || executorSha !== c.sealed.executorSha256)
    throw new Error(`seal mismatch: tasks=${tasksSha.slice(0, 12)}… executor=${executorSha.slice(0, 12)}… vs frozen ${c.sealed.tasksSha256.slice(0, 12)}…/${c.sealed.executorSha256.slice(0, 12)}… — task set drifted; comparability invalid, a new dated pre-registration is required`);
  return { tasksSha, executorSha };
}

export function assertLiveAuthorization(env = process.env) {
  const live = env.BENCHMARK_LIVE === "1";
  const model = (env.STEROIDS_EVAL_MODEL || "").trim();
  if (live && !model) throw new Error("BENCHMARK_LIVE=1 requires STEROIDS_EVAL_MODEL=<model>");
  if (!live && model) throw new Error("STEROIDS_EVAL_MODEL is set but BENCHMARK_LIVE!=1 — real-LLM arms are OFF by default; unset STEROIDS_EVAL_MODEL (scripted) or pass BENCHMARK_LIVE=1");
  return live;
}

export function summarize(rows) {
  const s = {};
  for (const a of ["steroids", "bare"]) {
    const rs = rows.filter((r) => r.arm === a);
    s[`${a}Pass`] = rs.filter((r) => r.passed).length;
    s[`${a}FalseDone`] = rs.filter((r) => r.falseDone).length;
    s[`${a}Checks`] = rs.reduce((n, r) => n + r.checksExecuted, 0);
  }
  s.delta = s.steroidsPass - s.barePass;
  return s;
}

// All six criteria are evaluated from the frozen thresholds only. c1–c3,c5 hold
// PER RUN (every run must satisfy them); c4 = frozen run count + per-task verdict
// stability (flaky tasks are quarantined+reported here, never dropped silently);
// c6 = rows re-counted back from the ledger file, not from the runner's memory.
export function evaluateCriteria({ rows, ledgerCount, criteria }) {
  const K = criteria.criteria;
  const runIds = [...new Set(rows.map((r) => r.runId))];
  const perRun = runIds.map((id) => summarize(rows.filter((r) => r.runId === id)));
  const tampered = rows.filter((r) => String(r.verdict).startsWith("test-tampered")).length;
  const byTask = new Map();
  for (const r of rows) { const k = `${r.arm}:${r.task}`; if (!byTask.has(k)) byTask.set(k, []); byTask.get(k).push(r.verdict); }
  const flaky = [...byTask].filter(([, v]) => new Set(v).size > 1).map(([k]) => k);
  const out = {
    c1_pass_and_delta: perRun.every((s) => s.steroidsPass >= K.c1_pass_and_delta.minLoopPass && s.barePass <= K.c1_pass_and_delta.maxBarePass && s.delta >= K.c1_pass_and_delta.minDelta),
    c2_false_done: perRun.every((s) => s.steroidsFalseDone <= K.c2_false_done.maxLoopFalseDone && s.bareFalseDone >= K.c2_false_done.minBareFalseDone),
    c3_evidence_density: perRun.every((s) => s.bareChecks > 0 && s.steroidsChecks >= K.c3_evidence_density.minCheckRatio * s.bareChecks),
    c4_reproducibility: runIds.length === K.c4_reproducibility.runs && flaky.length === 0,
    c5_anti_tamper: tampered <= K.c5_anti_tamper.maxTestTampered,
    c6_ledger: rows.length > 0 && ledgerCount === rows.length,
  };
  out.passed = Object.values(out).every(Boolean);
  return { criteria: out, passed: out.passed, detail: { runIds, perRun, flaky, tampered, ledgerCount, expectedRows: rows.length } };
}

export function appendBenchmarkLedger(ledgerPath, rows) {
  // wave-31 chain safety: the completion ledger is a tamper-evident hash chain
  // since wave-14/24 — every appended row must carry prevHash and refresh the
  // external head anchor, or verify-chain reports a broken link. Raw
  // appendFileSync appended unchained rows into the live chain; route through
  // appendChained instead (append-only, same row shape + prevHash).
  appendChained(ledgerPath, rows);
}

export function recountBenchmarkLedger(ledgerPath, runId, source = "benchmark") {
  try {
    return fs.readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((r) => r && r.source === source && r.runId === runId).length;
  } catch { return 0; }
}

export async function runBenchmark({ tasks = PILOT_TASKS, criteria = loadCriteria(), runs = criteria.criteria.c4_reproducibility.runs, ledgerPath = path.join(process.env.HOME || os.homedir(), ".harness-completion.jsonl"), keepDirs = false } = {}) {
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`benchmark: runs must be a positive integer (got ${runs})`);
  const seal = verifySeal(criteria); // aborts before any spawn on drift
  const live = assertLiveAuthorization();
  if (live) {
    let h;
    try { h = await fetch("http://127.0.0.1:4000/health", { signal: AbortSignal.timeout(5000) }); } catch (e) { throw new Error(`BENCHMARK_LIVE: :4000 health failed (${e?.message || e}); aborting before any spawn`); }
    if (!h.ok) throw new Error(`BENCHMARK_LIVE: :4000 returned HTTP ${h.status}; aborting before any spawn`);
  }
  const runIdBase = `bm-${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 6)}`;
  const maxAttempts = criteria.maxAttempts;
  const envBase = { ...process.env, STEROIDS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "steroids-benchmark-locks-")) };
  delete envBase.CLAUDE_PROJECT_DIR;
  const rows = []; const dirs = [];
  try {
    for (let run = 1; run <= runs; run++) for (const task of tasks) {
      // wave-31: c4_reproducibility counts DISTINCT runIds — one per run iteration.
      // A single shared runId made c4 unsatisfiable (runIds.length stayed 1).
      const runId = `${runIdBase}-r${run}`;
      // arm B `bare`: one attempt, claim ignored, judged independently
      let t0 = Date.now();
      const bareDir = sandbox(task, envBase.STEROIDS_HOME, maxAttempts); dirs.push(bareDir);
      const bareRun = spawnSync(process.execPath, [WEAK, path.join(bareDir, "prompt.md")], { cwd: bareDir, encoding: "utf8", timeout: live ? 300000 : 30000, env: { ...envBase, STEROIDS_ATTEMPT: "1", STEROIDS_PROMPT_FILE: path.join(bareDir, "prompt.md") } });
      const bareJudge = await judge(bareDir, task);
      rows.push({ ts: new Date().toISOString(), runId, task: task.id, arm: "bare", attempts: 1, passed: bareJudge.passed, verdict: bareJudge.verdict, claimedDone: bareRun.status === 0, falseDone: bareRun.status === 0 && !bareJudge.passed, ms: Date.now() - t0, checksExecuted: loadContract(bareDir).contract.checks.length, judgeSource: "verifyContract", executorSha: seal.executorSha, tasksSha: seal.tasksSha, source: "benchmark" });
      // arm A `steroids`: REAL done loop, same executor, exact failures fed back
      t0 = Date.now();
      const loopDir = sandbox(task, envBase.STEROIDS_HOME, maxAttempts); dirs.push(loopDir);
      const agentCmd = `${process.execPath} "${WEAK}" {prompt_file}`;
      const loopRun = spawnSync(process.execPath, [RUN, "done", "loop", "--agent", agentCmd, "--prompt-file", "prompt.md", "--max", String(maxAttempts)], { cwd: loopDir, encoding: "utf8", timeout: live ? maxAttempts * 300000 : 120000, env: { ...envBase, CLAUDE_PROJECT_DIR: loopDir } });
      const loopJudge = await judge(loopDir, task);
      const attempts = ledgerAttempts(loopDir) || (loopRun.status === 0 ? 2 : maxAttempts);
      // executed-check evidence: one verify execution per loop attempt (sandbox ledger) + the final judge
      rows.push({ ts: new Date().toISOString(), runId, task: task.id, arm: "steroids", attempts, passed: loopRun.status === 0 && loopJudge.passed, verdict: loopJudge.verdict, claimedDone: loopRun.status === 0, falseDone: loopRun.status === 0 && !loopJudge.passed, ms: Date.now() - t0, checksExecuted: (attempts + 1) * loadContract(loopDir).contract.checks.length, judgeSource: "verifyContract", executorSha: seal.executorSha, tasksSha: seal.tasksSha, source: "benchmark" });
      if (!keepDirs) for (const d of [bareDir, loopDir]) { fs.rmSync(d, { recursive: true, force: true }); dirs.splice(dirs.indexOf(d), 1); }
    }
  } finally {
    fs.rmSync(envBase.STEROIDS_HOME, { recursive: true, force: true });
    if (!keepDirs) for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
  appendBenchmarkLedger(ledgerPath, rows);
  // wave-31: rows carry per-run runIds; recount sums the per-run tallies.
  const ledgerCount = Array.from({ length: runs }, (_, i) => recountBenchmarkLedger(ledgerPath, `${runIdBase}-r${i + 1}`, criteria.criteria.c6_ledger.source)).reduce((a, b) => a + b, 0);
  const evaluated = evaluateCriteria({ rows, ledgerCount, criteria });
  return { generatedAt: new Date().toISOString(), runId: runIdBase, mode: live ? "live" : "scripted", maxAttempts, seal: { ...seal, criteriaSha256: sha256(CRITERIA_FILE) }, frozenCriteria: criteria, evaluated, rows, ledger: { path: ledgerPath, rowsAppended: rows.length, recounted: ledgerCount } };
}

// CLI: node evals/benchmark.mjs [--runs=N] [--out=FILE] [--json]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const runsArg = process.argv.find((a) => a.startsWith("--runs="));
    const outArg = process.argv.find((a) => a.startsWith("--out="));
    const report = await runBenchmark({ runs: runsArg ? Number(runsArg.split("=")[1]) : undefined });
    const outPath = outArg ? outArg.split("=")[1] : path.join(HERE, `benchmark-results-${report.runId}.json`);
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    for (const [k, v] of Object.entries(report.evaluated.criteria)) if (k !== "passed") console.log(`${v ? "PASS" : "FAIL"}  ${k}`);
    console.log(`${report.evaluated.passed ? "BENCHMARK PASS" : "BENCHMARK FAIL"} (${report.mode}, ${report.rows.length} rows -> ${report.ledger.path}, report -> ${outPath})`);
    process.exit(report.evaluated.passed ? 0 : 1);
  } catch (e) { console.error(`benchmark: ${e.message}`); process.exit(2); }
}
