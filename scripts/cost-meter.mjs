// cost-meter.mjs — FEATURE-AMBITION #10: live cost metering for the 24h worker.
//
// HONESTY (read this before trusting any number this module produces):
//   NO source on this host reports measured USD. The `cost` column in
//   opencode.db session_v2 is 0.0 for every row (verified 2026-12-18: the
//   nvidia provider has no price list, so opencode never computes cost); the
//   NIM proxy (:4000, claude-nim/nim_proxy.py) logs path+status only and
//   returns ESTIMATED usage in responses (est_tokens fallback); the ledger
//   (~/.harness-completion.jsonl) carries no token/cost fields. What DOES
//   exist and is real: per-session TOKEN counts in opencode.db session_v2
//   (tokens_input/tokens_output/tokens_reasoning), written by opencode itself
//   for every `opencode run` the brain spawns (scripts/brain.mjs:49).
//   => state.costUsd accumulated by this meter is an ESTIMATE:
//      tokens x PRICE_TABLE, labelled source:"estimate" everywhere. Never
//      present these numbers as measured spend.
//
// Fail direction: an unreadable/missing DB charges WORST_CASE per attempt
// (fail toward the cap, never toward $0 — infra/week24/best/FEATURE-AMBITION.md:173).

import { DatabaseSync } from "node:sqlite";

// Versioned in-repo price table (infra/week24/best/FEATURE-AMBITION.md:179-180:
// price drift -> table versioned in-repo). USD per 1M tokens. NVIDIA NIM
// partner-model per-token pricing is NOT publicly documented for
// step-5-preview; the entry below is a documented conservative ESTIMATE
// (generic mid-tier list price), not a measured or contracted rate. Bump
// PRICE_TABLE_VERSION when edited.
export const PRICE_TABLE_VERSION = "2026-12-18.1";
export const PRICE_TABLE = {
  "stepfun-ai/step-5-preview": { inUsdPerM: 3.0, outUsdPerM: 15.0, note: "ESTIMATE: NIM partner pricing unverified; generic mid-tier list price" },
};
export const DEFAULT_PRICE = { inUsdPerM: 3.0, outUsdPerM: 15.0, note: "ESTIMATE: unknown model, generic mid-tier list price" };

// Worst-case charge per attempt when usage cannot be read: ~250K in + 50K out
// tokens at table prices. An attempt that ran but left no readable session is
// charged this instead of $0 (fail toward the cap).
export function worstCaseUsdPerAttempt(model) {
  return estimateCostUsd({ tokensIn: 250000, tokensOut: 50000, model });
}

export function priceFor(model) {
  const key = String(model || "").split("/").slice(-2).join("/") || String(model || "");
  return PRICE_TABLE[key] || PRICE_TABLE[String(model || "")] || DEFAULT_PRICE;
}

/** USD ESTIMATE for a token count. Returns { costUsd, source, priceTableVersion }. */
export function estimateCostUsd({ tokensIn = 0, tokensOut = 0, model = "" } = {}) {
  const p = priceFor(model);
  const costUsd = (tokensIn / 1e6) * p.inUsdPerM + (tokensOut / 1e6) * p.outUsdPerM;
  return { costUsd: Math.round(costUsd * 1e6) / 1e6, source: "estimate", priceTableVersion: PRICE_TABLE_VERSION };
}

/**
 * Real token counts for brain sessions in a time window, from opencode.db
 * (read-only). Sessions are matched by model substring (the model column is
 * a JSON blob like {"id":"stepfun-ai/step-5-preview","providerID":"nvidia"}).
 * Injectable `db` for hermetic tests; defaults to a read-only open of dbPath.
 */
export function readBrainSessions({ dbPath, sinceMs, modelPattern, db = null }) {
  const own = !db;
  const handle = db || new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = handle.prepare(
      `SELECT id, tokens_input, tokens_output, tokens_reasoning
         FROM session_v2
        WHERE time_created >= ? AND model LIKE ?`).all(sinceMs, `%${modelPattern}%`);
    return rows.map((r) => ({
      id: r.id,
      tokensIn: Number(r.tokens_input) || 0,
      tokensOut: Number(r.tokens_output) || 0,
      tokensReasoning: Number(r.tokens_reasoning) || 0,
    }));
  } finally { if (own) handle.close(); }
}

/**
 * Accrue one completed attempt's cost into state.costUsd (ESTIMATE).
 *  - counts only sessions not already metered (state.meteredSessions, capped
 *    at 500 ids) so overlapping K-lane windows never double-count;
 *  - zero matched sessions (failed/timed-out brain, no session written)
 *    charge worstCaseUsdPerAttempt — fail toward the cap;
 *  - DB unreadable charges worst case too, with source "estimate-worst-case".
 * Returns the meter row (additive tick-JSON fields), or null when nothing to do.
 */
export function accrueAttemptCost(state, { attemptStartMs, dbPath, modelPattern, model = "", now = Date.now(), db = null }) {
  const seen = new Set(state.meteredSessions || []);
  let sessions = null;
  try {
    sessions = readBrainSessions({ dbPath, sinceMs: attemptStartMs - 2000, modelPattern, db });
  } catch { sessions = null; } // unreadable DB: handled below as worst case
  const readOk = sessions !== null;
  sessions = sessions || [];
  const fresh = sessions.filter((s) => !seen.has(s.id));
  let costDeltaUsd = 0; let tokensIn = 0; let tokensOut = 0; let source = "estimate";
  if (fresh.length) {
    for (const s of fresh) { tokensIn += s.tokensIn + s.tokensReasoning; tokensOut += s.tokensOut; seen.add(s.id); }
    costDeltaUsd = estimateCostUsd({ tokensIn, tokensOut, model }).costUsd;
  } else if (!readOk || sessions.length === 0) {
    // Unreadable DB, or the attempt left no session at all (failed/timed-out
    // brain): charge the worst case — fail toward the cap, never toward $0.
    costDeltaUsd = worstCaseUsdPerAttempt(model).costUsd;
    source = "estimate-worst-case";
  }
  // else: every matched session was already metered (overlapping lane window)
  // — delta 0, no charge, no worst case.
  state.costUsd = Math.round(((state.costUsd || 0) + costDeltaUsd) * 1e6) / 1e6;
  state.meteredSessions = [...(state.meteredSessions || []), ...fresh.map((s) => s.id)].slice(-500);
  return { costDeltaUsd, costUsd: state.costUsd, tokensIn, tokensOut, sessions: fresh.length, source, priceTableVersion: PRICE_TABLE_VERSION };
}

// --- budget-aware pacing (FEATURE-AMBITION #10, feeder hook) ------------------
// Pure + byte-identical under budget: when the cap is off, or the projected
// window spend stays under maxCostUsd * share, the interval is EXACTLY
// baseIntervalMs. Over the share, it stretches linearly with the projection,
// capped at maxFactor. Never shortens. Never returns <= 0.
export const PACING_DEFAULTS = { share: 0.8, maxFactor: 10 };
export function pacedIntervalMs({ costUsd = 0, maxCostUsd = 0, baseIntervalMs, windowMs, elapsedMs, share = PACING_DEFAULTS.share, maxFactor = PACING_DEFAULTS.maxFactor } = {}) {
  if (!(maxCostUsd > 0) || !(baseIntervalMs > 0)) return baseIntervalMs;
  const elapsed = Math.max(1, elapsedMs || 0);
  const window = Math.max(elapsed, windowMs || elapsed);
  const projected = (costUsd || 0) * (window / elapsed);
  const budget = maxCostUsd * share;
  if (projected <= budget || projected <= 0) return baseIntervalMs;
  const factor = Math.min(Math.max(1, projected / budget), maxFactor);
  return Math.round(baseIntervalMs * factor);
}
