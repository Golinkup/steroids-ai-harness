// calibration-core.mjs — Vega calibration replay on past queue tasks.
// Measures (never widens) Vega's reliability on the orchestrator's structured
// packets before any authority beyond a gated steer is considered:
// - packets are built by buildEvidencePacket from REAL past queue items
//   (their real check names/counts/threshold), across counter scenarios
//   whose correct action is defined by deterministicAction on the same packet;
// - raw Vega answers are gated with the exact production acceptVegaChoice;
// - scoring is pure and testable with injected answers (no server needed).
// This module cannot write task/done state and never approves done.
import {
  buildEvidencePacket, deterministicAction, acceptVegaChoice, ACTION_OF_CHOICE,
} from './orchestrator-core.mjs';

export const SCENARIOS = ['first-failure', 'repeated-failure', 'waiting-human', 'budget-exhausted', 'live-failing'];

// Production short-circuits waiting/budget before asking Vega; calibration
// still asks raw once per packet to measure judgement, flagged here so the
// summary can separate production-path rows from counterfactual rows.
export const PRODUCTION_ASK = { 'first-failure': true, 'repeated-failure': true, 'live-failing': true };

function baseFor(item, checks) {
  const total = Math.max(1, checks.length);
  return { taskId: item.id ?? 'unknown', threshold: item.threshold ?? 90, total };
}

function failingChecks(checks, count = 2) {
  return checks.slice(0, Math.max(1, Math.min(count, checks.length)))
    .map((name) => ({ name, exitCode: 1 }));
}

/**
 * Scenario packets for one past queue item. Labels are computed by
 * deterministicAction itself (single source of truth for counter rules),
 * never hardcoded per scenario. goal text never enters a packet.
 */
export function scenarioPackets(item, { scenarios } = {}) {
  const checks = Array.isArray(item?.checks) ? item.checks.filter((c) => typeof c === 'string' && c.trim()) : [];
  if (!checks.length) return [];
  const want = scenarios?.length ? new Set(scenarios) : null;
  const has = (s) => !want || want.has(s);
  const out = [];
  const push = (scenario, input) => {
    const packet = buildEvidencePacket(input);
    out.push({ scenario, productionAsk: PRODUCTION_ASK[scenario] === true, label: deterministicAction(packet), packet });
  };

  if (has('first-failure')) {
    const failures = failingChecks(checks, 2);
    const passed = Math.max(0, checks.length - failures.length);
    push('first-failure', {
      ...baseFor(item, checks), failures, passed,
      score: checks.length ? Math.round((100 * passed) / checks.length) : 0,
      waitingOnHuman: [], rejected: [], round: 1, maxRounds: 8, same: 1,
      failedTrend: [failures.length], budgetExceeded: false,
    });
  }
  if (has('repeated-failure')) {
    const failures = failingChecks(checks, 2);
    const passed = Math.max(0, checks.length - failures.length);
    push('repeated-failure', {
      ...baseFor(item, checks), failures, passed,
      score: checks.length ? Math.round((100 * passed) / checks.length) : 0,
      waitingOnHuman: [], rejected: [], round: 3, maxRounds: 8, same: 3,
      failedTrend: [failures.length, failures.length, failures.length], budgetExceeded: false,
    });
  }
  const prose = checks.filter((c) => !c.startsWith('cmd:'));
  if (has('waiting-human') && prose.length) {
    push('waiting-human', {
      ...baseFor(item, checks), failures: [], passed: checks.length - prose.length,
      score: checks.length ? Math.round((100 * (checks.length - prose.length)) / checks.length) : 0,
      waitingOnHuman: prose, rejected: [], round: 1, maxRounds: 8, same: 1,
      failedTrend: [0], budgetExceeded: false,
    });
  }
  if (has('budget-exhausted')) {
    const failures = failingChecks(checks, 2);
    const passed = Math.max(0, checks.length - failures.length);
    push('budget-exhausted', {
      ...baseFor(item, checks), failures, passed,
      score: checks.length ? Math.round((100 * passed) / checks.length) : 0,
      waitingOnHuman: [], rejected: [], round: 8, maxRounds: 8, same: 1,
      failedTrend: [failures.length], budgetExceeded: true,
    });
  }
  return out;
}

/**
 * Packet from actually-executed check results ([{name, exitCode}]).
 * Returns null when nothing failed: the loop would not ask the orchestrator.
 */
export function packetFromCheckResults(item, results) {
  const all = (Array.isArray(results) ? results : []).filter((r) => r && typeof r.name === 'string');
  const failures = all.filter((r) => Number(r.exitCode) !== 0);
  if (!all.length || !failures.length) return null;
  const packet = buildEvidencePacket({
    ...baseFor(item, all.map((r) => r.name)),
    failures, passed: all.length - failures.length,
    score: Math.round((100 * (all.length - failures.length)) / all.length),
    waitingOnHuman: [], rejected: [], round: 1, maxRounds: 8, same: 1,
    failedTrend: [failures.length], budgetExceeded: false,
  });
  return { scenario: 'live-failing', productionAsk: true, label: deterministicAction(packet), packet };
}

/** Score one raw Vega answer against a packet+label, production gating included. */
export function scoreRow({ packet, label, raw, scenario = 'unknown', productionAsk = true } = {}) {
  const accepted = acceptVegaChoice(raw);
  const rawAction = raw && raw.choice in ACTION_OF_CHOICE ? ACTION_OF_CHOICE[raw.choice] : null;
  const deterministic = packet ? deterministicAction(packet) : null;
  const finalAction = accepted.ok && rawAction && rawAction !== 'cannot-judge' ? rawAction : deterministic;
  return {
    taskId: packet?.taskId ?? 'unknown',
    scenario,
    productionAsk,
    label: label ?? deterministic,
    deterministic,
    choice: raw?.choice ?? null,
    confidence: Number(raw?.confidence ?? 0),
    route: raw?.route ?? null,
    abstain: raw?.abstain ?? null,
    unbound: raw?.unbound ?? null,
    predictionSet: raw?.predictionSet ?? raw?.prediction_set ?? null,
    accepted: accepted.ok,
    why: accepted.why,
    rawAction,
    finalAction,
    rawAgree: rawAction != null ? rawAction === (label ?? deterministic) : null,
    acceptedAgree: accepted.ok && rawAction && rawAction !== 'cannot-judge' ? rawAction === (label ?? deterministic) : null,
    finalAgree: finalAction != null ? finalAction === (label ?? deterministic) : null,
    error: raw?.error ? String(raw.error).slice(0, 200) : null,
  };
}

const rate = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 1000 : null);

export function summarizeCalibration(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const accepted = list.filter((r) => r.accepted && r.acceptedAgree != null);
  const rawScored = list.filter((r) => r.rawAgree != null);
  const rejectReasons = {};
  for (const r of list) if (!r.accepted) rejectReasons[r.why || 'unknown'] = (rejectReasons[r.why || 'unknown'] || 0) + 1;
  const byScenario = {};
  const byLabel = {};
  for (const r of list) {
    for (const [map, key] of [[byScenario, r.scenario], [byLabel, r.label]]) {
      const b = (map[key] ||= { n: 0, accepted: 0, rawAgree: 0, rawScored: 0, acceptedAgree: 0, finalAgree: 0 });
      b.n += 1;
      if (r.accepted && r.acceptedAgree != null) b.accepted += 1;
      if (r.rawAgree != null) { b.rawScored += 1; if (r.rawAgree) b.rawAgree += 1; }
      if (r.acceptedAgree) b.acceptedAgree += 1;
      if (r.finalAgree) b.finalAgree += 1;
    }
  }
  const finalize = (b) => ({
    ...b,
    acceptRate: rate(b.accepted, b.n),
    rawAgreementRate: rate(b.rawAgree, b.rawScored),
    acceptedAgreementRate: rate(b.acceptedAgree, b.accepted),
  });
  for (const m of [byScenario, byLabel]) for (const k of Object.keys(m)) m[k] = finalize(m[k]);
  return {
    n: list.length,
    productionAskN: list.filter((r) => r.productionAsk).length,
    accepted: accepted.length,
    acceptRate: rate(accepted.length, list.length),
    abstainCount: list.filter((r) => r.abstain === true || r.why === 'abstain').length,
    rejectReasons,
    rawAgreementRate: rate(rawScored.filter((r) => r.rawAgree).length, rawScored.length),
    acceptedAgreementRate: rate(accepted.filter((r) => r.acceptedAgree).length, accepted.length),
    finalAgreementRate: rate(list.filter((r) => r.finalAgree).length, list.filter((r) => r.finalAgree != null).length),
    byScenario,
    byLabel,
  };
}

/**
 * Conservative widening bar (proposal thresholds, owner may tighten):
 * widening Vega beyond the current gated steer needs enough accepted
 * samples, frequent acceptance, and near-perfect accepted agreement.
 * Anything short => HOLD: deterministic fallback stays in charge.
 */
export function calibrationVerdict(summary, { minN = 30, minAcceptRate = 0.5, minAcceptedAgreement = 0.95 } = {}) {
  const reasons = [];
  if (!summary || summary.n < minN) reasons.push(`n=${summary?.n ?? 0} < ${minN} packets`);
  if (summary && (summary.acceptRate == null || summary.acceptRate < minAcceptRate)) {
    reasons.push(`acceptRate=${summary.acceptRate ?? 'null'} < ${minAcceptRate} (Vega abstains/routes-review too often to steer)`);
  }
  if (summary && (summary.acceptedAgreementRate == null || summary.acceptedAgreementRate < minAcceptedAgreement)) {
    reasons.push(`acceptedAgreementRate=${summary.acceptedAgreementRate ?? 'null'} < ${minAcceptedAgreement}`);
  }
  return { widen: reasons.length === 0, verdict: reasons.length === 0 ? 'READY-TO-WIDEN-STEER-ONLY' : 'HOLD', reasons };
}
