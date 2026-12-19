// self-eval.mjs — the harness grades its own enforcement (ROADMAP Z1).
//
// lessons.mjs mines the ledgers for what to inject next time; this module
// mines the same ledgers for how well enforcement itself has performed.
// Block-accuracy is the share of blocked/failed verdicts that the ledger's
// own deterministic evidence backs up:
//   - completion ledger: a row blocked while its score sat below the threshold
//     is backed; a row blocked while its score already cleared the gate is a
//     false block (enforcement noise).
//   - done ledger: a DONE_FAIL is backed iff it names at least one failing
//     check; a DONE_FAIL with an empty `failing` list blocks without evidence.
//   - gate-fails ledger: every LOCAL_FAIL row is a block by construction; it
//     is backed iff its recorded score is below the threshold.
// Rows whose own evidence cannot decide (no numeric score, no failing check)
// are counted as unjudgeable, never guessed. accuracyDelta compares two
// cutoff timestamps so the same ledgers yield a delta over time, and
// renderSelfEval emits a lessons-shaped block for the `context` injection
// path. Pure-read and deterministic: no clock, no mutation — the report is a
// function of the ledger bytes alone (proven by evals/self-eval.test.mjs via
// sha256+mtime snapshots around a full run).

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readJsonl, GATE_FAIL_FILE } from "./lessons.mjs";

export const DEFAULT_HOME = process.env.HOME || "/home/TWIG";

/** The three verdict ledgers the harness already maintains; read-only inputs. */
export function defaultSources(home = DEFAULT_HOME) {
  return [
    { name: "completion", file: process.env.HARNESS_COMPLETION_FILE || path.join(home, ".harness-completion.jsonl") },
    { name: "done", file: process.env.HARNESS_DONE_LEDGER || path.join(home, ".steroids", "ledger.jsonl") },
    { name: "gate-fails", file: GATE_FAIL_FILE },
  ];
}

/** sha256 + mtime + size per source: the read-only proof used by the tests. */
export function snapshotSources(sources = defaultSources()) {
  const snap = {};
  for (const { name, file } of sources) {
    if (!existsSync(file)) { snap[name] = { exists: false }; continue; }
    const st = statSync(file);
    snap[name] = {
      exists: true,
      bytes: st.size,
      mtimeMs: st.mtimeMs,
      sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
    };
  }
  return snap;
}

/** A block is backed by the ledger's own evidence: recorded score < threshold. */
const judgeByScore = (row) => {
  const raw = row?.score;
  if (raw === null || raw === undefined || raw === "") return null;
  const score = Number(raw);
  const threshold = Number(row?.threshold ?? 90);
  if (!Number.isFinite(score) || !Number.isFinite(threshold)) return null;
  return score < threshold;
};

/**
 * Normalize one ledger's rows into verdict rows { ts, taskId, blocked,
 * corroborated }, where corroborated is true/false when the row's own
 * evidence decides and null when it cannot be judged. Heartbeats, benchmark
 * rows and other non-verdict rows are skipped rather than guessed at.
 */
export function verdictsOf(rows = [], kind) {
  if (!["completion", "done", "gate-fails"].includes(kind)) {
    throw new Error(`self-eval: unknown ledger source "${kind}"`);
  }
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const ts = String(row.ts ?? "");
    if (kind === "completion") {
      if (typeof row.complete !== "boolean" && typeof row.pass !== "boolean") continue;
      const blocked = row.complete === false || row.pass === false;
      out.push({ ts, taskId: typeof row.taskId === "string" ? row.taskId : null, blocked, corroborated: blocked ? judgeByScore(row) : null });
    } else if (kind === "done") {
      if (typeof row.verdict !== "string") continue;
      const blocked = row.verdict === "DONE_FAIL";
      out.push({ ts, taskId: typeof row.session === "string" ? row.session : null, blocked, corroborated: blocked ? Array.isArray(row.failing) && row.failing.length > 0 : null });
    } else if (kind === "gate-fails") {
      if (row.label !== "LOCAL_FAIL") continue;
      out.push({ ts, taskId: typeof row.taskId === "string" ? row.taskId : null, blocked: true, corroborated: judgeByScore(row) });
    }
  }
  return out;
}

/**
 * Block-accuracy over verdict rows: how many blocked verdicts the ledger's
 * own evidence backs. `until` optionally restricts to rows at-or-before a
 * timestamp (ISO strings compare lexicographically; undated rows always
 * count, the same rule lessons.mjs's window uses). accuracy is null when
 * nothing judgeable exists — never a fabricated 0 or 1.
 */
export function blockAccuracy(verdicts = [], { until } = {}) {
  const blocked = verdicts.filter((v) => v.blocked && (until === undefined || String(v.ts ?? "") <= String(until)));
  const judged = blocked.filter((v) => v.corroborated !== null);
  const correct = judged.filter((v) => v.corroborated === true).length;
  return {
    blocks: blocked.length,
    judged: judged.length,
    correct,
    falseBlocks: judged.length - correct,
    unjudged: blocked.length - judged.length,
    accuracy: judged.length ? correct / judged.length : null,
  };
}

/** Accuracy at two cutoff timestamps; delta = later minus earlier, null-safe. */
export function accuracyDelta(verdicts = [], fromTs, toTs) {
  const from = { ts: fromTs, ...blockAccuracy(verdicts, { until: fromTs }) };
  const to = { ts: toTs, ...blockAccuracy(verdicts, { until: toTs }) };
  return { from, to, delta: from.accuracy !== null && to.accuracy !== null ? to.accuracy - from.accuracy : null };
}

/**
 * Full report: per-source and pooled block-accuracy plus asOf (the newest
 * timestamp in the ledgers, so two runs can be diffed over time). Pure read;
 * a missing ledger contributes nothing instead of throwing.
 */
export function selfEval({ sources = defaultSources() } = {}) {
  const perSource = [];
  const all = [];
  let asOf = "";
  for (const { name, file } of sources) {
    const rows = readJsonl(file);
    const verdicts = verdictsOf(rows, name);
    for (const row of rows) { const ts = String(row.ts ?? ""); if (ts > asOf) asOf = ts; }
    all.push(...verdicts);
    perSource.push({ name, file, rows: rows.length, ...blockAccuracy(verdicts) });
  }
  return { asOf: asOf || null, blockAccuracy: blockAccuracy(all), sources: perSource };
}

/** Lessons-shaped block for the `context` injection path, or null when empty. */
export function renderSelfEval(report) {
  const acc = report?.blockAccuracy;
  if (!acc || acc.judged === 0) return null;
  const pct = (a) => (a === null ? "n/a" : `${(a * 100).toFixed(1)}%`);
  return [
    "HARNESS SELF-EVAL (block-accuracy over your own verdict ledgers — counts, not vibes):",
    `- combined: ${acc.correct}/${acc.judged} blocked verdict(s) evidence-backed → ${pct(acc.accuracy)}; ${acc.falseBlocks} false block(s); ${acc.unjudged} unjudgeable`,
    ...report.sources.filter((s) => s.judged > 0).map((s) => `- ${s.name}: ${s.correct}/${s.judged} backed (${pct(s.accuracy)}), ${s.falseBlocks} false block(s)`),
    `as-of ${report.asOf ?? "unknown"} — re-run node harness/self-eval.mjs later for the delta over time.`,
  ].join("\n");
}

const invokedDirectly = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const report = selfEval();
  if (process.argv.includes("--text")) console.log(renderSelfEval(report) ?? "SELF-EVAL: no judged blocked verdicts in the ledgers yet");
  else console.log(JSON.stringify(report, null, 2));
}