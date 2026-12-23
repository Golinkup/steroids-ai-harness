// loop-wall.mjs — the wall (spawnSync timeout) around the brain, shared by
// scripts/work-loop.mjs and scripts/loop-agent.mjs so the runner and the
// agent can never disagree about it.
//
// The wall must cover the brain's own retry budget: scripts/brain.mjs makes
// up to 3 attempts with 1s then 2s backoff, so 3 x BRAIN_TIMEOUT_MS + 3000
// (~= 603s with the 200s default). A wall under that budget kills a brain
// that is still legitimately retrying — the old hardcoded 240s wall in
// work-loop.mjs truncated healthy-but-slow brain runs that way.
//
// LOOP_AGENT_TIMEOUT_MS overrides everything (the operator/test escape
// hatch); the 660000 floor keeps the historical default when BRAIN_TIMEOUT_MS
// is unset. BRAIN_TIMEOUT_MS defaults to the same 200000 brain.mjs uses, so
// raising it grows the walls with the budget instead of truncating it.
export const BRAIN_BACKOFF_MS = 3000; // brain.mjs waits 1s then 2s between attempts
export const WALL_FLOOR_MS = 660000;

export function wallMs(env = process.env) {
  const override = Number(env.LOOP_AGENT_TIMEOUT_MS);
  if (Number.isFinite(override) && override > 0) return override;
  const brainTimeout = Number(env.BRAIN_TIMEOUT_MS) || 200000; // brain.mjs default
  return Math.max(WALL_FLOOR_MS, 3 * brainTimeout + BRAIN_BACKOFF_MS);
}
