// Cheap-first judging (ROADMAP V5): deterministic evidence checks run BEFORE
// any LLM-judge call. When the deterministic layer already decides the
// outcome — a critical violation, a failed executed check, or every check
// green — the judges are skipped entirely: no tokens, no latency, and no
// model opinion that could contradict executed evidence. The judges remain
// the fallback for when the deterministic layer is silent (no results to
// decide with). Pure logic; EvaluationHarness.runCase wires it in.

/**
 * Decide whether deterministic results already settle the case.
 * - a critical violation decides FAIL (zero tolerance, like the gate),
 * - any failed deterministic check decides FAIL (determineOutcome already
 *   fails such a case, so a judge call could not change the verdict),
 * - no deterministic results at all: nothing to decide with, judges run,
 * - every check green decides PASS.
 */
export function cheapFirstVerdict(codeEvals = [], criticalViolations = []) {
  if (Array.isArray(criticalViolations) && criticalViolations.some((v) => v?.severity === 'critical')) {
    return { decided: true, verdict: 'fail', reason: 'critical violation — zero tolerance', score: 0 };
  }
  if (!Array.isArray(codeEvals) || codeEvals.length === 0) {
    return { decided: false, verdict: null, reason: 'no deterministic checks ran', score: null };
  }
  const failed = codeEvals.filter((e) => e?.passed !== true);
  if (failed.length) {
    return {
      decided: true,
      verdict: 'fail',
      reason: `${failed.length}/${codeEvals.length} deterministic checks failed`,
      failed: failed.map((e) => e?.name ?? 'unknown'),
      score: 0,
    };
  }
  return { decided: true, verdict: 'pass', reason: `all ${codeEvals.length} deterministic checks passed`, score: 1 };
}

/**
 * Run the judges cheap-first: the deterministic verdict is computed first,
 * and the LLM/agent judges are called only when the checks do not decide.
 * Returns the (possibly skipped) judge results plus the cheap-first verdict
 * so the caller can record why no judge ran. `cheapFirst: false` is the
 * escape hatch that keeps the old always-judge behaviour for a case.
 */
export async function judgeAfterCheapFirst({ caseDef, execution, codeEvals, criticalViolations, llmJudge = null, agentJudge = null, cheapFirst = true }) {
  const verdict = cheapFirstVerdict(codeEvals, criticalViolations);
  if (cheapFirst && verdict.decided) {
    return { llmJudge: undefined, agentJudge: undefined, cheapFirst: { ...verdict, judgesSkipped: true } };
  }
  return {
    llmJudge: llmJudge ? await llmJudge.judge(caseDef, execution) : undefined,
    agentJudge: agentJudge ? await agentJudge.judge(caseDef, execution) : undefined,
    cheapFirst: { ...verdict, judgesSkipped: false },
  };
}