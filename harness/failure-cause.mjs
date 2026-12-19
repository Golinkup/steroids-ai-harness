// failure-cause.mjs — wave-15 M1 policy engine: classify WHY a goal hit its
// attempt cap, and guard that a machine re-pin can only STRENGTHEN checks.
// Pure module: no fs, no env, no side effects — hermetic tests import it
// directly; steroids-worker.mjs and steroids-queue.mjs import it statically.
//
// classifyCause() reads the worker's lastFailures[id] (root cause first: the
// brain stderr tail when the brain step died, then the executed-check failure
// strings). INFRA causes (quota/429, proxy/network down, timeouts/SIGTERM,
// upstream 5xx) are worth one more attempt after the infra recovers; TASK
// causes (checks genuinely failing on content) and UNKNOWN (no failure memory)
// must park for a human. The caller enforces the ceiling — this module decides
// cause only, never unconditionally.

// Infra signature table. Entry 0 is byte-identical to brain.mjs's RATE regex
// (END-TO-END-AUDIT M1: "same RATE regex as brain.mjs"); the rest extend it to
// the observed infra failure classes (ETIMEDOUT/proxy-down/SIGTERM drift).
export const INFRA_CAUSE_TABLE = [
  ["rate-quota", /429|rate.?limit|quota|too many requests|exceeded|capacity|overloaded/i],
  ["network-down", /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|socket hang up|fetch failed|proxy/i],
  ["timeout-kill", /\bSIGTERM\b|\bSIGKILL\b|\btimeout\b|\btimed out\b|deadline exceeded/i],
  ["upstream-5xx", /\b50[234]\b|bad gateway|service unavailable|upstream/i],
];

const textOf = (failures) => (Array.isArray(failures) ? failures : [failures])
  .filter((x) => typeof x === "string").join("\n").trim();

/** { cause: "infra"|"task"|"unknown", pattern: string|null }. Empty memory is
 *  UNKNOWN (fail closed -> park), never infra: no evidence, no release. */
export function classifyDetail(failures) {
  const text = textOf(failures);
  if (!text) return { cause: "unknown", pattern: null };
  for (const [pattern, re] of INFRA_CAUSE_TABLE) if (re.test(text)) return { cause: "infra", pattern };
  return { cause: "task", pattern: null };
}

/** The pure cause class: "infra" | "task" | "unknown". */
export const classifyCause = (failures) => classifyDetail(failures).cause;

/** Pure policy decision for a cap event: only infra + under the per-window
 *  ceiling may auto-release. `used`/`maxAutoRelease` are the caller's counter
 *  state; maxAutoRelease<=0 is the kill switch (always park). */
export function decideAutoRelease(failures, used, maxAutoRelease) {
  const detail = classifyDetail(failures);
  if (detail.cause !== "infra") return { release: false, cause: detail.cause };
  if (!Number.isFinite(maxAutoRelease) || maxAutoRelease <= 0) return { release: false, cause: detail.cause, reason: "disabled" };
  if (used >= maxAutoRelease) return { release: false, cause: detail.cause, reason: "ceiling" };
  return { release: true, cause: detail.cause, pattern: detail.pattern };
}

/** Strengthen-only guard for machine re-pins: every original check must
 *  survive verbatim (trim-normalized). Identical or superset = strengthened;
 *  any dropped or altered check = weakening -> refuse. Order-insensitive. */
export function isStrengthened(originalChecks = [], candidateChecks = []) {
  const norm = (cs) => new Set((Array.isArray(cs) ? cs : []).map((c) => String(c).trim()));
  const next = norm(candidateChecks);
  for (const c of norm(originalChecks)) if (!next.has(c)) return false;
  return true;
}
