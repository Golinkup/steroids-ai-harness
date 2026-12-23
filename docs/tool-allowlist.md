# Steroids tool allowlist per contract

A contract states the goal and the checks that define done. A tool allowlist adds one more statement: which tools the agent may call while working on that contract. An in-list tool passes. An out-of-list call is recorded as a violation, never dropped. A contract that declares no allowlist is deny-by-default, so every tool call under it is refused and recorded.

## Why the list binds to the contract, not the agent

The goal text says what must be true and the checks prove it. Neither says which tools were used to get there. During an automated run the agent holds many tools, some wider than the task needs: a file writer on a read-only task, a network fetcher on an offline task, a shell with more reach than the workspace. Binding the tool set to the contract keeps the declared scope and the used scope inside one reviewable file.

Tool calls can also be blocked upstream, in a hook or an adapter wrapped around the agent. Those blocks are easy to lose. The hook drops the call, the run continues, and nothing downstream can tell that a wider call was attempted. The contract allowlist is checked at the audit layer instead, where the record survives the run.

## Where the list is declared

A contract is a JSON document holding a goal, checks, and limits. The allowlist is read from that same document, so it is reviewed and locked together with the rest of the contract:

```json
{
  "goal": "Summarize the audit findings in one page.",
  "tools": ["read", "write", "list"],
  "checks": [ ... ],
  "limits": { "max_blocks": 12, "timeout_s": 300 }
}
```

The semantics below are pinned by `evals/tool-allowlist.test.mjs`; wiring the field into the contract loader is the remaining step, tracked as [ROADMAP S2](../ROADMAP.md).

## The decision, in order

Every tool call receives exactly one decision, taken in this order:

1. The contract allowlist includes the tool name, so the call passes and nothing is recorded.
2. The contract declares an allowlist and the tool name is absent from it, so the call is refused and recorded with the reason `not-in-allowlist`.
3. The contract declares no allowlist at all — the field is missing, null, or an empty list — so the call is refused and recorded with the reason `no-allowlist`.

A missing list is not a free pass. Deny-by-default means the answer to "may I call this tool" is no until the contract says otherwise by naming it. An empty list behaves exactly like no list: nothing is permitted under it.

## Violations are recorded, never dropped

A refused call produces a record, not silence. The shape pinned by the eval is:

```json
{ "tool": "delete", "allowed": false, "reason": "not-in-allowlist" }
```

- The tool name names the attempted call, so the record outlives the attempt itself.
- The reason separates a scoped refusal from an undeclared scope, and that changes the fix: narrow the task, or widen the contract deliberately.
- The decision is a pure function of the tool name and the list, so identical inputs always produce the identical record.

Dropping the record is the failure this design removes. A dropped call looks identical to a call that never happened, and an operator reading the transcript cannot tell those apart. A recorded violation is still a violation: the verdict reflects it, and the record explains what happened without excusing it.

## Enforcement sits at the audit layer

Nothing about the list is enforced inside the agent, where it could be reasoned around or fail to log. Tool calls land in the run's evidence as they happen. When the audit layer assembles the verdict, each recorded call is matched against the contract list: an in-list call contributes nothing, an out-of-list call contributes a violation, and the verdict reflects that violation the way it reflects a failed check.

Two properties follow from moving the check to the verdict. First, an agent cannot talk its way past the list, because the list is applied after the fact to the record rather than to the agent's own judgment. Second, a hook or adapter that silently swallows a wider call cannot hide it, because the call is already in the evidence and the audit layer reads that evidence either way. This is the outcome-side answer to the dropped-hook problem: judge the record, not the runtime.

## Relationship to permissions, the sandbox, and the denylist

The allowlist is narrow and objective: a name is on the list or it is not. Permissions are the broader mechanism with allow, deny, and ask rules over matcher-shaped calls, and they share the habit of [recording a violation instead of dropping the call](permissions.md#recording-violations-instead-of-dropping-calls). The sandbox policy applies the same [allowlist first, deny-by-default](sandbox-policy.md#principle-allowlist-first-deny-by-default) principle to paths and network destinations. Protected secret paths stay governed by the [denylist](denylist.md), and no tool allowlist overrides a denylist hit.

## Summary

- A contract may declare which tools the agent may call; in-list tools pass with no violation.
- Out-of-list calls and every call under an undeclared scope are recorded as violations, never dropped.
- No list, a null, and an empty list all mean deny-by-default.
- The audit layer enforces the list against the run's evidence at verdict time.
- The pin suite for these semantics is `evals/tool-allowlist.test.mjs`.