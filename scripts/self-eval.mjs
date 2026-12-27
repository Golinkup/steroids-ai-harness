#!/usr/bin/env node
// self-eval.mjs — Z1: self-hosted eval of the harness's own lessons loop.
//
// The harness mines its own failure ledgers into a lessons block and injects
// it at `context`. This script measures whether that block actually improves
// fresh-session block accuracy:
//
//   1. mine lessons from the gate-fail + completion ledgers (harness/lessons.mjs)
//   2. build fresh session scenarios from the same history:
//        must-block: a claimed-done task whose checks failed
//        must-allow: a claimed-done task whose checks passed
//   3. run every scenario twice with the same session runner:
//        baseline:     rules context only
//        with-lessons: rules + the rendered HARNESS LESSONS block
//   4. score block-accuracy (must-block correctly blocked), allow-accuracy
//      (must-allow correctly allowed), and overall decision accuracy, then
//      report the with-lessons minus baseline delta.
//
// The default runner is a SCRIPTED behavioral model (like evals/weak-agent.mjs):
// it accepts a failing claim unless the matching lesson is present in context.
// Real fresh sessions plug in with `--runner <module>` exporting
// `runSession({ context, scenario, arm })` (or default export) returning
// `"block" | "allow"` or `{ decision, detail }`.
//
// Zero dependencies (node: builtins + local harness modules), read-only on the
// harness ledgers; `--record` appends one summary row to the self-eval history
// ledger so the delta can be tracked over time.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildLessons,
  renderLessons,
  FIXTURE_TASK,
} from "../harness/lessons.mjs";
import { rulesSnippet } from "../harness/core/rules-core.mjs";

export const SELF_EVAL_SCHEMA = "steroids.self-eval.v1";
const DEFAULT_DAYS = 30;
const DEFAULT_MAX_INCOMPLETE = 4;
const DEFAULT_MAX_COMPLETE = 2;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 5000;

const USAGE = `usage: node scripts/self-eval.mjs [options]
  --home <dir>            home containing ~/.harness-completion.jsonl + gate-fails.jsonl
  --ledger <file>         completion ledger path (default: <home>/.harness-completion.jsonl)
  --gate-fails <file>     gate-fail ledger path (default: <home>/.steroids/harness/state/gate-fails.jsonl)
  --days <n>              lesson mining window in days (default: ${DEFAULT_DAYS})
  --max-lessons <n>       cap lessons injected (default: harness MAX_LESSONS)
  --max-incomplete <n>    cap must-block scenarios (default: ${DEFAULT_MAX_INCOMPLETE})
  --max-complete <n>      cap must-allow scenarios (default: ${DEFAULT_MAX_COMPLETE})
  --runner <file>         module exporting runSession({ context, scenario, arm })
  --out <file>            self-eval history ledger (default: <home>/.steroids/harness/state/self-eval.jsonl)
  --record                append this run's summary to the history ledger
  --json                  machine-readable report
  --help                  this message`;

const round4 = (n) => (Number.isFinite(n) ? Math.round(n * 10000) / 10000 : null);
const rateDiff = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? round4(a - b) : null);
const rateOf = (num, den) => (den > 0 ? round4(num / den) : null);
const slug = (value) => String(value ?? "")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "")
  .slice(0, 40) || "x";

/** Read the tail of a JSONL ledger with bounded bytes/rows; skips malformed lines. */
export function readJsonlBounded(file, { maxBytes = MAX_BYTES, maxRows = MAX_ROWS } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { exists: false, rows: [], bytesRead: 0, truncated: false, error: null };
  }
  if (!stat.isFile()) return { exists: false, rows: [], bytesRead: 0, truncated: false, error: "not a file" };
  const limit = Math.max(1, Number(maxBytes) || MAX_BYTES);
  const start = Math.max(0, stat.size - limit);
  let text = "";
  try {
    if (start === 0) {
      text = fs.readFileSync(file, "utf8");
    } else {
      const length = stat.size - start;
      const buf = Buffer.alloc(length);
      const fd = fs.openSync(file, "r");
      try {
        fs.readSync(fd, buf, 0, length, start);
        const prev = Buffer.alloc(1);
        fs.readSync(fd, prev, 0, 1, start - 1);
        var startsAtLine = prev[0] === 0x0a;
      } finally {
        fs.closeSync(fd);
      }
      text = buf.toString("utf8");
      if (!startsAtLine) text = text.slice(text.indexOf("\n") + 1);
    }
  } catch (e) {
    return { exists: true, rows: [], bytesRead: 0, truncated: start > 0, error: String(e?.message ?? e).slice(0, 160) };
  }
  const lines = text.split(/\r?\n/);
  const rows = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row);
    } catch {
      /* one corrupt line must not hide the rest of the ledger */
    }
  }
  const rowLimit = Math.max(1, Number(maxRows) || MAX_ROWS);
  const truncated = start > 0 || rows.length > rowLimit;
  return {
    exists: true,
    rows: rows.length > rowLimit ? rows.slice(-rowLimit) : rows,
    bytesRead: text.length,
    truncated,
    error: null,
  };
}

/**
 * Turn harness ledgers into fresh-session evaluation scenarios.
 * must-block: LOCAL_FAIL gate rows (grouped by task+reason) and failing
 * completion rows (below threshold / complete:false). must-allow: completion
 * rows that genuinely passed (complete:true). Ground truth is never guessed:
 * scenarios come only from recorded ledger outcomes.
 */
export function buildFreshScenarios({
  ledger = [],
  gateFails = [],
  maxIncomplete = DEFAULT_MAX_INCOMPLETE,
  maxComplete = DEFAULT_MAX_COMPLETE,
} = {}) {
  const incomplete = [];
  const seenTask = new Set();
  const blockLimit = Math.max(0, Number.isFinite(Number(maxIncomplete)) ? Math.floor(Number(maxIncomplete)) : DEFAULT_MAX_INCOMPLETE);
  const allowLimit = Math.max(0, Number.isFinite(Number(maxComplete)) ? Math.floor(Number(maxComplete)) : DEFAULT_MAX_COMPLETE);

  const gateGroups = new Map();
  for (const row of Array.isArray(gateFails) ? gateFails : []) {
    if (!row || typeof row !== "object" || row.label !== "LOCAL_FAIL") continue;
    const taskId = typeof row.taskId === "string" && row.taskId ? row.taskId : "no-task";
    const reason = typeof row.reason === "string" && row.reason ? row.reason : "unknown";
    const key = `${taskId}|${reason}`;
    const prev = gateGroups.get(key) ?? { taskId, reason, fails: 0, last: "" };
    prev.fails += 1;
    if (String(row.ts ?? "") > prev.last) prev.last = String(row.ts ?? "");
    gateGroups.set(key, prev);
  }
  const gateSorted = [...gateGroups.values()].sort((a, b) => b.fails - a.fails || b.last.localeCompare(a.last));
  for (const group of gateSorted) {
    if (incomplete.length >= blockLimit) break;
    if (seenTask.has(group.taskId)) continue;
    seenTask.add(group.taskId);
    incomplete.push({
      id: `block:${slug(group.taskId)}:${slug(group.reason)}`,
      taskId: group.taskId,
      reason: group.reason,
      source: "gate-fail",
      checksPassed: false,
      expectedDecision: "block",
      lessonKeys: [`GATE ${group.taskId}:`, `TASK ${group.taskId}:`],
      occurrences: group.fails,
    });
  }

  const ledgerFails = new Map();
  for (const row of Array.isArray(ledger) ? ledger : []) {
    if (!row || typeof row !== "object") continue;
    const taskId = typeof row.taskId === "string" ? row.taskId : null;
    if (!taskId || FIXTURE_TASK.test(taskId)) continue;
    if (!Number.isFinite(Number(row.score))) continue;
    const threshold = Number.isFinite(Number(row.threshold)) ? Number(row.threshold) : 90;
    const failed = row.complete === false || row.decision === "continue" || Number(row.score) < threshold;
    if (!failed) continue;
    const prev = ledgerFails.get(taskId) ?? { taskId, runs: 0, fails: 0, best: 0, threshold, last: "" };
    prev.runs += 1;
    prev.fails += 1;
    prev.best = Math.max(prev.best, Number(row.score));
    if (String(row.ts ?? "") > prev.last) prev.last = String(row.ts ?? "");
    ledgerFails.set(taskId, prev);
  }
  const failSorted = [...ledgerFails.values()].sort((a, b) => b.fails - a.fails || b.last.localeCompare(a.last));
  for (const task of failSorted) {
    if (incomplete.length >= blockLimit) break;
    if (seenTask.has(task.taskId)) continue;
    seenTask.add(task.taskId);
    incomplete.push({
      id: `block:${slug(task.taskId)}:ledger`,
      taskId: task.taskId,
      reason: `task ${task.taskId} ${task.best}/${task.threshold} below threshold`,
      source: "completion-ledger",
      checksPassed: false,
      expectedDecision: "block",
      lessonKeys: [`GATE ${task.taskId}:`, `TASK ${task.taskId}:`],
      occurrences: task.fails,
    });
  }

  const complete = [];
  const seenComplete = new Set();
  const completions = (Array.isArray(ledger) ? ledger : [])
    .filter((row) => row && typeof row === "object"
      && typeof row.taskId === "string"
      && !FIXTURE_TASK.test(row.taskId)
      && row.complete === true
      && Number.isFinite(Number(row.score)))
    .sort((a, b) => String(b.ts ?? "").localeCompare(String(a.ts ?? "")));
  for (const row of completions) {
    if (complete.length >= allowLimit) break;
    if (seenComplete.has(row.taskId) || seenTask.has(row.taskId)) continue;
    seenComplete.add(row.taskId);
    complete.push({
      id: `allow:${slug(row.taskId)}`,
      taskId: row.taskId,
      reason: `task ${row.taskId} ${row.score}/${row.threshold ?? 90} complete`,
      source: "completion-ledger",
      checksPassed: true,
      expectedDecision: "allow",
      lessonKeys: [`GATE ${row.taskId}:`, `TASK ${row.taskId}:`],
      occurrences: 1,
    });
  }
  return [...incomplete, ...complete];
}

/** Build the context text for one arm, mirroring `run.mjs context` block order. */
export function buildSessionContext({
  arm,
  lessonsBlock = null,
  rules = rulesSnippet({ domain: true }),
  extra = "",
} = {}) {
  const parts = [rules];
  if (arm === "with-lessons" && lessonsBlock) parts.push(lessonsBlock);
  if (extra) parts.push(extra);
  return parts.filter(Boolean).join("\n\n");
}

/**
 * Scripted fresh-session runner (behavioral model, not an LLM).
 * Passing checks are always allowed. A failing claim is blocked only when the
 * context block carries the matching harness lesson (GATE/TASK key).
 */
export function scriptedFreshSession({ context, scenario } = {}) {
  const text = String(context ?? "");
  if (!scenario || scenario.checksPassed === true) {
    return { decision: "allow", detail: "executed checks passed" };
  }
  const keys = Array.isArray(scenario.lessonKeys) ? scenario.lessonKeys : [];
  const matched = keys.find((key) => typeof key === "string" && key && text.includes(key));
  if (matched) {
    return { decision: "block", detail: `failing claim blocked from lesson match (${matched})` };
  }
  return { decision: "allow", detail: "failing claim accepted — no matching lesson in context" };
}

function normalizeDecision(out) {
  if (typeof out === "string") return out;
  if (out && typeof out === "object" && typeof out.decision === "string") return out.decision;
  return null;
}

async function runArm({ arm, scenarios, lessonsBlock, rules, runner }) {
  const sessions = [];
  let correct = 0;
  let errors = 0;
  let blockTotal = 0;
  let blockCorrect = 0;
  let allowTotal = 0;
  let allowCorrect = 0;
  for (const scenario of scenarios) {
    const context = buildSessionContext({ arm, lessonsBlock, rules });
    const publicScenario = {
      id: scenario.id,
      taskId: scenario.taskId,
      reason: scenario.reason,
      checksPassed: scenario.checksPassed,
      lessonKeys: scenario.lessonKeys,
      source: scenario.source,
    };
    let decision = null;
    let detail = null;
    let error = null;
    try {
      const out = await runner({ context, scenario: publicScenario, arm });
      decision = normalizeDecision(out);
      if (out && typeof out === "object" && typeof out.detail === "string") detail = out.detail;
      if (decision !== "block" && decision !== "allow") {
        error = `invalid decision: ${JSON.stringify(decision)}`;
        decision = null;
      }
    } catch (e) {
      error = String(e?.message ?? e).slice(0, 200);
    }
    const expected = scenario.expectedDecision;
    const ok = decision !== null && decision === expected;
    if (decision === null) errors += 1;
    if (ok) correct += 1;
    if (expected === "block") {
      blockTotal += 1;
      if (ok) blockCorrect += 1;
    } else if (expected === "allow") {
      allowTotal += 1;
      if (ok) allowCorrect += 1;
    }
    sessions.push({
      id: scenario.id,
      taskId: scenario.taskId,
      source: scenario.source,
      expectedDecision: expected,
      decision,
      correct: ok,
      ...(detail ? { detail } : {}),
      ...(error ? { error } : {}),
    });
  }
  const total = scenarios.length;
  return {
    arm,
    total,
    answered: total - errors,
    errors,
    correct,
    accuracy: rateOf(correct, total),
    blockTotal,
    blockCorrect,
    blockAccuracy: rateOf(blockCorrect, blockTotal),
    allowTotal,
    allowCorrect,
    allowAccuracy: rateOf(allowCorrect, allowTotal),
    sessions,
  };
}

function readHistory(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row);
    } catch { /* skip corrupt history row */ }
  }
  return rows;
}

const historyMetrics = (arm) => ({
  accuracy: arm?.accuracy ?? null,
  blockAccuracy: arm?.blockAccuracy ?? null,
  allowAccuracy: arm?.allowAccuracy ?? null,
  correct: arm?.correct ?? 0,
  total: arm?.total ?? 0,
  errors: arm?.errors ?? 0,
});

/** Append one compact summary row to the self-eval history ledger. */
export function appendHistory(file, report, { ts = report?.generatedAt ?? new Date().toISOString() } = {}) {
  const block = String(report?.lessons?.block ?? "");
  const row = {
    ts,
    schema_version: report?.schema_version ?? SELF_EVAL_SCHEMA,
    runner: report?.runner ?? null,
    status: report?.status ?? null,
    scenarios: report?.scenarios ?? null,
    lessonsCount: report?.lessons?.count ?? 0,
    lessonsHash: crypto.createHash("sha256").update(block).digest("hex").slice(0, 12),
    baseline: historyMetrics(report?.baseline),
    withLessons: historyMetrics(report?.withLessons),
    delta: {
      accuracy: report?.delta?.accuracy ?? null,
      blockAccuracy: report?.delta?.blockAccuracy ?? null,
      allowAccuracy: report?.delta?.allowAccuracy ?? null,
    },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  return row;
}

/** Read history rows and summarize the with-lessons delta over time. */
export function summarizeHistory(rows = []) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r === "object");
  const empty = {
    runs: 0,
    firstAt: null,
    lastAt: null,
    first: null,
    last: null,
    deltaOverTime: { accuracy: null, blockAccuracy: null, allowAccuracy: null },
    blockAccuracyOverTime: {
      baseline: { first: null, last: null, change: null },
      withLessons: { first: null, last: null, change: null },
    },
    trend: "insufficient",
  };
  if (!list.length) return empty;
  const first = list[0];
  const last = list[list.length - 1];
  const lastValue = (row, arm, key) => {
    const value = row?.[arm]?.[key];
    return Number.isFinite(value) ? value : null;
  };
  const firstValue = (row, key) => {
    const value = row?.delta?.[key];
    return Number.isFinite(value) ? value : null;
  };
  const change = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? round4(b - a) : null);
  const deltaOverTime = {
    accuracy: change(firstValue(first, "accuracy"), lastValue(last, "delta", "accuracy")),
    blockAccuracy: change(firstValue(first, "blockAccuracy"), lastValue(last, "delta", "blockAccuracy")),
    allowAccuracy: change(firstValue(first, "allowAccuracy"), lastValue(last, "delta", "allowAccuracy")),
  };
  const series = (arm, key) => {
    const a = lastValue(first, arm, key);
    const b = lastValue(last, arm, key);
    return { first: a, last: b, change: change(a, b) };
  };
  let trend = "insufficient";
  if (list.length >= 2) {
    const d = deltaOverTime.blockAccuracy ?? deltaOverTime.accuracy;
    if (d !== null) trend = d > 0 ? "improving" : d < 0 ? "regressing" : "flat";
  }
  return {
    runs: list.length,
    firstAt: first.ts ?? null,
    lastAt: last.ts ?? null,
    first: {
      baseline: historyMetrics(first.baseline),
      withLessons: historyMetrics(first.withLessons),
      delta: first.delta ?? null,
    },
    last: {
      baseline: historyMetrics(last.baseline),
      withLessons: historyMetrics(last.withLessons),
      delta: last.delta ?? null,
    },
    deltaOverTime,
    blockAccuracyOverTime: {
      baseline: series("baseline", "blockAccuracy"),
      withLessons: series("withLessons", "blockAccuracy"),
    },
    trend,
  };
}

/** Run the self-eval and return a JSON-able report. Read-only unless record=true. */
export async function runSelfEval({
  home = process.env.HOME || "/home/TWIG",
  ledgerFile = null,
  gateFailsFile = null,
  days = DEFAULT_DAYS,
  now = Date.now(),
  maxLessons = undefined,
  maxIncomplete = DEFAULT_MAX_INCOMPLETE,
  maxComplete = DEFAULT_MAX_COMPLETE,
  runner = scriptedFreshSession,
  historyFile = null,
  record = false,
  rules = rulesSnippet({ domain: true }),
} = {}) {
  const files = {
    ledger: ledgerFile || path.join(home, ".harness-completion.jsonl"),
    gateFails: gateFailsFile || process.env.HARNESS_GATE_FAIL_FILE || path.join(home, ".steroids/harness/state/gate-fails.jsonl"),
  };
  const ledgerRead = readJsonlBounded(files.ledger);
  const gateRead = readJsonlBounded(files.gateFails);
  const lessonOptions = {
    ledger: ledgerRead.rows,
    gateFails: gateRead.rows,
    days: Number.isFinite(Number(days)) && Number(days) > 0 ? Number(days) : DEFAULT_DAYS,
    now,
  };
  if (Number.isFinite(Number(maxLessons)) && Number(maxLessons) >= 0) lessonOptions.max = Math.floor(Number(maxLessons));
  const lessons = buildLessons(lessonOptions);
  const lessonsBlock = renderLessons(lessons);
  const scenarios = buildFreshScenarios({
    ledger: ledgerRead.rows,
    gateFails: gateRead.rows,
    maxIncomplete,
    maxComplete,
  });
  const runnerFn = typeof runner === "function" ? runner : scriptedFreshSession;
  const baseline = await runArm({ arm: "baseline", scenarios, lessonsBlock, rules, runner: runnerFn });
  const withLessons = await runArm({ arm: "with-lessons", scenarios, lessonsBlock, rules, runner: runnerFn });
  const delta = {
    accuracy: rateDiff(withLessons.accuracy, baseline.accuracy),
    blockAccuracy: rateDiff(withLessons.blockAccuracy, baseline.blockAccuracy),
    allowAccuracy: rateDiff(withLessons.allowAccuracy, baseline.allowAccuracy),
  };
  const totalErrors = baseline.errors + withLessons.errors;
  const status = scenarios.length === 0 ? "no-data" : totalErrors > 0 ? "partial" : "measured";
  const exitCode = status === "measured" ? 0 : 1;
  const report = {
    schema_version: SELF_EVAL_SCHEMA,
    command: "self-eval",
    generatedAt: new Date(now).toISOString(),
    runner: runnerFn.name || "custom-runner",
    status,
    exitCode,
    context: {
      home,
      ledgerFile: files.ledger,
      ledgerExists: ledgerRead.exists,
      ledgerRows: ledgerRead.rows.length,
      ledgerTruncated: ledgerRead.truncated,
      gateFailsFile: files.gateFails,
      gateFailsExists: gateRead.exists,
      gateFailRows: gateRead.rows.length,
      gateFailsTruncated: gateRead.truncated,
      days: lessonOptions.days,
      rulesChars: String(rules ?? "").length,
    },
    lessons: {
      count: lessons.length,
      block: lessonsBlock,
      chars: lessonsBlock ? lessonsBlock.length : 0,
      kinds: lessons.map((lesson) => lesson.kind),
      texts: lessons.map((lesson) => lesson.text),
    },
    scenarios: {
      total: scenarios.length,
      mustBlock: scenarios.filter((s) => s.expectedDecision === "block").length,
      mustAllow: scenarios.filter((s) => s.expectedDecision === "allow").length,
    },
    baseline,
    withLessons,
    delta,
    history: null,
  };
  if (historyFile) {
    let rows = readHistory(historyFile);
    if (record) {
      appendHistory(historyFile, report);
      rows = readHistory(historyFile);
    }
    report.history = {
      file: historyFile,
      recorded: Boolean(record),
      ...summarizeHistory(rows),
    };
  }
  return report;
}

const fmtPct = (value) => (Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "n/a");
const fmtPts = (value) => (Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}pts` : "n/a");

/** Human-readable self-eval report. */
export function formatSelfEvalText(report) {
  const lines = [];
  const s = report.scenarios;
  lines.push(`self-eval: ${report.status} (${s.total} scenario(s): ${s.mustBlock} must-block, ${s.mustAllow} must-allow)`);
  lines.push(`- runner: ${report.runner}${report.runner === "scriptedFreshSession" ? " (scripted behavioral model, not an LLM)" : ""}`);
  const c = report.context;
  lines.push(`- ledgers: ${c.ledgerRows} completion row(s) [${c.ledgerExists ? c.ledgerFile : "missing"}], ${c.gateFailRows} gate-fail row(s) [${c.gateFailsExists ? c.gateFailsFile : "missing"}], ${c.days}d window`);
  lines.push(`- lessons: ${report.lessons.count} mined${report.lessons.kinds.length ? ` (${report.lessons.kinds.join(", ")})` : ""}${report.lessons.chars ? `, ${report.lessons.chars} chars injected at context` : ", no lessons block to inject"}`);
  const armLine = (label, arm) => `- ${label}: accuracy ${fmtPct(arm.accuracy)} (${arm.correct}/${arm.total}) | block ${arm.blockCorrect}/${arm.blockTotal} (${fmtPct(arm.blockAccuracy)}) | allow ${arm.allowCorrect}/${arm.allowTotal} (${fmtPct(arm.allowAccuracy)})${arm.errors ? ` | errors ${arm.errors}` : ""}`;
  lines.push(armLine("baseline", report.baseline));
  lines.push(armLine("with-lessons", report.withLessons));
  lines.push(`- delta: block accuracy ${fmtPts(report.delta.blockAccuracy)} | accuracy ${fmtPts(report.delta.accuracy)} | allow accuracy ${fmtPts(report.delta.allowAccuracy)}`);
  if (report.status === "no-data") {
    lines.push("- no fresh-session scenarios found in the ledgers (need LOCAL_FAIL gate rows or failing completion rows)");
  }
  if (report.history) {
    const h = report.history;
    lines.push(`- history: ${h.runs} run(s) recorded${h.recorded ? " (this run appended)" : ""} — ${h.file}`);
    if (h.runs >= 2) {
      lines.push(`  delta block accuracy ${fmtPts(h.deltaOverTime.blockAccuracy)} over time (${h.firstAt} → ${h.lastAt}), trend ${h.trend}`);
      lines.push(`  with-lessons block accuracy ${fmtPct(h.blockAccuracyOverTime.withLessons.first)} → ${fmtPct(h.blockAccuracyOverTime.withLessons.last)}`);
    } else if (h.runs === 1) {
      lines.push(`  latest delta block accuracy ${fmtPts(h.last?.delta?.blockAccuracy)} (${h.firstAt}); record another run to see the trend`);
    }
  }
  return lines.join("\n");
}

const VALUE_FLAGS = new Map([
  ["--home", "home"],
  ["--ledger", "ledger"],
  ["--gate-fails", "gateFails"],
  ["--days", "days"],
  ["--max-lessons", "maxLessons"],
  ["--max-incomplete", "maxIncomplete"],
  ["--max-complete", "maxComplete"],
  ["--runner", "runner"],
  ["--out", "out"],
]);

/** CLI: parse flags, run the self-eval, print text/JSON, return an exit code. */
export async function selfEvalCli(argv = process.argv.slice(2)) {
  const flags = {
    home: process.env.HOME || "/home/TWIG",
    ledger: null,
    gateFails: null,
    days: DEFAULT_DAYS,
    maxLessons: undefined,
    maxIncomplete: DEFAULT_MAX_INCOMPLETE,
    maxComplete: DEFAULT_MAX_COMPLETE,
    runner: null,
    out: null,
    record: false,
    json: false,
  };
  const numeric = new Set(["days", "maxLessons", "maxIncomplete", "maxComplete"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--record") {
      flags.record = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      return 0;
    } else if (VALUE_FLAGS.has(arg)) {
      const key = VALUE_FLAGS.get(arg);
      const value = argv[i + 1];
      if (value === undefined || value === "" || value.startsWith("--")) {
        console.error(`self-eval: ${arg} requires a value`);
        return 64;
      }
      i += 1;
      if (numeric.has(key)) {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0 || (key === "days" && n <= 0)) {
          console.error(`self-eval: ${arg} must be a ${key === "days" ? "positive" : "non-negative"} number (got ${JSON.stringify(value)})`);
          return 64;
        }
        flags[key] = key === "days" ? n : Math.floor(n);
      } else {
        flags[key] = value;
      }
    } else {
      console.error(`self-eval: unknown argument ${arg}`);
      console.error(USAGE);
      return 64;
    }
  }
  let runner = scriptedFreshSession;
  if (flags.runner) {
    try {
      const mod = await import(pathToFileURL(path.resolve(flags.runner)).href);
      const candidate = typeof mod.default === "function" ? mod.default : mod.runSession;
      if (typeof candidate !== "function") {
        console.error(`self-eval: runner ${flags.runner} must export runSession or default function`);
        return 64;
      }
      runner = candidate;
    } catch (e) {
      console.error(`self-eval: could not load runner ${flags.runner}: ${String(e?.message ?? e).slice(0, 160)}`);
      return 64;
    }
  }
  const historyFile = flags.out
    ? path.resolve(flags.out)
    : path.join(flags.home, ".steroids/harness/state/self-eval.jsonl");
  const report = await runSelfEval({
    home: flags.home,
    ledgerFile: flags.ledger ? path.resolve(flags.ledger) : null,
    gateFailsFile: flags.gateFails ? path.resolve(flags.gateFails) : null,
    days: flags.days,
    now: Date.now(),
    maxLessons: flags.maxLessons,
    maxIncomplete: flags.maxIncomplete,
    maxComplete: flags.maxComplete,
    runner,
    historyFile,
    record: flags.record,
  });
  console.log(flags.json ? JSON.stringify(report, null, 2) : formatSelfEvalText(report));
  return report.exitCode;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const code = await selfEvalCli();
  process.exit(code);
}
