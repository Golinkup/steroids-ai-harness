# Steroids permissions: allow, deny, ask

## Why a denylist alone is not enough

The current harness ships a static denylist of protected paths
(see [docs/denylist.md](denylist.md)). It answers one question:
which files an agent may never touch. That is a good floor, but
it leaves the rest of tool use in an uncomfortable grey zone.
A command that is not on the denylist is allowed today, so the
only two outcomes available are "refused" and "ran it anyway".

Permissions move the model from a static denylist to an
explicit decision system. Every tool call is matched against a
rule list, and the rule answers with one of three verdicts:
**allow**, **deny**, or **ask**. The direction of travel is
that nothing is unclassified; a call either has a rule that
permits it, a rule that refuses it, or a rule that pauses the
run and asks the operator.

This document explains the rule concepts, the tool matcher
syntax, and what happens when a rule refuses a call. It is the
pinned design direction — the allow/deny/ask evaluator is
PINS-PLANNED in [evals/permissions.test.mjs](../evals/permissions.test.mjs)
and no repo module implements it yet; today's live enforcement is
the static denylist — building on the sandbox rules in
[docs/sandbox-policy.md](sandbox-policy.md).

## The three rule kinds

- **allow** — a positive grant. Examples: reading files inside
  the workspace, running the project's test command, writing to
  declared outputs. Allow rules are narrow and name the tool
  and, where it matters, the target.
- **deny** — an explicit refusal. Examples: writing to a
  denylisted path, deleting the harness lock file, outbound
  network to a host that is not on the task allowlist. A deny
  rule is final; an allow rule for a narrower pattern does not
  override it.
- **ask** — the middle path. The call is held, the run pauses,
  and the operator is shown the exact intent, a proposed
  answer, and the risk. Silence is never approval. Ask is used
  for actions that are plausible but not expected: installing
  a package, editing home config, widening the workspace.

## Deny-by-default for secrets

Permissions default to closure. For anything that touches
credentials, keys, environment files, or harness integrity
files, the answer is **deny** before any rule is consulted:
that is deny-by-default for secrets. An allowlist grant cannot
purchase a secret read, because the failure would be silent
and unrecoverable — a secret in a transcript cannot be pulled
back out. The denylist therefore stays exactly where it is;
permissions sit on top of it and never subtract from it.

For everything that is not a secret, the ordering is still
conservative: the first matching rule wins, and when no rule
matches, the call is treated as **ask** rather than **allow**.
A missing rule is a question, not a permission.

## Tool matchers

A matcher names the call being classified. It is a short
string, not a shell command, and it may be a prefix match, a
glob, or a full path. The common shapes are:

```text
shell:git status            # a shell command starting with this
shell:npm install           # exact command prefix, asks by default
fs:write:docs/*             # writes under a directory
fs:write:src/engine/net/*   # a narrower subtree
net:api.steroids.dev        # a declared outbound host
```

Matchers are matched from most specific to least specific, so
a rule for `fs:write:src/engine/net/*` applies before the looser
`fs:write:src/*`. Specificity collisions are a rule-authoring
bug and should be reported, not silently resolved.

## Recording violations instead of dropping calls

The current denylist refuses a call (the enforcement plugin denies
the tool call; `run.mjs check` exits `2`). That is honest, but it
loses information: the operator sees the refusal and has to
reconstruct what was attempted from the transcript tail.
Permissions record the refusal instead.

1. The violating call, its matcher, and the rule that refused
   it are written to a permissions log in the run's evidence
   directory.
2. The refusal states the reason and names the rule, not just
   the tool, so the fix is a rule change or a re-scoped task.
3. A refused call that is retried unchanged is recorded as a
   repeat violation rather than a new event.
4. A recorded violation is still a violation; the record explains
   what happened, it does not excuse it. (There is no `DONE_BLOCKED`
   verdict in the codebase; today's live denial signal is
   `run.mjs check` printing `BLOCKED` and exiting `2`.)

## Failure modes and what to do

| Symptom | Cause | Action |
| --- | --- | --- |
| Call paused with a question | No matching rule, so ask applied | Answer the question or add a rule |
| `BLOCKED` (check, exit 2) with no failing check | A protected-path denial | Read the denylist patterns, re-scope the task |
| Rule that never fires | An earlier, broader rule matches first | Reorder or narrow the earlier rule |
| Allow rule ignored on a secret path | Deny-by-default for secrets is absolute | Remove the secret access from the task |

## Summary

- Permissions extend the static denylist into allow, deny, and
  ask decisions for every tool call.
- Secrets are deny-by-default and cannot be allowlisted around.
- Tool matchers name the call; the most specific matching rule
  decides, and no match means ask.
- Violations are recorded with the reason and the rule that
  refused them, instead of being dropped without a trace.