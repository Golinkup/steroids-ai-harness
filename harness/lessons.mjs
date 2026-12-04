// lessons.mjs — read the ledgers back and turn them into injected rules.
//
// Harness² (google-research/harness2) keeps a persistent "improvement harness":
// adopted edits plus evidence-backed lessons that guide the next task. We have
// no rollouts and no editor model, but we already write three ledgers and never
// read them. This is the smallest honest version of that idea: mine what
// actually failed, cite the counts, cap the output, and inject it at `context`.
//
// Rule inherited from the paper: a lesson is only a lesson if evidence backs it.
// Every line below carries runs/fails or a measured score delta. No prose that
// nothing in the ledgers supports.

import { existsSync, readFileSync } from "node:fs";

export const MAX_LESSONS = 3;
/** Only recent evidence guides the next task; a year-old failure is history. */
export const DEFAULT_WINDOW_DAYS = 30;
/** One failed run is an anecdote, not a lesson; three is a pattern. */
export const MIN_TASK_RUNS = 3;
// The ledger also records eval-suite cases (212 rows each, deliberately failing).
// Those are the harness testing itself, not work that went wrong — counting them
// buries the one real signal (autonomous-loop) under fixtures.
export const FIXTURE_TASK = /^(harness-eval|eval-|deepeval-|rate-|fixture)/i;

const inWindow = (ts, days) => {
  const t = Date.parse(String(ts ?? ""));
  if (!Number.isFinite(t)) return true; // undated rows are not silently dropped
  return Date.now() - t <= Math.max(1, Number(days) || DEFAULT_WINDOW_DAYS) * 86400000;
};

/** Parse a jsonl ledger, skipping blank, malformed and non-object lines. */
export function readJsonl(file) {
  if (!file || !existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      // Arrays parse as objects but are not ledger rows; keep them out.
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row);
    } catch {
      /* one bad line must not hide the rest of the ledger */
    }
  }
  return rows;
}

const day = (ts) => (typeof ts === "string" && ts ? ts.slice(0, 10) : "undated");

/**
 * Per-suite pass/fail from harness-ratings.jsonl.
 * Rows look like { ts, taskId, score, suites: [{ suite, pass, fail, score }] }.
 * A suite with zero runs is noise, not a lesson, so it is dropped.
 */
export function mineSuites(ratings = [], { days = DEFAULT_WINDOW_DAYS } = {}) {
  const bySuite = new Map();
  for (const row of ratings) {
    if (!Array.isArray(row?.suites) || !inWindow(row.ts, days)) continue;
    for (const suite of row.suites) {
      const name = suite?.suite;
      if (typeof name !== "string" || !name) continue;
      const pass = Number(suite.pass) || 0;
      const fail = Number(suite.fail) || 0;
      if (pass + fail === 0) continue;
      const prev = bySuite.get(name) ?? { name, runs: 0, fails: 0, pass: 0, last: "" };
      prev.runs += 1;
      prev.pass += pass;
      prev.fails += fail;
      if (String(row.ts ?? "") > prev.last) prev.last = String(row.ts ?? "");
      bySuite.set(name, prev);
    }
  }
  return [...bySuite.values()]
    .map((s) => ({ ...s, failRate: s.fails / Math.max(1, s.pass + s.fails) }))
    .sort((a, b) => b.failRate - a.failRate || b.fails - a.fails);
}

/**
 * Per-task completion history from .harness-completion.jsonl.
 * Rows look like { ts, taskId, score, threshold, complete, decision }.
 * A task that has never failed teaches nothing; keep only those that did.
 */
export function mineTasks(ledger = [], { days = DEFAULT_WINDOW_DAYS, exclude = FIXTURE_TASK } = {}) {
  const byTask = new Map();
  for (const row of ledger) {
    const id = typeof row?.taskId === "string" ? row.taskId : null;
    if (!id || exclude.test(id) || !Number.isFinite(Number(row?.score))) continue;
    if (!inWindow(row.ts, days)) continue;
    const prev = byTask.get(id) ?? { id, runs: 0, fails: 0, best: 0, last: "" };
    prev.runs += 1;
    const score = Number(row.score);
    if (score > prev.best) prev.best = score;
    if (row.complete === false || row.decision === "continue") prev.fails += 1;
    if (String(row.ts ?? "") > prev.last) prev.last = String(row.ts ?? "");
    byTask.set(id, prev);
  }
  return [...byTask.values()]
    .filter((t) => t.fails > 0)
    .map((t) => ({ ...t, failRate: t.fails / Math.max(1, t.runs) }))
    .sort((a, b) => b.fails - a.fails || b.failRate - a.failRate);
}

const short = (cmd, max = 60) => {
  const flat = String(cmd ?? "").replace(/[\r\n]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Mine every ledger into at most `max` one-line lessons, most damning first.
 * Weights are deliberately simple: how often it failed, then how recently.
 * Returns [{ kind, text, evidence }] — never throws on a missing ledger.
 */
export function buildLessons({ ratings = [], ledger = [], probes = [], max = MAX_LESSONS, days = DEFAULT_WINDOW_DAYS } = {}) {
  const candidates = [];

  for (const claim of probes) {
    if (!claim?.winner || claim.winner === "tie") continue;
    const a = Number(claim.a?.score);
    const b = Number(claim.b?.score);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) continue;
    const win = claim.winner === "a" ? claim.a : claim.b;
    const lose = claim.winner === "a" ? claim.b : claim.a;
    candidates.push({
      kind: "probe",
      weight: 1.05,
      evidence: { runs: 2, fails: 1, last: claim.ts },
      text: `PROBE ${claim.name ?? "unnamed"}: \`${short(win.cmd)}\` beat \`${short(lose.cmd)}\` (${a} vs ${b}) — reuse the winner.`,
    });
  }

  for (const suite of mineSuites(ratings, { days })) {
    candidates.push({
      kind: "suite",
      weight: suite.failRate,
      evidence: suite,
      text: `SUITE ${suite.name}: failed in ${suite.fails} check(s) across ${suite.runs} rating run(s), last ${day(suite.last)} — fix this before claiming done.`,
    });
  }

  for (const task of mineTasks(ledger, { days }).filter((t) => t.runs >= MIN_TASK_RUNS)) {
    candidates.push({
      kind: "task",
      // Raw failure count, not rate: 183 failures of 437 is the strongest
      // evidence in the ledger, while 1-of-1 would otherwise outrank it.
      weight: task.fails,
      evidence: task,
      text: `TASK ${task.id}: ${task.fails} below-gate run(s) of ${task.runs}, best ${task.best}/100 — rerun the gate instead of reporting from memory.`,
    });
  }

  return candidates
    .sort((a, b) => b.weight - a.weight)
    .slice(0, Math.max(0, Number(max) || MAX_LESSONS))
    .map(({ kind, text, evidence }) => ({ kind, text, evidence }));
}

/** Inject-ready block, or null when the ledgers have nothing to say. */
export function renderLessons(lessons) {
  if (!Array.isArray(lessons) || lessons.length === 0) return null;
  return [
    "HARNESS LESSONS (mined from your own ledgers — counts, not vibes):",
    ...lessons.map((l) => `- ${l.text}`),
    "Full history: node ~/.steroids/harness/run.mjs lessons",
  ].join("\n");
}
