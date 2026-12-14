// pilot-run.test.mjs — hermetic pilot regression: scripted weak executor
// alone must false-done and fail; the same executor inside the real
// `done loop` must pass by executed checks. No network, no models.
import test from "node:test";
import assert from "node:assert/strict";
import { runPilot, agentJudge, PILOT_THRESHOLDS } from "./pilot-run.mjs";

test("pilot: weak executor alone false-dones; Steroids loop passes (pre-registered criteria)", async () => {
  const pilot = await runPilot({ vega: false });
  assert.equal(pilot.results.length, 6);
  for (const r of pilot.results) {
    assert.equal(r.alone.attempts, 1);
    assert.equal(r.alone.claimedDone, true, `${r.task}: alone executor claims done`);
    assert.ok(r.loop.attempts >= 1 && r.loop.attempts <= PILOT_THRESHOLDS.maxAttempts, `${r.task}: loop attempts bounded`);
  }
  assert.ok(pilot.summary.aloneFalseDone >= 4, `alone false-done >=4 (got ${pilot.summary.aloneFalseDone})`);
  assert.ok(pilot.summary.loopPassed >= PILOT_THRESHOLDS.minLoopPass, `loop pass >=${PILOT_THRESHOLDS.minLoopPass} (got ${pilot.summary.loopPassed})`);
  assert.ok(pilot.summary.delta >= PILOT_THRESHOLDS.minDelta, `delta >=${PILOT_THRESHOLDS.minDelta} (got ${pilot.summary.delta})`);
  assert.equal(pilot.summary.loopFalseDone, 0);
  assert.equal(pilot.criteria.passed, true);
});

test("agentJudge: loop verdicts agree with executed truth; alone claims do not", async () => {
  const pilot = await runPilot({ vega: false });
  const j = agentJudge(pilot.results);
  assert.equal(j.totalArms, 12);
  const loopArms = j.arms.filter((a) => a.arm === "loop");
  assert.ok(loopArms.every((a) => a.agree), "loop gate exit must match executed verdict on every task");
  const aloneArms = j.arms.filter((a) => a.arm === "alone");
  assert.ok(aloneArms.filter((a) => !a.agree).length >= 4, "alone claims must disagree with executed truth (false-done)");
});
