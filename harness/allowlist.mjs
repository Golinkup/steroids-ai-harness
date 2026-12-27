// allowlist.mjs — S2: per-contract tool allowlist enforcement.
//
// A contract can declare which tools the agent may call:
//   { "tool_allowlist": ["read", "write", "list"] }
//   { "allowlist": { "tools": ["read"] } }        (equivalent shape)
//
// Semantics (pinned by evals/tool-allowlist.test.mjs):
//   * a tool whose name is in the allowlist passes
//   * a tool not in the allowlist is recorded as a violation — never dropped
//     silently, and never executed-then-allowed after the fact
//   * with no allowlist at all, everything is denied by default ("no-allowlist")
//
// Violations are recorded like failed checks: every refusal produces one record
// { tool, allowed:false, reason, at } that the caller's `record` sink receives
// (default: an in-memory list a report can render). The module is pure — no
// I/O, no process state, no dependencies — so the enforcement plugin, the CLI
// tool-call path, and tests all share one copy of the decision.
//
// The allow-all entry "*" is an explicit contract choice; absence of an
// allowlist is NOT allow-all (deny by default, fail closed).

/** Reason codes a violation can carry. */
export const ALLOW_DENY_REASONS = Object.freeze({
  NOT_IN_LIST: "not-in-allowlist",
  NO_ALLOWLIST: "no-allowlist",
  BAD_INPUT: "bad-input",
});

/**
 * Normalize a contract allowlist declaration. Accepts:
 *   undefined/null            -> { present:false, list:[], reason:"no-allowlist" }
 *   ["read", "write"]         -> { present:true,  list:["read","write"] }
 *   { tools: ["read"] }       -> same
 *   []                        -> { present:true,  list:[], reason:"no-allowlist" } (deny-by-default)
 * Non-array garbage is rejected loudly: a malformed allowlist must never read
 * as "everything allowed".
 */
export function normalizeAllowlist(value) {
  if (value === undefined || value === null) {
    return { present: false, list: [], reason: ALLOW_DENY_REASONS.NO_ALLOWLIST };
  }
  const raw = Array.isArray(value) ? value : (Array.isArray(value.tools) ? value.tools : null);
  if (!raw) {
    throw new Error("allowlist: expected an array of tool names or { tools: [...] }");
  }
  const list = raw.map((t) => String(t));
  if (!list.length) {
    return { present: true, list: [], reason: ALLOW_DENY_REASONS.NO_ALLOWLIST };
  }
  return { present: true, list };
}

/**
 * Read the allowlist out of a contract object. Accepts the documented shapes:
 *   { tool_allowlist: ["read"] }
 *   { allowlist: ["read"] } / { allowlist: { tools: ["read"] } }
 *   { tools: ["read"] }  (the shape shown in docs/tool-allowlist.md)
 * `tool_allowlist` wins when several are present.
 */
export function contractAllowlist(contract) {
  const c = contract && typeof contract === "object" ? contract : {};
  const value = c.tool_allowlist !== undefined
    ? c.tool_allowlist
    : (c.allowlist !== undefined ? c.allowlist : c.tools);
  return normalizeAllowlist(value);
}

/**
 * Contract tool-allowlist decision (pure).
 * @param {string} toolName
 * @param {string[]|{tools:string[]}} [allowlist] normalized or raw list
 * @returns {{tool:string, allowed:boolean, reason:string|null, violation?:object}}
 */
export function toolDecision(toolName, allowlist) {
  const name = typeof toolName === "string" ? toolName : String(toolName ?? "");
  let list;
  try {
    list = normalizeAllowlist(allowlist).list;
  } catch {
    return {
      tool: name,
      allowed: false,
      reason: ALLOW_DENY_REASONS.BAD_INPUT,
      violation: { tool: name, allowed: false, reason: ALLOW_DENY_REASONS.BAD_INPUT, at: null },
    };
  }
  if (list.includes("*")) return { tool: name, allowed: true, reason: null };
  if (list.includes(name)) return { tool: name, allowed: true, reason: null };
  const reason = list.length ? ALLOW_DENY_REASONS.NOT_IN_LIST : ALLOW_DENY_REASONS.NO_ALLOWLIST;
  return {
    tool: name,
    allowed: false,
    reason,
    // A denial is always a recordable violation — never a silent drop.
    violation: { tool: name, allowed: false, reason, at: null },
  };
}

/**
 * Stateful enforcer for one allowlist. `record(violation)` is called for every
 * denial (like a failed check); the default sink collects into an array the
 * caller can render. `now` is injectable for hermetic tests.
 */
export function createAllowlistEnforcer({ allowlist, record, now } = {}) {
  const normalized = normalizeAllowlist(allowlist);
  const violations = [];
  const sink = typeof record === "function" ? record : (v) => violations.push(v);
  const stamp = () => (typeof now === "function" ? now() : new Date().toISOString());

  return {
    allowlist: normalized,
    /** Decide one tool call; records the violation on denial. */
    check(toolName) {
      const decision = toolDecision(toolName, normalized.list);
      if (!decision.allowed) {
        const violation = { ...decision.violation, at: stamp() };
        sink(violation);
        return { ...decision, violation };
      }
      return decision;
    },
    /** Everything recorded so far (denials only; passes are not stored). */
    violations() {
      return violations.slice();
    },
    summary() {
      const byReason = {};
      for (const v of violations) byReason[v.reason] = (byReason[v.reason] || 0) + 1;
      return { total: violations.length, byReason };
    },
  };
}

/**
 * One-shot enforcement for CLI/plugin callers: load the allowlist from a
 * contract and decide one tool call. Returns the same decision shape plus the
 * contract-level allowlist that was used, so a denial message can explain why.
 */
export function enforceToolCall({ contract, tool, record, now } = {}) {
  const normalized = contractAllowlist(contract);
  // normalized.list is [] when no allowlist exists — toolDecision maps that
  // to "no-allowlist" (deny by default), exactly like an absent declaration.
  const enforcer = createAllowlistEnforcer({ allowlist: normalized.list, record, now });
  const decision = enforcer.check(tool);
  return {
    ...decision,
    allowlist: normalized.present ? normalized.list : null,
    summary: enforcer.summary(),
  };
}

/** One text line for a denial, for reports/hook reasons. */
export function violationLine(violation) {
  const v = violation && typeof violation === "object" ? violation : {};
  const why = v.reason === ALLOW_DENY_REASONS.NO_ALLOWLIST
    ? "contract declares no tool allowlist (deny by default)"
    : v.reason === ALLOW_DENY_REASONS.BAD_INPUT
      ? "contract allowlist is malformed"
      : "tool not in contract allowlist";
  return `tool ${String(v.tool ?? "?")} denied: ${why}${v.at ? ` at ${v.at}` : ""}`;
}