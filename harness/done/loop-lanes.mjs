// loop-lanes.mjs — parallel lane arbitration for `done loop` (roadmap L1).
//
// Each lane runs an agent variant on an isolated copy of the worktree against
// the SAME contract. The first lane whose independent verification reaches
// DONE_PASS wins and its worktree diff is adopted. If no lane passes, lanes
// are compared with probe.mjs scoring (TAP built from the check results) using
// the same pickWinner() the probe CLI uses.
//
// node: builtins only (evals/deps.test.mjs discipline).

import { scoreTap, pickWinner } from "../probe.mjs";

/** Turn a verifier report into one-TAP-line-per-check output. */
export function tapFromReport(report) {
  const results = report?.results || [];
  if (!results.length) return "";
  const lines = results.map((r, i) =>
    `${r.status === "pass" ? "ok" : "not ok"} ${i + 1} - ${String(r.id).replace(/\s+/g, "_")}`,
  );
  return `${lines.join("\n")}\n1..${results.length}\n`;
}

/** Probe-shaped score record for one lane verification. */
export function scoreLaneReport(report, { lane = 0, ms = 0 } = {}) {
  const tap = scoreTap(tapFromReport(report));
  const passedVerdict = report?.verdict === "DONE_PASS";
  return {
    lane,
    cmd: `done-loop-lane-${lane}`,
    exit: passedVerdict ? 0 : 1,
    ms,
    tap: tap.tap,
    passed: tap.passed,
    failed: tap.failed,
    score: tap.scored ? tap.score : passedVerdict ? 100 : 0,
    verdict: report?.verdict || "DONE_FAIL",
  };
}

/**
 * Pick the best lane by probe.mjs scoring: TAP score, then passed count, then
 * exit status. Ties keep the lower lane number. Returns null for no lanes.
 */
export function pickBestLane(lanes) {
  if (!Array.isArray(lanes) || !lanes.length) return null;
  const records = lanes.map((l) => {
    const scored = l.metrics || scoreLaneReport(l.report, { lane: l.lane, ms: l.ms || 0 });
    return { ...scored, lane: l.lane, report: l.report };
  });
  let best = records[0];
  for (const cand of records.slice(1)) {
    const verdict = pickWinner(best, cand);
    if (verdict.winner === "b") best = cand;
  }
  return { lane: best.lane, best, records };
}
