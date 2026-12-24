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

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Reflexion ledger: one row per gate run that closed on LOCAL_FAIL. */
export const GATE_FAIL_FILE = process.env.HARNESS_GATE_FAIL_FILE
  || path.join(process.env.HOME || "/home/TWIG", ".steroids/harness/state/gate-fails.jsonl");

/** LA6: Laya advisor check-ins (advice-vs-outcome pairs live here). */
export const LAYA_CHECKIN_FILE = process.env.LAYA_CHECKINS_FILE
  || path.join(process.env.HOME || "/home/TWIG", ".laya-checkins.jsonl");

/** Append one LOCAL_FAIL verdict. Evidence is never rewritten; never throws to the gate. */
export function recordGateFail(row, file = GATE_FAIL_FILE) {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), kind: "gate", label: "LOCAL_FAIL", ...row })}\n`);
  return file;
}

/** Group gate-fail rows by task+reason; the count is the lesson's evidence. */
export function mineGateFails(rows = [], { days = DEFAULT_WINDOW_DAYS } = {}) {
  const byKey = new Map();
  for (const row of rows) {
    if (row?.label !== "LOCAL_FAIL" || !inWindow(row.ts, days)) continue;
    const taskId = typeof row.taskId === "string" && row.taskId ? row.taskId : "no-task";
    const reason = typeof row.reason === "string" && row.reason ? row.reason : "unknown";
    const key = `${taskId}|${reason}`;
    const prev = byKey.get(key) ?? { taskId, reason, fails: 0, last: "" };
    prev.fails += 1;
    if (String(row.ts ?? "") > prev.last) prev.last = String(row.ts ?? "");
    byKey.set(key, prev);
  }
  return [...byKey.values()].sort((a, b) => b.fails - a.fails);
}

export const MAX_LESSONS = 3;
/** Only recent evidence guides the next task; a year-old failure is history. */
export const DEFAULT_WINDOW_DAYS = 30;
/** One failed run is an anecdote, not a lesson; three is a pattern. */
export const MIN_TASK_RUNS = 3;
/** M2: 3-strikes promotes a lesson/rule and stale evidence expires. */
export const LESSON_PROMOTE_STRIKES = 3;
export const LESSON_EXPIRY_DAYS = DEFAULT_WINDOW_DAYS;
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

// ---------------------------------------------------------------------------
// M2: lesson strength scores. A lesson's strength grows with confirmed
// strikes (repeated failures) and freshness; at 3 strikes it is promoted to a
// standing rule, and evidence older than the expiry window lets it expire so
// stale advice stops occupying context.
// ---------------------------------------------------------------------------

function ageDaysOf(ts, now) {
  const t = Date.parse(String(ts ?? ""));
  if (!Number.isFinite(t)) return null;
  return Math.max(0, (Number(now) - t) / 86400000);
}

/** Strength score 0..1 plus promotion/expiry status for one lesson's evidence. */
export function scoreLessonStrength(evidence = {}, { now = Date.now(), expiryDays = LESSON_EXPIRY_DAYS } = {}) {
  const row = evidence && typeof evidence === "object" ? evidence : {};
  const strikes = Math.max(0, Number(row.strikes ?? row.fails ?? row.count ?? row.occurrences ?? 0) || 0);
  const runs = Math.max(0, Number(row.runs ?? row.total ?? 0) || 0);
  const last = row.last ?? row.ts ?? row.timestamp ?? row.createdAt ?? null;
  const ageDays = ageDaysOf(last, now);
  const expiry = Math.max(1, Number(expiryDays) || LESSON_EXPIRY_DAYS);
  const expired = ageDays !== null && ageDays > expiry;
  const recurrence = Math.min(1, strikes / LESSON_PROMOTE_STRIKES);
  const recency = ageDays === null ? 0.5 : Math.max(0, 1 - ageDays / expiry);
  const runEvidence = runs > 0 ? Math.min(1, runs / MIN_TASK_RUNS) : 0;
  const strength = Math.round((0.6 * recurrence + 0.25 * recency + 0.15 * runEvidence) * 10000) / 10000;
  const promoted = !expired && strikes >= LESSON_PROMOTE_STRIKES;
  return {
    strength: Math.max(0, Math.min(1, strength)),
    strikes,
    runs,
    ageDays: ageDays === null ? null : Math.round(ageDays * 100) / 100,
    expired,
    promoted,
    status: expired ? "expired" : promoted ? "promoted" : "active",
  };
}

export function isLessonExpired(evidence, options = {}) {
  return scoreLessonStrength(evidence, options).expired;
}

/** Drop expired lessons/evidence and keep promoted/active ones. */
export function expireLessons(lessons = [], options = {}) {
  return (Array.isArray(lessons) ? lessons : []).filter((lesson) => {
    if (!lesson || typeof lesson !== "object") return false;
    if (lesson.status === "expired") return false;
    if (lesson.status === "promoted" || lesson.status === "active") return true;
    const evidence = lesson.evidence && typeof lesson.evidence === "object" ? lesson.evidence : lesson;
    return !scoreLessonStrength(evidence, options).expired;
  });
}

// ---------------------------------------------------------------------------
// LA6: mine Laya advice-vs-outcome check-ins into lessons.
// Rows are { kind: "advice-outcome", advice, outcome } (new) or paired
// auto-before / auto-after rows by sessionID (older logs).
// ---------------------------------------------------------------------------

export function readCheckins(file = LAYA_CHECKIN_FILE) {
  return readJsonl(file);
}

function outcomeLabel(outcome) {
  if (!outcome || typeof outcome !== "object") return "unknown";
  const choices = { A: "complete", B: "partial", C: "blocked" };
  const choice = String(outcome.choice ?? "").trim().toUpperCase();
  if (choices[choice]) return choices[choice];
  const text = String(outcome.outcome ?? outcome.picked ?? outcome.label ?? outcome.result ?? "").toLowerCase();
  if (/block/.test(text)) return "blocked";
  if (/partial|remain|fail|incomplete/.test(text)) return "partial";
  if (/complete|pass|done|success/.test(text)) return "complete";
  return "unknown";
}

function adviceBucket(advice) {
  if (!advice || typeof advice !== "object") return "none";
  if (advice.timedOut === true) return "unavailable";
  if (advice.abstain === true || (advice.route != null && advice.route !== "auto")) return "withheld";
  if (advice.unavailable === true) return "unavailable";
  if (advice.escalated === true) return "escalated";
  const choice = String(advice.choice ?? "").trim().toUpperCase();
  if (choice) return `choice-${choice}`;
  return "advised";
}

function adviceLabel(advice) {
  if (!advice || typeof advice !== "object") return "no advice";
  if (advice.timedOut === true) return "Laya unavailable";
  const picked = typeof advice.picked === "string" && advice.picked.trim() ? advice.picked.trim() : null;
  if (picked) return short(picked, 70);
  if (advice.choice) return `choice ${advice.choice}`;
  return "Laya advice";
}

/**
 * Group advice-vs-outcome pairs. Explicit `advice-outcome` rows are used
 * directly; legacy logs are paired by sessionID (auto-before -> auto-after).
 */
export function mineAdviceOutcomes(rows = [], { days = DEFAULT_WINDOW_DAYS } = {}) {
  const pairs = [];
  const beforeBySession = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    const kind = String(row.kind ?? row.type ?? "");
    const ts = row.ts ?? row.createdAt ?? row.timestamp ?? null;
    if (kind === "advice-outcome" || (row.advice && row.outcome && kind !== "auto-before" && kind !== "auto-after")) {
      pairs.push({ advice: row.advice, outcome: row.outcome, ts, sessionID: row.sessionID ?? null, source: "explicit" });
    } else if (kind === "auto-before") {
      beforeBySession.set(row.sessionID ?? "", { advice: row, ts });
    } else if (kind === "auto-after") {
      const prev = beforeBySession.get(row.sessionID ?? "");
      if (prev) {
        pairs.push({
          advice: prev.advice,
          outcome: row,
          ts: ts ?? prev.ts,
          sessionID: row.sessionID ?? null,
          source: "paired",
        });
        beforeBySession.delete(row.sessionID ?? "");
      }
    }
  }

  const groups = new Map();
  for (const pair of pairs) {
    if (!inWindow(pair.ts, days)) continue;
    const outcome = outcomeLabel(pair.outcome);
    const bucket = adviceBucket(pair.advice);
    const key = `${bucket}|${outcome}`;
    const escalated = ["unavailable", "withheld", "escalated"].includes(bucket);
    const prev = groups.get(key) ?? {
      key,
      bucket,
      adviceLabel: adviceLabel(pair.advice),
      outcome,
      count: 0,
      misses: 0,
      falseAlarms: 0,
      confirmed: 0,
      last: "",
      confidenceTotal: 0,
      confidenceCount: 0,
      sessions: new Set(),
    };
    prev.count += 1;
    if ((outcome === "blocked" || outcome === "partial") && !escalated) prev.misses += 1;
    if (outcome === "complete" && escalated) prev.falseAlarms += 1;
    if (outcome === "complete" && !escalated) prev.confirmed += 1;
    if (String(pair.ts ?? "") > prev.last) prev.last = String(pair.ts ?? "");
    const confidence = Number(pair.advice?.confidence);
    if (Number.isFinite(confidence)) {
      prev.confidenceTotal += confidence;
      prev.confidenceCount += 1;
    }
    if (pair.sessionID) prev.sessions.add(pair.sessionID);
    groups.set(key, prev);
  }

  return [...groups.values()]
    .map((group) => ({
      ...group,
      sessions: [...group.sessions],
      avgConfidence: group.confidenceCount
        ? Math.round((group.confidenceTotal / group.confidenceCount) * 100) / 100
        : null,
      confidenceTotal: undefined,
      confidenceCount: undefined,
    }))
    .sort((a, b) => (b.misses + b.falseAlarms) - (a.misses + a.falseAlarms)
      || b.count - a.count
      || String(b.last).localeCompare(String(a.last)));
}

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
 * Returns [{ kind, text, evidence, status, promoted, strikes, strength }] —
 * never throws on a missing ledger. Expired lessons are omitted; 3+ strikes
 * promote a lesson (including rules) to a standing STOP/change-approach rule.
 */
export function buildLessons({
  ratings = [],
  ledger = [],
  probes = [],
  gateFails = [],
  checkins = [],
  adviceOutcomes = [],
  max = MAX_LESSONS,
  days = DEFAULT_WINDOW_DAYS,
  expiryDays = days,
  taskId = null,
  now = Date.now(),
} = {}) {
  const candidates = [];
  // Task-scoped context: only this task's failures teach. Probes/suites carry
  // no task id, so they are skipped rather than dumped as unrelated noise.
  const gateRows = taskId ? gateFails.filter((r) => r.taskId === taskId) : gateFails;

  for (const fail of mineGateFails(gateRows, { days })) {
    // Loop rule (3-strikes): one or two failures teach the fix; the third
    // identical failure means the approach is wrong — stop, don't retry it.
    const blocked = fail.fails >= 3;
    candidates.push({
      kind: "gate-fail",
      weight: fail.fails,
      evidence: fail,
      strikes: fail.fails,
      last: fail.last,
      text: blocked
        ? `GATE ${fail.taskId}: LOCAL_FAIL "${short(fail.reason)}" x${fail.fails} last ${day(fail.last)} — STOP/BLOCKED: same failure 3+ times, change approach or ask the human; do not retry identically.`
        : `GATE ${fail.taskId}: LOCAL_FAIL "${short(fail.reason)}" x${fail.fails} last ${day(fail.last)} — fix this reason, then rerun the gate.`,
    });
  }

  for (const claim of probes) {
    if (taskId || !claim?.winner || claim.winner === "tie") continue;
    const a = Number(claim.a?.score);
    const b = Number(claim.b?.score);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) continue;
    const win = claim.winner === "a" ? claim.a : claim.b;
    const lose = claim.winner === "a" ? claim.b : claim.a;
    candidates.push({
      kind: "probe",
      weight: 1.05,
      evidence: { runs: 2, fails: 1, last: claim.ts },
      strikes: 1,
      last: claim.ts,
      text: `PROBE ${claim.name ?? "unnamed"}: \`${short(win.cmd)}\` beat \`${short(lose.cmd)}\` (${a} vs ${b}) — reuse the winner.`,
    });
  }

  for (const suite of taskId ? [] : mineSuites(ratings, { days })) {
    candidates.push({
      kind: "suite",
      weight: suite.failRate,
      evidence: suite,
      strikes: suite.fails,
      last: suite.last,
      text: `SUITE ${suite.name}: failed in ${suite.fails} check(s) across ${suite.runs} rating run(s), last ${day(suite.last)} — fix this before claiming done.`,
    });
  }

  for (const task of mineTasks(taskId ? ledger.filter((r) => r.taskId === taskId) : ledger, { days }).filter((t) => t.runs >= MIN_TASK_RUNS)) {
    candidates.push({
      kind: "task",
      // Raw failure count, not rate: 183 failures of 437 is the strongest
      // evidence in the ledger, while 1-of-1 would otherwise outrank it.
      weight: task.fails,
      evidence: task,
      strikes: task.fails,
      last: task.last,
      text: `TASK ${task.id}: ${task.fails} below-gate run(s) of ${task.runs}, best ${task.best}/100 — rerun the gate instead of reporting from memory.`,
    });
  }

  // LA6: advice-vs-outcome check-ins become lessons too. Misses and false
  // alarms carry real weight; confirmed advice reinforces the route.
  const checkinRows = [
    ...(Array.isArray(checkins) ? checkins : []),
    ...(Array.isArray(adviceOutcomes) ? adviceOutcomes : []),
  ];
  for (const group of mineAdviceOutcomes(checkinRows, { days })) {
    const weight = group.misses * 2 + group.falseAlarms * 1.5 + group.confirmed * 0.5 + 0.25;
    let text;
    if (group.misses > 0) {
      text = `ADVICE ${group.adviceLabel}: advised proceed in ${group.misses}/${group.count} check-in(s) that ended ${group.outcome} (last ${day(group.last)}) — verify the outcome instead of trusting the route.`;
    } else if (group.falseAlarms > 0) {
      text = `ADVICE ${group.adviceLabel}: escalated/withheld ${group.falseAlarms}/${group.count} check-in(s) that still completed (last ${day(group.last)}) — do not stall for the owner on low-confidence advice.`;
    } else {
      text = `ADVICE ${group.adviceLabel}: predicted ${group.outcome} in ${group.count} check-in(s) (last ${day(group.last)}) — reuse this routing.`;
    }
    candidates.push({
      kind: "advice-outcome",
      weight,
      evidence: group,
      strikes: group.count,
      last: group.last,
      text,
    });
  }

  const fresh = [];
  for (const candidate of candidates) {
    const strengthInfo = scoreLessonStrength({
      strikes: candidate.strikes,
      runs: candidate.evidence?.runs ?? candidate.strikes,
      last: candidate.last,
    }, { now, expiryDays });
    if (strengthInfo.expired) continue;
    let text = candidate.text;
    if (strengthInfo.promoted && candidate.kind !== "gate-fail") {
      text += ` — 3-strikes: PROMOTED to a standing rule (fix the cause, do not repeat it).`;
    }
    fresh.push({ ...candidate, text, ...strengthInfo });
  }

  return fresh
    .sort((a, b) => b.weight - a.weight || b.strength - a.strength)
    .slice(0, Math.max(0, Number(max) || MAX_LESSONS))
    .map(({ kind, text, evidence, status, promoted, strikes, strength }) => ({
      kind, text, evidence, status, promoted, strikes, strength,
    }));
}

/** Convenience: read .laya-checkins.jsonl and build lessons from it. */
export function mineCheckinLessons(file = LAYA_CHECKIN_FILE, options = {}) {
  return buildLessons({ checkins: readCheckins(file), ...options });
}

/** Inject-ready block, or null when the ledgers have nothing to say. */
export function renderLessons(lessons) {
  const active = expireLessons(lessons);
  if (!active.length) return null;
  return [
    "HARNESS LESSONS (mined from your own ledgers — counts, not vibes):",
    ...active.map((l) => `- ${l.text}`),
    "Full history: node ~/.steroids/harness/run.mjs lessons",
  ].join("\n");
}
