// evals/tool-allowlist.test.mjs — FEATURES #7: contract tool-allowlist semantics.
// WAVE-8: PINS-PLANNED — no enforcement code exists; pins planned semantics only.
//
// Pure logic (no imports beyond node:test / node:assert):
//   * a tool whose name is in the allowlist passes
//   * a tool not in the allowlist is recorded as a violation — never dropped
//   * with no allowlist at all, everything is denied by default
//
// Shape of a recorded violation:
//   { tool, allowed: false, reason: "not-in-allowlist" | "no-allowlist" }

import { test } from "node:test";
import assert from "node:assert/strict";

/** Contract tool-allowlist decision (pure logic). */
function toolDecision(toolName, allowlist) {
  const list = Array.isArray(allowlist) ? allowlist : [];
  if (list.includes(toolName)) return { tool: toolName, allowed: true, reason: null };
  return {
    tool: toolName,
    allowed: false,
    reason: list.length ? "not-in-allowlist" : "no-allowlist",
  };
}

const ALLOWLIST = ["read", "write", "list"];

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
