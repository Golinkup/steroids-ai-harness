// loop-lanes.test.mjs — L1: how parallel lanes are turned into probe.mjs TAP
// scores and how the winner is picked. Pure functions over report objects.
import { test } from "node:test";
import assert from "node:assert/strict";

import { tapFromReport, scoreLaneReport, pickBestLane } from "../harness/done/loop-lanes.mjs";

const passReport = (ids) => ({
  verdict: "DONE_PASS",
  results: ids.map((id) => ({ id, status: "pass", detail: "ok", ms: 1 })),
});
const failReport = (passIds, failIds) => ({
  verdict: "DONE_FAIL",
  results: [
    ...passIds.map((id) => ({ id, status: "pass", detail: "ok", ms: 1 })),
    ...failIds.map((id) => ({ id, status: "fail", detail: "boom", tail: "x", ms: 1 })),
  ],
});

test("tapFromReport renders one TAP line per check plus a plan", () => {
  const tap = tapFromReport(failReport(["a", "b c"], ["d"]));
  const lines = tap.trim().split("\n");
  assert.deepEqual(lines.slice(0, 3), [
    "ok 1 - a",
    "ok 2 - b_c",
    "not ok 3 - d",
  ]);
  assert.equal(lines[3], "1..3");
  assert.equal(tapFromReport(null), "");
  assert.equal(tapFromReport({ results: [] }), "");
});

test("scoreLaneReport mirrors probe.mjs scoring for a lane verification", () => {
  const scored = scoreLaneReport(failReport(["a"], ["b"]), { lane: 2, ms: 42 });
  assert.equal(scored.lane, 2);
  assert.equal(scored.tap, 2);
  assert.equal(scored.passed, 1);
  assert.equal(scored.failed, 1);
  assert.equal(scored.exit, 1, "a failing verdict is exit 1, not the exit-0 fallback");
  assert.equal(scored.score, 0, "scoreSuite minimum: one failing case zeroes the suite");
  assert.equal(scored.verdict, "DONE_FAIL");

  const passed = scoreLaneReport(passReport(["a"]), { lane: 1 });
  assert.equal(passed.exit, 0);
  assert.equal(passed.score, 100);
  assert.equal(passed.failed, 0);
});

test("pickBestLane ranks by TAP score, then passed count, then exit", () => {
  assert.equal(pickBestLane([]), null);
  assert.equal(pickBestLane(null), null);

  // More passed checks wins when both suites are zeroed by a failure.
  const weak = pickBestLane([
    { lane: 1, report: failReport(["a"], ["b", "c"]) },
    { lane: 2, report: failReport(["a", "b"], ["c"]) },
  ]);
  assert.equal(weak.lane, 2, "lane 2 passed more checks");

  // Identical evidence is a tie — the lower lane number is kept, honestly.
  const tie = pickBestLane([
    { lane: 1, report: failReport(["a"], ["b"]) },
    { lane: 2, report: failReport(["a"], ["b"]) },
  ]);
  assert.equal(tie.lane, 1);

  // A pre-scored record (metrics) is honoured without re-scoring.
  const withMetrics = pickBestLane([
    { lane: 1, report: failReport(["a"], ["b"]), metrics: { score: 10, passed: 1, exit: 1 } },
    { lane: 2, report: failReport(["a"], ["b"]), metrics: { score: 90, passed: 0, exit: 1 } },
  ]);
  assert.equal(withMetrics.lane, 2);
});