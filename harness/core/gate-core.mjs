// gate-core.mjs — shared gate text / state for harness and Cline
import { activeState as activeStateFromScore } from '../../../evals/harness-score.mjs';
const GATE_TTL_MS = 15 * 60 * 1000;

// Reuse the single source of truth for active state.
export function activeState(sessionID = null) {
  return activeStateFromScore(sessionID);
}

export function gateText(sessionID = null) {
  const state = activeState(sessionID);
  if (!state.active) return 'NO HARNESS TASK ACTIVE';
  const { score, threshold, below } = state;
  return `GATE ${below ? 'CLOSED' : 'OPEN'} ${score}/${threshold} ${below ? '-> 1' : 'complete'}`;
}

export function describeGate(sessionID = null) {
  const state = activeState(sessionID);
  if (!state.active) return 'Gate inactive';
  return `Task ${state.task.id}: ${state.score}/${state.threshold} ${state.below ? 'below' : 'at/above'} threshold`;
}
