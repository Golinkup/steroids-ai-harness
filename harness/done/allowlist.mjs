// allowlist.mjs — S2: the per-contract tool allowlist, enforced outcome-side.
//
// A contract may declare "tool_allowlist": ["read", "write", ...] — the tools
// the agent may call for that contract. Every observed tool call is recorded
// (recordToolCall — an enforcement plugin, a `done loop` wrapper, or any shim
// that can see the agent's tool traffic). At stop/verify time the recorded
// calls are checked against the allowlist and any violation is folded into
// the report like a failed check: it blocks the stop and lands in the ledger.
//
// Why outcome-side: subagent and MCP hook blocks are silently dropped by hook
// systems (ROADMAP S2 / COMPETITORS.md). A recorded violation cannot be
// dropped — the stop decision re-derives it from the log every time.
//
// No allowlist = a no-op: no report row, no verdict change, never an error.
// This module never denies a tool live; it records what happened and lets the
// executed contract decide. Zero dependencies beyond node: builtins.

import fs from "node:fs";
import path from "node:path";

/** Recorded calls live with the other harness state. Mirrors contract.mjs's
 *  stateDir() on purpose: importing it here would create a contract.mjs ↔
 *  allowlist.mjs cycle (contract.mjs imports normalizeToolAllowlist). */
const callsFile = (root) => path.join(root, ".steroids", "tool-calls.jsonl");

/** The id of the synthetic report row the allowlist folds into a verify report. */
export const ALLOWLIST_RESULT_ID = "tool-allowlist";

/**
 * Validate + normalise the contract's `tool_allowlist` field.
 * Absent (or null) → { allowlist: null } — inapplicable, no error, no-op.
 * An array of tool names → trimmed, de-duplicated list (an explicit [] is
 * kept: the human meant "no tools allowed", so every recorded call violates).
 * Any other shape is a contract error, like every other malformed field.
 */
export function normalizeToolAllowlist(raw) {
  if (raw === undefined || raw === null) return { allowlist: null, errors: [] };
  if (!Array.isArray(raw)) return { allowlist: null, errors: ['"tool_allowlist" must be an array of tool names'] };
  const errors = [];
  const seen = new Set();
  const out = [];
  raw.forEach((t, i) => {
    if (typeof t !== "string" || !t.trim()) { errors.push(`"tool_allowlist"[${i}] must be a non-empty string`); return; }
    const name = t.trim();
    if (!seen.has(name)) { seen.add(name); out.push(name); }
  });
  return { allowlist: out, errors };
}

/**
 * One tool call against the allowlist (pure).
 * allowlist null → allowed (no-op: an inapplicable allowlist never blocks).
 * A call with no usable tool name fails closed — a recorded call we cannot
 * name is a recorded violation, not a free pass.
 */
export function toolCallVerdict(tool, allowlist) {
  if (!Array.isArray(allowlist)) return { tool: String(tool ?? ""), allowed: true, reason: null };
  const name = String(tool ?? "").trim();
  if (name && allowlist.includes(name)) return { tool: name, allowed: true, reason: null };
  return {
    tool: name,
    allowed: false,
    reason: `tool "${name || "(unknown)"}" is not in the contract's tool_allowlist [${allowlist.join(", ") || "nothing"}]`,
  };
}

/** Record one observed tool call (append-only .steroids/tool-calls.jsonl).
 *  Never throws: recording is best-effort, like the ledger. */
export function recordToolCall(root, call) {
  try {
    const row = { ts: new Date().toISOString(), ...(call && typeof call === "object" ? call : { tool: String(call ?? "") }) };
    fs.mkdirSync(path.dirname(callsFile(root)), { recursive: true });
    fs.appendFileSync(callsFile(root), `${JSON.stringify(row)}\n`);
    return true;
  } catch { return false; }
}

/** Read the recorded calls. Missing file or garbage lines → skip, never throw. */
export function readToolCalls(root) {
  try {
    return fs.readFileSync(callsFile(root), "utf8")
      .split("\n")
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && typeof e === "object");
  } catch { return []; }
}

/**
 * Fold the allowlist into a verify report like a failed check (in place, and
 * returned). No allowlist → the report is untouched (a true no-op). With one:
 *   • violations  → one failing row naming every distinct disallowed tool
 *   • clean       → one passing row ("N recorded tool call(s), all within…")
 * The verdict is re-derived with the same precedence verifyContract uses
 * (fail beats unverifiable beats pass), so a violation alone turns
 * DONE_PASS into DONE_FAIL and blocks the stop.
 */
export function applyToolAllowlist(report, { allowlist, calls = [] } = {}) {
  if (!report || !Array.isArray(allowlist)) return report;
  const bad = [...new Map(
    (Array.isArray(calls) ? calls : [])
      .map((c) => toolCallVerdict(c && typeof c === "object" ? c.tool : c, allowlist))
      .filter((v) => !v.allowed)
      .map((v) => [v.tool || "(unknown)", v]),
  ).values()];
  const list = allowlist.join(", ") || "nothing";
  report.results.push(bad.length
    ? {
      id: ALLOWLIST_RESULT_ID, type: "allowlist", label: bad.map((v) => v.tool || "(unknown)").join(", "), ms: 0,
      status: "fail",
      detail: `${bad.length} recorded tool call(s) outside tool_allowlist: ${bad.map((v) => `"${v.tool || "(unknown)"}"`).join(", ")} — allowed: [${list}]`,
    }
    : {
      id: ALLOWLIST_RESULT_ID, type: "allowlist", label: "tool allowlist", ms: 0,
      status: "pass",
      detail: `${Array.isArray(calls) ? calls.length : 0} recorded tool call(s), all within tool_allowlist [${list}]`,
    });
  report.verdict = report.results.some((r) => r.status === "fail") ? "DONE_FAIL"
    : report.results.some((r) => r.status === "unverifiable") ? "DONE_UNVERIFIABLE" : "DONE_PASS";
  return report;
}