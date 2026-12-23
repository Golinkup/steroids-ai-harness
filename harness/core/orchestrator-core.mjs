// orchestrator-core.mjs — bulletproof next-action decision for completion-loop.
// Grill rounds 1-2 + SIM A304 invariants:
// 1. Vega/Laya NEVER approves done. This module returns only
//    continue-fix | change-strategy | escalate-human. Done is decided solely
//    by executed checks scored >= threshold (auto-rate + gate).
// 2. The judge sees a STRUCTURED packet only: task id, score/counts, failing
//    check NAMES+exit codes, round/same counters, failed-count trend. No goal
//    text, no raw check output, no worker narration — the defendant never
//    writes the judge's input.
// 3. A Vega choice is accepted only on route=auto + prediction-set singleton
//    + !abstain + !unbound (+ confidence guard). Classic/no-route answers
//    need confidence>=0.60 and a >=0.15 margin over second place.
// 4. Anything else (down, abstain, OOD/unbound, tie, cannot-judge) falls back
//    to a deterministic action derived from the same packet. Availability
//    failure can never stall the loop or pass it.
// 5. Circuit breaker: 3 consecutive transport failures -> skip Vega 60s.
import { askChoice } from './laya-core.mjs';

export const NEXT_ACTIONS = {
  A: 'Keep fixing the same root cause; rerun the failing checks',
  B: 'Same checks keep failing; switch approach, re-read the first failing output in full',
  C: 'Escalate to a human: prose checks, missing evidence, or budget exhausted',
  D: 'Cannot judge from this evidence packet',
};

export const ACTION_OF_CHOICE = {
  A: 'continue-fix',
  B: 'change-strategy',
  C: 'escalate-human',
  D: 'cannot-judge',
};

export const ACTION_LABELS = {
  'continue-fix': 'keep fixing the same root cause; rerun the failing checks',
  'change-strategy': 'same checks keep failing — stop tweaking, re-read the first failing check output in full, change approach',
  'escalate-human': 'this needs a human — do not keep burning rounds',
  'cannot-judge': 'evidence is insufficient to judge — smallest verified step only',
};

const SECRET_RE = /(\b(?:api[_-]?key|token|secret|password|passwd|authorization)\b\s*[:=]\s*)\S+/gi;
const BEARER_RE = /\bBearer\s+\S+/g;
const KEYLIKE_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,})\b/g;

/** One-line, secret-scrubbed, length-capped label for a check name. */
export function sanitizeName(value, max = 80) {
  return String(value ?? '')
    .replace(SECRET_RE, '$1[REDACTED]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(KEYLIKE_RE, '[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function failureName(f) {
  if (typeof f === 'string') return sanitizeName(f);
  return sanitizeName(f?.name ?? f?.cmd ?? 'check');
}

function failureExitCode(f) {
  const n = Number(typeof f === 'object' && f ? f.exitCode : NaN);
  return Number.isFinite(n) ? n : null;
}

/**
 * Build the structured evidence packet. Deliberately drops: goal text,
 * raw check output, any free text supplied by the worker. Accepts failure
 * entries as {name, exitCode} objects or plain name strings.
 */
export function buildEvidencePacket(input = {}) {
  const failures = Array.isArray(input.failures) ? input.failures : [];
  const waiting = Array.isArray(input.waitingOnHuman) ? input.waitingOnHuman : [];
  const rejected = Array.isArray(input.rejected) ? input.rejected : [];
  const trend = (Array.isArray(input.failedTrend) ? input.failedTrend : [])
    .map((n) => Number(n)).filter((n) => Number.isFinite(n)).slice(-8);
  return {
    v: 1,
    taskId: sanitizeName(input.taskId ?? 'unknown', 64).replace(/[^\w.-]/g, '') || 'unknown',
    score: Number.isFinite(Number(input.score)) ? Number(input.score) : null,
    threshold: Number.isFinite(Number(input.threshold)) ? Number(input.threshold) : 90,
    passed: Number.isFinite(Number(input.passed)) ? Number(input.passed) : null,
    total: Number.isFinite(Number(input.total)) ? Number(input.total) : null,
    failingNames: failures.slice(0, 5).map(failureName),
    failingExitCodes: failures.slice(0, 5).map(failureExitCode),
    failingCount: failures.length,
    waitingNames: waiting.slice(0, 5).map((w) => sanitizeName(w)),
    waitingCount: waiting.length,
    rejectedCount: rejected.length,
    round: Number.isFinite(Number(input.round)) ? Number(input.round) : null,
    maxRounds: Number.isFinite(Number(input.maxRounds)) ? Number(input.maxRounds) : null,
    same: Number.isFinite(Number(input.same)) ? Number(input.same) : 1,
    failedTrend: trend,
    budgetExceeded: input.budgetExceeded === true,
  };
}

export function packetText(p) {
  return [
    'orchestrator packet v1 (structured evidence only)',
    `task=${p.taskId} score=${p.score ?? '?'}/${p.threshold} passed=${p.passed ?? '?'}/${p.total ?? '?'}`,
    `failing=${p.failingCount} [${p.failingNames.join(', ')}] exit_codes=[${p.failingExitCodes.map((c) => c ?? '?').join(',')}]`,
    `waiting_human=${p.waitingCount} rejected_checks=${p.rejectedCount}`,
    `round=${p.round ?? '?'}/${p.maxRounds ?? '?'} same_failure_rounds=${p.same}`,
    `failed_trend=${p.failedTrend.length ? p.failedTrend.join('>') : '?'}`,
    `budget_exceeded=${p.budgetExceeded}`,
    'Numbers and check names only. No narrative evidence exists in this packet.',
  ].join('\n');
}

/**
 * Gate a raw Vega/Laya answer. Returns {ok, why}. Approval-grade acceptance
 * (route=auto singleton) is deliberately stricter than the advisor's 0.60
 * print threshold: a tied or multi-option prediction set never steers.
 */
export function acceptVegaChoice(raw, { minConfidence = 0.5, validChoices } = {}) {
  if (!raw || typeof raw !== 'object') return { ok: false, why: 'no-answer' };
  if (raw.error) return { ok: false, why: 'transport-error' };
  const valid = validChoices ?? NEXT_ACTIONS;
  const choiceOk = valid instanceof Set ? valid.has(raw.choice) : Array.isArray(valid) ? valid.includes(raw.choice) : raw.choice in valid;
  if (!choiceOk) return { ok: false, why: 'no-choice' };
  if (raw.abstain === true) return { ok: false, why: 'abstain' };
  if (raw.unbound === true) return { ok: false, why: 'unbound' };
  const ps = raw.predictionSet ?? raw.prediction_set;
  if (Array.isArray(ps) && !(ps.length === 1 && ps[0] === raw.choice)) {
    return { ok: false, why: 'prediction-set-not-singleton' };
  }
  const confidence = Number(raw.confidence ?? 0);
  if (raw.route != null) {
    if (raw.route !== 'auto') return { ok: false, why: `route-${raw.route}` };
    if (confidence < minConfidence) return { ok: false, why: 'confidence' };
    return { ok: true, why: 'route-auto-singleton' };
  }
  // No route fields = classic-encoder-shaped answer. Under the Vega-only
  // default such answers never steer (grill verdict: their gated commits
  // measured 2/6 right); the deterministic fallback covers them.
  return { ok: false, why: 'no-route-fields' };
}

/** Deterministic fallback from the packet alone (same >= 2 -> change tack). */
export function deterministicAction(packet) {
  if (packet.budgetExceeded) return 'escalate-human';
  if (packet.waitingCount > 0 && packet.failingCount === 0) return 'escalate-human';
  if (packet.same >= 2) return 'change-strategy';
  return 'continue-fix';
}

// Circuit breaker (module state, mirrors laya-advisor's): 3 consecutive
// transport failures open it for 60s; deterministic fallback covers the gap.
let transportFailures = 0;
let breakerUntil = 0;
export function resetOrchestratorBreaker() { transportFailures = 0; breakerUntil = 0; }
export function orchestratorBreakerState() { return { transportFailures, open: Date.now() < breakerUntil }; }

// Compact, honest record of what Vega returned (rich signals preserved so
// callers/ledgers can audit why a verdict was accepted, withheld, or errored).
function compactVega(raw, accepted) {
  const v = raw && typeof raw === 'object' ? raw : {};
  return {
    accepted: Boolean(accepted?.ok),
    why: accepted?.why ?? null,
    choice: v.choice ?? null,
    confidence: Number(v.confidence ?? 0),
    probabilities: v.probabilities ?? null,
    route: v.route ?? null,
    routeReason: v.routeReason ?? v.route_reason ?? null,
    abstain: v.abstain ?? null,
    unbound: v.unbound ?? null,
    predictionSet: v.predictionSet ?? v.prediction_set ?? null,
    settleSteps: v.settleSteps ?? v.settle_steps ?? null,
    scores: v.scores ?? null,
    scoresSource: v.scoresSource ?? v.scores_source ?? null,
    model: v.model ?? null,
    routing: v.routing ?? null,
    error: v.error ?? null,
  };
}

// Retry budget for withheld verdicts: bounded so a flaky/abstaining judge can
// never multiply latency or calls without limit (default 0 = single call).
function retryBudget(opts) {
  const n = Number(opts?.retries);
  return Number.isFinite(n) ? Math.max(0, Math.min(3, Math.floor(n))) : 0;
}

/**
 * Decide the next loop action. ask is injectable for tests.
 * opts.proposal records the LLM side of the dual-engine exchange; the return
 * carries both `proposal` and the full compact `vega` verdict + `uncertain`.
 * Returns {action, source, choice, confidence, route, why, proposal, vega,
 * uncertain}. action is never a done verdict.
 */
export async function decideNextAction(packet, opts = {}) {
  const proposal = opts.proposal ?? null;
  const fallback = (why, extra = {}) => ({
    action: deterministicAction(packet),
    source: extra.source || 'deterministic-fallback',
    choice: extra.choice ?? null,
    confidence: extra.confidence ?? 0,
    route: extra.route ?? null,
    why,
    proposal,
    vega: extra.vega ?? null,
    uncertain: extra.uncertain === true,
  });
  if (opts.enabled === false || process.env.STEROIDS_ORCHESTRATOR_LAYA === '0') {
    return fallback('disabled', { source: 'deterministic', uncertain: false });
  }
  // Human-needed is knowable without spending a Vega call (and its latency).
  if (packet.waitingCount > 0 && packet.failingCount === 0) {
    return fallback('waiting-on-human', { source: 'deterministic', uncertain: false });
  }
  if (packet.budgetExceeded) return fallback('budget-exceeded', { source: 'deterministic', uncertain: false });
  if (Date.now() < breakerUntil) return fallback('breaker-open', { uncertain: true });

  const ask = opts.ask || askChoice;
  const maxAttempts = 1 + retryBudget(opts);
  let raw = null;
  let accepted = { ok: false, why: 'no-answer' };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      raw = await ask({
        stateText: packetText(packet),
        instructions: 'Choose the next action from numbers and check names only. Cannot-judge is correct when the evidence is insufficient.',
        criteria: NEXT_ACTIONS,
        question: 'orchestrator_next',
        model: 'vega',
        timeoutMs: opts.timeoutMs ?? 15000,
        fastFail: true,
      });
    } catch (e) {
      raw = { error: String(e?.message ?? e) };
    }
    accepted = acceptVegaChoice(raw, opts);
    // Retry only withheld verdicts (including transport errors). An accepted
    // choice stops immediately, including cannot-judge D.
    if (accepted.ok) break;
  }
  const vega = compactVega(raw, accepted);
  if (raw?.error) {
    transportFailures += 1;
    if (transportFailures >= 3) breakerUntil = Date.now() + 60000;
  }
  const base = {
    choice: raw?.choice ?? null,
    confidence: Number(raw?.confidence ?? 0),
    route: raw?.route ?? null,
    proposal,
    vega,
    uncertain: !accepted.ok,
  };
  if (!accepted.ok) return fallback(accepted.why, base);
  if (raw.choice === 'D') return fallback('cannot-judge', { ...base, source: 'cannot-judge-fallback', uncertain: false });
  transportFailures = 0;
  return {
    action: ACTION_OF_CHOICE[raw.choice],
    source: 'vega',
    ...base,
    uncertain: false,
    why: accepted.why,
  };
}

export function orchestratorLine(decision, threshold = 90) {
  if (!decision) return null;
  const via = decision.choice ? `, Vega ${decision.choice}` : '';
  const why = decision.why ? `, ${decision.why}` : '';
  const uncertain = decision.uncertain === true ? ', uncertain' : '';
  return `Orchestrator: ${decision.action} (${decision.source}${via} conf=${Math.round((decision.confidence ?? 0) * 100)}%${why}${uncertain}) — ${ACTION_LABELS[decision.action] || ''}. This is a next-action steer, never a done verdict: only >=${threshold} on executed checks may pass.`;
}
