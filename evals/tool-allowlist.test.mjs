// evals/tool-allowlist.test.mjs — S2: contract tool-allowlist enforcement.
// WAVE-8 pinned the planned semantics; this file now tests the REAL module
// (harness/allowlist.mjs) — the pins below are unchanged, so the planned
// contract is still honored, and the enforcer/contract-shape behavior is added.
//
// Pure logic (no imports beyond node:test / node:assert / the module):
//   * a tool whose name is in the allowlist passes
//   * a tool not in the allowlist is recorded as a violation — never dropped
//   * with no allowlist at all, everything is denied by default
//
// Shape of a recorded violation:
//   { tool, allowed: false, reason: "not-in-allowlist" | "no-allowlist", at }

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOW_DENY_REASONS,
  contractAllowlist,
  createAllowlistEnforcer,
  enforceToolCall,
  normalizeAllowlist,
  toolDecision,
  violationLine,
} from "../harness/allowlist.mjs";

const ALLOWLIST = ["read", "write", "list"];

// ─── pinned semantics (WAVE-8, unchanged) ───────────────────────────────────

test("in-list tool passes with no violation", () => {
  const d = toolDecision("read", ALLOWLIST);
  assert.equal(d.allowed, true);
  assert.equal(d.reason, null);
  assert.equal(d.violation, undefined);
});

test("out-of-list tool is recorded as a violation and never dropped", () => {
  const d = toolDecision("delete", ALLOWLIST);
  assert.equal(d.allowed, false);
  assert.equal(d.reason, "not-in-allowlist");
  // violation is recorded (present), never silently dropped
  assert.ok(d.tool === "delete");
  assert.ok(d.reason !== null);
  assert.equal(d.violation.tool, "delete");
  assert.equal(d.violation.allowed, false);
});

test("deny-by-default with no allowlist: everything denied, violations recorded", () => {
  const d = toolDecision("read", undefined);
  assert.equal(d.allowed, false);
  assert.equal(d.reason, "no-allowlist");
  const d2 = toolDecision("write", null);
  assert.equal(d2.allowed, false);
  assert.equal(d2.reason, "no-allowlist");
});

test("empty allowlist behaves as deny-by-default", () => {
  const d = toolDecision("read", []);
  assert.equal(d.allowed, false);
  assert.equal(d.reason, "no-allowlist");
});

// ─── normalization + contract shapes ────────────────────────────────────────

test("normalizeAllowlist accepts array and { tools: [...] } shapes", () => {
  assert.deepEqual(normalizeAllowlist(["read"]).list, ["read"]);
  assert.equal(normalizeAllowlist({ tools: ["read"] }).present, true);
  assert.deepEqual(normalizeAllowlist({ tools: ["read"] }).list, ["read"]);
  assert.equal(normalizeAllowlist(undefined).present, false);
  assert.equal(normalizeAllowlist(undefined).reason, ALLOW_DENY_REASONS.NO_ALLOWLIST);
  // empty array is present-but-denying, not allow-all
  const empty = normalizeAllowlist([]);
  assert.equal(empty.present, true);
  assert.equal(empty.reason, ALLOW_DENY_REASONS.NO_ALLOWLIST);
});

test("normalizeAllowlist rejects malformed declarations loudly", () => {
  // A garbage allowlist must never read as "everything allowed".
  assert.throws(() => normalizeAllowlist({ tools: "read" }), /allowlist/);
  assert.throws(() => normalizeAllowlist(42), /allowlist/);
  const d = toolDecision("read", { tools: "read" });
  assert.equal(d.allowed, false);
  assert.equal(d.reason, ALLOW_DENY_REASONS.BAD_INPUT);
});

test("contractAllowlist reads tool_allowlist and allowlist keys", () => {
  assert.deepEqual(contractAllowlist({ tool_allowlist: ["read"] }).list, ["read"]);
  assert.deepEqual(contractAllowlist({ allowlist: ["read"] }).list, ["read"]);
  assert.deepEqual(contractAllowlist({ allowlist: { tools: ["read"] } }).list, ["read"]);
  // docs/tool-allowlist.md contract shape: { goal, tools: [...], checks }
  assert.deepEqual(contractAllowlist({ tools: ["read", "write"] }).list, ["read", "write"]);
  // tool_allowlist wins when both are present
  assert.deepEqual(contractAllowlist({ tool_allowlist: ["a"], allowlist: ["b"], tools: ["c"] }).list, ["a"]);
  assert.equal(contractAllowlist({}).present, false);
  assert.equal(contractAllowlist(null).present, false);
});

test('"*" is an explicit allow-all entry, not the absence of one', () => {
  assert.equal(toolDecision("anything", ["*"]).allowed, true);
  // ...but absence of an allowlist still denies everything
  assert.equal(toolDecision("anything", []).allowed, false);
});

// ─── enforcer: violations recorded like failed checks ───────────────────────

test("enforcer records every denial and passes allowed tools silently", () => {
  const fixed = "2026-12-23T00:00:00.000Z";
  const enforcer = createAllowlistEnforcer({
    allowlist: ALLOWLIST,
    now: () => fixed,
  });
  assert.equal(enforcer.check("read").allowed, true);
  assert.equal(enforcer.violations().length, 0, "passes are not recorded");

  const denied = enforcer.check("rm");
  assert.equal(denied.allowed, false);
  assert.equal(denied.violation.at, fixed);

  enforcer.check("exec");
  assert.equal(enforcer.violations().length, 2, "every denial is one record");
  assert.deepEqual(enforcer.summary(), {
    total: 2,
    byReason: { "not-in-allowlist": 2 },
  });
});

test("enforcer accepts an external record sink (failed-check style)", () => {
  const ledger = [];
  const enforcer = createAllowlistEnforcer({
    allowlist: ["read"],
    record: (v) => ledger.push(v),
    now: () => "t0",
  });
  enforcer.check("read");
  enforcer.check("delete");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].tool, "delete");
  assert.equal(ledger[0].reason, "not-in-allowlist");
});

test("enforceToolCall: one-shot decision from a contract", () => {
  const ok = enforceToolCall({ contract: { tool_allowlist: ["read"] }, tool: "read" });
  assert.equal(ok.allowed, true);
  assert.deepEqual(ok.allowlist, ["read"]);

  const denied = enforceToolCall({ contract: { tool_allowlist: ["read"] }, tool: "delete" });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, "not-in-allowlist");
  assert.equal(denied.summary.total, 1);

  const none = enforceToolCall({ contract: { goal: "no allowlist here" }, tool: "read" });
  assert.equal(none.allowed, false);
  assert.equal(none.reason, "no-allowlist");
  assert.equal(none.allowlist, null);
});

test("violationLine explains the denial", () => {
  const line = violationLine({ tool: "delete", reason: "not-in-allowlist", at: "t1" });
  assert.match(line, /tool delete denied/);
  assert.match(line, /not in contract allowlist/);
  assert.match(line, /t1/);
  const none = violationLine({ tool: "read", reason: "no-allowlist" });
  assert.match(none, /no tool allowlist/);
});