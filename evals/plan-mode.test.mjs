// evals/plan-mode.test.mjs — plan-mode semantics.
//
// Pure logic (no imports beyond node:test / node:assert):
//   * edits are blocked while the plan is unapproved
//   * edits are allowed after the plan is approved
//   * with no approval record at all, edits are denied by default
//
// Shape of a decision:
//   { allowed, blocked, reason }
// reason is null when allowed, otherwise
//   "no-approval-record" | "plan-unapproved" | "plan-rejected"

import { test } from "node:test";
import assert from "node:assert/strict";

const EDIT_ACTIONS = new Set(["edit", "write", "create", "delete", "apply_patch"]);

function isEditAction(action) {
  return EDIT_ACTIONS.has(action);
}

/**
 * Plan-mode edit decision (pure logic).
 *
 * @param approval  Approval record for the plan, e.g.
 *                  { status: "approved" } / { status: "pending" },
 *                  or null/undefined when no record exists.
 * @param action    Requested action; defaults to "edit".
 */
function planEditDecision(approval, action = "edit") {
  // Non-edits (reads, research) are not gated by plan approval.
  if (!isEditAction(action)) {
    return { allowed: true, blocked: false, reason: null };
  }

  // Deny-by-default: no approval record exists -> blocked.
  if (!approval || typeof approval !== "object") {
    return { allowed: false, blocked: true, reason: "no-approval-record" };
  }

  // Approved plan -> edits allowed.
  if (approval.status === "approved" || approval.approved === true) {
    return { allowed: true, blocked: false, reason: null };
  }

  // Explicit rejection is distinct from merely-unapproved.
  if (approval.status === "rejected") {
    return { allowed: false, blocked: true, reason: "plan-rejected" };
  }

  // Any other record (pending/draft/unapproved, or no status at all)
  // is an unapproved plan -> edits blocked. Approval is never assumed.
  return { allowed: false, blocked: true, reason: "plan-unapproved" };
}

test("plan mode: edits are blocked while plan is unapproved", () => {
  for (const plan of [
    { status: "pending" },
    { status: "unapproved" },
    { status: "draft" },
    { approved: false },
    {},
  ]) {
    const d = planEditDecision(plan, "edit");
    assert.equal(d.allowed, false);
    assert.equal(d.blocked, true);
    assert.equal(d.reason, "plan-unapproved");
  }
});

test("plan mode: edits are blocked when plan is rejected", () => {
  const d = planEditDecision({ status: "rejected" }, "write");
  assert.equal(d.allowed, false);
  assert.equal(d.blocked, true);
  assert.equal(d.reason, "plan-rejected");
});

test("plan mode: edits are allowed after approval", () => {
  for (const plan of [{ status: "approved" }, { approved: true }]) {
    const d = planEditDecision(plan, "edit");
    assert.equal(d.allowed, true);
    assert.equal(d.blocked, false);
    assert.equal(d.reason, null);
  }
});

test("plan mode: deny-by-default when no approval record exists", () => {
  for (const plan of [undefined, null]) {
    const d = planEditDecision(plan, "edit");
    assert.equal(d.allowed, false);
    assert.equal(d.blocked, true);
    assert.equal(d.reason, "no-approval-record");
  }
  // Omitting the record entirely behaves the same.
  const d = planEditDecision(undefined);
  assert.equal(d.allowed, false);
  assert.equal(d.reason, "no-approval-record");
});

test("plan mode: non-edit actions are not blocked by an unapproved plan", () => {
  const d = planEditDecision({ status: "pending" }, "read");
  assert.equal(d.allowed, true);
  assert.equal(d.blocked, false);
  assert.equal(d.reason, null);
});
