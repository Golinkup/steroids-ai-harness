// cost-meter.test.mjs — FEATURE-AMBITION #10 acceptance (hermetic).
// Synthetic SQLite session fixtures + pure pacing math; no live DB, no LLM,
// no network, no writes outside os.tmpdir(). Run: node --test evals/cost-meter.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  PRICE_TABLE_VERSION, estimateCostUsd, readBrainSessions, accrueAttemptCost,
  worstCaseUsdPerAttempt, pacedIntervalMs,
} from "../scripts/cost-meter.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SRC = fs.readFileSync(path.join(HERE, "../bin/steroids-worker.mjs"), "utf8");
const FEEDER_SRC = fs.readFileSync(path.join(HERE, "../bin/steroids-feeder.mjs"), "utf8");
const MODEL = "nvidia/stepfun-ai/step-5-preview";
const PATTERN = "stepfun-ai/step-5-preview";

// --- synthetic opencode.db fixture (session_v2 shape the meter queries) -------
function fixtureDb(rows) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wave21-")), "opencode.db");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, model TEXT, time_created INTEGER,
    time_archived INTEGER, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER)`);
  const ins = db.prepare(`INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)`);
  for (const r of rows) ins.run(r.id, JSON.stringify(r.model || { id: "stepfun-ai/step-5-preview", providerID: "nvidia" }),
    r.t, r.archived ?? 1, r.in, r.out, r.rea ?? 0);
  db.close();
  return file;
}
const T0 = 1703000000000;
const row = (id, t, inn, out, rea, model) => ({ id, t, in: inn, out, rea, model });

test("estimateCostUsd: fixture tokens x price table, labelled ESTIMATE (never measured)", () => {
  const e = estimateCostUsd({ tokensIn: 1_000_000, tokensOut: 1_000_000, model: MODEL });
  assert.equal(e.costUsd, 3 + 15); // table: $3/M in + $15/M out
  assert.equal(e.source, "estimate");
  assert.equal(e.priceTableVersion, PRICE_TABLE_VERSION);
  assert.match(JSON.stringify(e), /estimate/i); // no number escapes unlabelled
});

test("readBrainSessions: window + model pattern filters; totals correct", () => {
  const dbPath = fixtureDb([
    row("ses_in_1", T0 + 1000, 500, 60, 10),   // in window, matches
    row("ses_in_2", T0 + 5000, 700, 80, 0),    // in window, matches
    row("ses_old", T0 - 10_000, 9999, 9999),   // before window: excluded
    row("ses_other_model", T0 + 2000, 9999, 9999, 0, { id: "some/other-model", providerID: "nvidia" }), // excluded
  ]);
  const rows = readBrainSessions({ dbPath, sinceMs: T0, modelPattern: PATTERN });
  assert.deepEqual(rows.map((r) => r.id).sort(), ["ses_in_1", "ses_in_2"]);
  const tin = rows.reduce((a, r) => a + r.tokensIn + r.tokensReasoning, 0);
  const tout = rows.reduce((a, r) => a + r.tokensOut, 0);
  assert.equal(tin, 500 + 10 + 700);
  assert.equal(tout, 60 + 80);
});

test("accrueAttemptCost: costUsd accumulates across attempts; dedupe by session id", () => {
  const dbPath = fixtureDb([row("ses_a", T0 + 100, 1000, 100), row("ses_b", T0 + 200, 2000, 200)]);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const state = { costUsd: 0 };
  const m1 = accrueAttemptCost(state, { attemptStartMs: T0, dbPath, modelPattern: PATTERN, model: MODEL, db });
  assert.equal(m1.sessions, 2);
  const expected = estimateCostUsd({ tokensIn: 3000, tokensOut: 300, model: MODEL }).costUsd;
  assert.equal(state.costUsd, expected);
  // overlapping window re-sees ses_a+ses_b: dedupe must NOT double-charge
  const m2 = accrueAttemptCost(state, { attemptStartMs: T0 + 50, dbPath, modelPattern: PATTERN, model: MODEL, db });
  assert.equal(m2.sessions, 0);
  assert.equal(state.costUsd, expected); // unchanged
  db.close();
});

test("accrueAttemptCost: no session in window -> worst-case charge (fail toward cap, not $0)", () => {
  const dbPath = fixtureDb([]);
  const state = { costUsd: 0 };
  const m = accrueAttemptCost(state, { attemptStartMs: T0, dbPath, modelPattern: PATTERN, model: MODEL });
  assert.ok(state.costUsd > 0, "empty window must charge worst case");
  assert.equal(state.costUsd, worstCaseUsdPerAttempt(MODEL).costUsd);
  assert.equal(m.source, "estimate-worst-case");
});

test("accrueAttemptCost: unreadable DB -> worst-case charge, source estimate-worst-case", () => {
  const state = { costUsd: 0 };
  const m = accrueAttemptCost(state, { attemptStartMs: T0, dbPath: "/nonexistent/opencode.db", modelPattern: PATTERN, model: MODEL });
  assert.equal(state.costUsd, worstCaseUsdPerAttempt(MODEL).costUsd);
  assert.equal(m.source, "estimate-worst-case");
});

test("cap WIRED: worker checks state.costUsd >= MAX_COST_USD and accrues into it (dead code -> live)", () => {
  // the live check survived (worker-semantics.test.mjs pins its ORDER too)
  assert.match(WORKER_SRC, /state\.costUsd >= MAX_COST_USD/);
  // and something now WRITES state.costUsd outside freshState's init
  assert.match(WORKER_SRC, /accrueAttemptCost\(state,/);
  // accrual runs AFTER the attempt it meters (between workClaimedItem and the
  // lastFailures block), so a capped spin never charges itself
  const iWork = WORKER_SRC.indexOf("const result = await workClaimedItem");
  const iAccrue = WORKER_SRC.indexOf("accrueAttemptCost(state,");
  const iFail = WORKER_SRC.indexOf("state.lastFailures = { ...(state.lastFailures || {})");
  assert.ok(iWork > -1 && iAccrue > iWork && iFail > iAccrue, "accrual must sit between attempt and failure recording");
  // interaction with the wave-15 cap branch (rebase note): the cost rung sits
  // ABOVE the accrual hook, so the ladder releases on the PREVIOUS attempt's
  // spend and a cost-capped tick returns before workClaimedItem — a capped
  // spin can never charge itself. The wave-15 policy gate (autoReleaseOnCap)
  // is untouched by the meter and still fires first on the goal-attempts cap.
  const iCostRung = WORKER_SRC.indexOf("state.costUsd >= MAX_COST_USD");
  assert.ok(iCostRung > -1 && iCostRung < iAccrue, "cost cap check must precede the accrual hook");
  assert.match(WORKER_SRC, /autoReleaseOnCap\(state, d\.run\)/, "wave-15 policy gate must stay intact alongside the meter");
  // behavior: a metered state trips the executeTick cost rung -> release('cost')
  // (ladder replicated in order: goal-attempts, calls, cost, then increment;
  //  the wave-15 policy gate only fires on the goal-attempts rung, which this
  //  scenario does not hit, so the replica omits it)
  const state = { costUsd: worstCaseUsdPerAttempt(MODEL).costUsd * 2, calls: 1, goalAttempts: { t1: 1 } };
  const MAX_COST_USD = state.costUsd - 1; // cap just below the accrued estimate
  const releases = [];
  const release = (why) => { releases.push(why); };
  const MAX_CALLS = 0; // off
  const attempts = state.goalAttempts.t1 || 0;
  if (attempts >= 5) release("goal-attempts");
  else if (MAX_CALLS && state.calls >= MAX_CALLS) release("calls");
  else if (MAX_COST_USD && state.costUsd >= MAX_COST_USD) release("cost");
  assert.deepEqual(releases, ["cost"]);
});

test("pacing: cap off or under budget -> BYTE-IDENTICAL base interval", () => {
  const base = 5100000;
  assert.equal(pacedIntervalMs({ costUsd: 12, maxCostUsd: 0, baseIntervalMs: base, windowMs: 86400000, elapsedMs: 43200000 }), base);
  assert.equal(pacedIntervalMs({ costUsd: 5, maxCostUsd: 100, baseIntervalMs: base, windowMs: 86400000, elapsedMs: 43200000 }), base);
  assert.equal(pacedIntervalMs({ costUsd: 0, maxCostUsd: 100, baseIntervalMs: base, windowMs: 86400000, elapsedMs: 0 }), base);
});

test("pacing: projected window cost over the share -> interval stretches, bounded, never shortens", () => {
  const base = 5100000;
  // half the window elapsed, half the cap already spent -> projected == cap > 0.8*cap
  const stretched = pacedIntervalMs({ costUsd: 50, maxCostUsd: 100, baseIntervalMs: base, windowMs: 86400000, elapsedMs: 43200000 });
  assert.ok(stretched > base, "over-share projection must stretch");
  assert.ok(stretched <= base * 10, "stretch is bounded by maxFactor");
  // heavy overshoot clamps at maxFactor, never beyond
  const clamp = pacedIntervalMs({ costUsd: 900, maxCostUsd: 100, baseIntervalMs: base, windowMs: 86400000, elapsedMs: 60000 });
  assert.equal(clamp, base * 10);
});

test("feeder + worker wiring pins: isDue paces on effectiveIntervalMs; budget is read-only cross-process", () => {
  assert.match(FEEDER_SRC, /import \{ pacedIntervalMs \} from "\.\.\/scripts\/cost-meter\.mjs"/);
  assert.match(FEEDER_SRC, /Date\.now\(\) - Date\.parse\(state\.lastFedAt\) >= effectiveIntervalMs\(state\)/);
  assert.match(FEEDER_SRC, /readWorkerBudget/); // worker-state.json read, never written, by the feeder
  assert.match(FEEDER_SRC, /effectiveIntervalMs: effectiveIntervalMs\(state\), budget: readWorkerBudget\(\)/); // --status exposure
  assert.match(WORKER_SRC, /state\.maxCostUsd = MAX_COST_USD/); // cap persisted for the feeder
  assert.match(WORKER_SRC, /costSource: "estimate"/); // --status labels the estimate
  // tick JSON additions are additive: existing consumers' keys untouched
  assert.match(WORKER_SRC, /brainErrTail/);
  assert.match(WORKER_SRC, /lastFailures/);
});
