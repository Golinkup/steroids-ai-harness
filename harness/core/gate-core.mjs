// gate-core.mjs — shared gate text / state for harness and Cline
import { importLib } from '../paths.mjs';

// ../../.. consumer: evals/ sits at the repo root here and in ~/ on a host. paths.mjs
// resolves it from its own location, so this works from either layout.
const { activeState: activeStateFromScore } = await importLib('evals/harness-score.mjs');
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
