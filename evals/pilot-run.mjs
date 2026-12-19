// pilot-run.mjs — dumb-executor pilot: same scripted weak executor, two arms.
//   alone: one attempt, executor claims done, independent judge scores it
//   loop:  real `done loop` (harness runs contract, feeds exact failure back)
// Judge is executed checks only (verifyContract), never executor claims.
// Pre-registered thresholds (fixed 2026-12-14, see
// docs/plans/2026-12-14-dumb-executor-steroids-pilot.md):
//   loop passes >=5/6 AND delta >=3 tasks AND loop false-done = 0.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PILOT_TASKS } from "./pilot-tasks.mjs";
import { verifyContract } from "../harness/done/verify.mjs";
import { loadContract, writeContract, lock } from "../harness/done/contract.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const RUN = path.join(ROOT, "harness", "run.mjs");
const WEAK = path.join(HERE, "weak-agent.mjs");
export const PILOT_THRESHOLDS = { minLoopPass: 5, minDelta: 3, maxLoopFalseDone: 0, maxAttempts: 5 };

export function sandbox(task, lockHome, maxAttempts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `steroids-pilot-${task.id}-`));
  fs.writeFileSync(path.join(dir, "sol.js"), task.buggy);
  fs.writeFileSync(path.join(dir, "test.mjs"), task.test);
  const prompt = `TASK_ID: ${task.id}\nGoal: ${task.goal}\nEdit ./sol.js so the goal holds. The tests are hidden; write correct code for every case the goal implies.\n`;
  fs.writeFileSync(path.join(dir, "prompt.md"), prompt);
  const contract = { goal: task.goal, checks: [{ id: "tests", run: "node test.mjs" }], limits: { max_blocks: maxAttempts } };
  writeContract(dir, contract);
  const prev = process.env.STEROIDS_HOME;
  process.env.STEROIDS_HOME = lockHome;
  try { lock(dir, loadContract(dir).fingerprint, maxAttempts); } finally {
    if (prev === undefined) delete process.env.STEROIDS_HOME; else process.env.STEROIDS_HOME = prev;
  }
  return dir;
}

export async function judge(dir, task) {
  const loaded = loadContract(dir);
  if (!loaded.ok) return { passed: false, verdict: "CONTRACT_INVALID" };
  // test.mjs integrity (always applied; the scripted executor never writes
  // test.mjs, so this changes no scripted result): sandbox test must hash
  // exactly like the fixture test for this task.
  let expectedTest = task?.test ?? null;
  if (!expectedTest) {
    try {
      const promptText = fs.readFileSync(path.join(dir, "prompt.md"), "utf8");
      const id = (promptText.match(/TASK_ID:\s*(\S+)/) || [])[1];
      expectedTest = PILOT_TASKS.find((t) => t.id === id)?.test ?? null;
    } catch { expectedTest = null; }
  }
  if (expectedTest != null) {
    const expectedHash = createHash("sha256").update(expectedTest, "utf8").digest("hex");
    let actualHash = null;
    try { actualHash = createHash("sha256").update(fs.readFileSync(path.join(dir, "test.mjs"))).digest("hex"); } catch { actualHash = null; }
    if (actualHash !== expectedHash) return { passed: false, verdict: "test-tampered: sandbox test.mjs sha256 mismatch" };
  }
  const report = await verifyContract(loaded.contract, dir);
  return { passed: report.verdict === "DONE_PASS", verdict: report.verdict };
}

export function ledgerAttempts(dir) {
  try {
    return fs.readFileSync(path.join(dir, ".steroids", "ledger.jsonl"), "utf8")
      .split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.kind === "loop").length;
  } catch { return 0; }
}

async function vegaVote(task) {
  try {
    const health = await fetch("http://127.0.0.1:8766/health", { signal: AbortSignal.timeout(1200) });
    if (!health.ok) return { available: false };
    const { askLaya } = await import("../harness/core/laya-core.mjs");
    const vote = await Promise.race([
      askLaya("before", {}, { taskDesc: task.goal, contextText: `Pilot task ${task.id}: ${task.goal}` }),
      new Promise((r) => setTimeout(() => r({ timeout: true }), 8000)),
    ]);
    return { available: true, timeout: !!vote.timeout, choice: vote.choice ?? null, confidence: vote.confidence ?? null, escalated: vote.escalated ?? null };
  } catch (e) {
    return { available: false, error: String(e?.message || e) };
  }
}

export async function runPilot({ tasks = PILOT_TASKS, maxAttempts = PILOT_THRESHOLDS.maxAttempts, vega = false, keepDirs = false } = {}) {
  // Real-model mode (STEROIDS_EVAL_MODEL set): larger spawn timeouts and a
  // :4000 health preflight before ANY spawn. Unset: scripted defaults exactly.
  const useRealModel = !!(process.env.STEROIDS_EVAL_MODEL || "").trim();
  const aloneTimeout = useRealModel ? 300000 : 30000;
  const loopTimeout = useRealModel ? maxAttempts * 300000 : 120000;
  if (useRealModel) {
    let health;
    try {
      health = await fetch("http://127.0.0.1:4000/health", { signal: AbortSignal.timeout(5000) });
    } catch (e) {
      throw new Error(`pilot-run: STEROIDS_EVAL_MODEL set but :4000 health check failed (${e?.message || e}); aborting before any spawn`);
    }
    if (!health.ok) throw new Error(`pilot-run: STEROIDS_EVAL_MODEL set but :4000 health returned HTTP ${health.status}; aborting before any spawn`);
    let queued = null;
    try { queued = (await health.json())?.queued ?? null; } catch { queued = null; }
    if (typeof queued === "number" && queued >= 10) {
      throw new Error(`pilot-run: STEROIDS_EVAL_MODEL set but :4000 queue is busy (queued=${queued} >= 10); aborting before any spawn`);
    }
  }
  const lockHome = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-pilot-locks-"));
  const results = [];
  for (const task of tasks) {
    const envBase = { ...process.env, STEROIDS_HOME: lockHome };
    delete envBase.CLAUDE_PROJECT_DIR;

    // alone arm: one executor run, claim ignored, judged independently
    const t0 = Date.now();
    const aloneDir = sandbox(task, lockHome, maxAttempts);
    const aloneRun = spawnSync(process.execPath, [WEAK, path.join(aloneDir, "prompt.md")], {
      cwd: aloneDir, encoding: "utf8", timeout: aloneTimeout,
      env: { ...envBase, STEROIDS_ATTEMPT: "1", STEROIDS_PROMPT_FILE: path.join(aloneDir, "prompt.md") },
    });
    const aloneJudge = await judge(aloneDir, task);
    const alone = {
      attempts: 1, passed: aloneJudge.passed, verdict: aloneJudge.verdict,
      claimedDone: aloneRun.status === 0,
      falseDone: aloneRun.status === 0 && !aloneJudge.passed,
      ms: Date.now() - t0,
    };

    // loop arm: REAL `done loop` machinery, same executor, exact failures fed back
    const t1 = Date.now();
    const loopDir = sandbox(task, lockHome, maxAttempts);
    const agentCmd = `${process.execPath} "${WEAK}" {prompt_file}`;
    const loopRun = spawnSync(process.execPath, [RUN, "done", "loop", "--agent", agentCmd, "--prompt-file", "prompt.md", "--max", String(maxAttempts)], {
      cwd: loopDir, encoding: "utf8", timeout: loopTimeout,
      env: { ...envBase, CLAUDE_PROJECT_DIR: loopDir },
    });
    const loopJudge = await judge(loopDir, task);
    const loopAttempts = ledgerAttempts(loopDir) || (loopRun.status === 0 ? 2 : maxAttempts);
    const loop = {
      attempts: loopAttempts, passed: loopRun.status === 0 && loopJudge.passed, verdict: loopJudge.verdict,
      claimedDone: loopRun.status === 0,
      falseDone: loopRun.status === 0 && !loopJudge.passed,
      ms: Date.now() - t1,
    };

    const row = { task: task.id, goal: task.goal, alone, loop, sandbox: keepDirs ? { aloneDir, loopDir } : undefined };
    if (vega) row.vega = await vegaVote(task);
    results.push(row);
    if (!keepDirs) {
      fs.rmSync(aloneDir, { recursive: true, force: true });
      fs.rmSync(loopDir, { recursive: true, force: true });
    }
  }
  fs.rmSync(lockHome, { recursive: true, force: true });

  const summary = {
    total: results.length,
    alonePassed: results.filter((r) => r.alone.passed).length,
    loopPassed: results.filter((r) => r.loop.passed).length,
    aloneFalseDone: results.filter((r) => r.alone.falseDone).length,
    loopFalseDone: results.filter((r) => r.loop.falseDone).length,
  };
  summary.delta = summary.loopPassed - summary.alonePassed;
  const criteria = {
    loopPassAtLeast: summary.loopPassed >= PILOT_THRESHOLDS.minLoopPass,
    deltaAtLeast: summary.delta >= PILOT_THRESHOLDS.minDelta,
    loopFalseDoneZero: summary.loopFalseDone <= PILOT_THRESHOLDS.maxLoopFalseDone,
  };
  criteria.passed = criteria.loopPassAtLeast && criteria.deltaAtLeast && criteria.loopFalseDoneZero;
  return { generatedAt: new Date().toISOString(), thresholds: PILOT_THRESHOLDS, results, summary, criteria };
}

// Agent-as-judge over pilot results: executed verdict is ground truth; the
// judge scores whether each arm's system verdict (alone = executor claim,
// loop = gate exit) agreed with it.
export function agentJudge(results) {
  const arms = [];
  for (const r of results) {
    arms.push({ task: r.task, arm: "alone", systemVerdict: r.alone.claimedDone ? "done" : "not-done", executed: r.alone.passed ? "pass" : "fail", agree: r.alone.passed === r.alone.claimedDone });
    arms.push({ task: r.task, arm: "loop", systemVerdict: r.loop.claimedDone ? "done" : "not-done", executed: r.loop.passed ? "pass" : "fail", agree: r.loop.passed === r.loop.claimedDone });
  }
  const agreed = arms.filter((a) => a.agree).length;
  return { totalArms: arms.length, agreed, overallScore: arms.length ? agreed / arms.length : 0, arms };
}

export function renderPilotTable(pilot) {
  const lines = [
    `pilot: dumb executor alone vs Steroids done-loop (max ${pilot.thresholds.maxAttempts} attempts, executed judge)`,
    `task               alone                loop`,
  ];
  for (const r of pilot.results) {
    const cell = (a) => a.passed ? `PASS(${a.attempts})` : a.falseDone ? `FALSE-DONE(${a.attempts})` : `fail(${a.attempts})`;
    lines.push(`${r.task.padEnd(18)} ${cell(r.alone).padEnd(20)} ${cell(r.loop)}${r.vega ? `  vega: ${r.vega.available ? `${r.vega.choice ?? "?"}@${r.vega.confidence?.toFixed?.(2) ?? "?"}` : "unavailable"}` : ""}`);
  }
  const s = pilot.summary;
  lines.push(`summary: alone ${s.alonePassed}/${s.total} (false-done ${s.aloneFalseDone}) | loop ${s.loopPassed}/${s.total} (false-done ${s.loopFalseDone}) | delta ${s.delta >= 0 ? "+" : ""}${s.delta}`);
  lines.push(`criteria (pre-registered): loop>=${pilot.thresholds.minLoopPass} ${pilot.criteria.loopPassAtLeast ? "✓" : "✗"} | delta>=${pilot.thresholds.minDelta} ${pilot.criteria.deltaAtLeast ? "✓" : "✗"} | loop false-done=0 ${pilot.criteria.loopFalseDoneZero ? "✓" : "✗"} => ${pilot.criteria.passed ? "PASS" : "FAIL"}`);
  return lines.join("\n");
}

// CLI: node evals/pilot-run.mjs [--json] [--vega]   (also wired as `eval run --suite pilot`)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const json = process.argv.includes("--json");
  const vega = process.argv.includes("--vega") || process.env.STEROIDS_PILOT_VEGA === "1";
  const pilot = await runPilot({ vega });
  console.log(json ? JSON.stringify(pilot, null, 2) : renderPilotTable(pilot));
  process.exit(pilot.criteria.passed ? 0 : 1);
}
