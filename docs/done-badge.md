# Verifiable Done Badge

## What it is

A done badge is a small, machine-checkable token that a change has
passed an executed-evidence gate. It is not a claim made by a model,
a human, or a script in prose. It is evidence produced by running
checks and recording their outcomes in a form anyone can re-verify.

The core rule: the model's claim is never trusted. A bare "done",
"tests pass", or "fixed" from an agent carries no weight on its own.
Only executed checks count, and only the recorded result of those
checks may earn the badge.

## The executed-evidence gate

Before any badge is issued, every declared check must actually run:

- each check is executed as a real command, not described or assumed;
- the exit code and output tail are captured for that execution;
- a check that did not run, timed out, or could not be verified
  does not pass — it blocks the badge;
- `DONE_UNVERIFIABLE` is not a pass: if a check cannot run in the
  current environment (for example, no browser is installed), the
  badge must say so plainly instead of claiming success.

This is what "executed" means here: evidence from execution, not
intent, not a plan, and not a confident summary.

## The SHA-256 manifest

Executed checks produce a manifest: a list of what was checked and
with what result. The manifest is hashed with SHA-256, so any later
edit to the recorded checks, their order, or their results changes
the hash and is detectable.

- Each entry binds a check command to its observed outcome.
- The manifest bytes are hashed with sha256 (SHA-256) in a stable,
  canonical serialization — sorted keys, deterministic ordering.
- The resulting manifest hash fingerprints the exact evidence set.
- Recomputing the hash over the presented manifest must reproduce
  the hash in the token; a mismatch means the evidence was altered.

## The self-verifying token

The done badge token carries the fields needed to verify itself
without trusting its presenter:

| Field | Meaning |
|---|---|
| `verdict` | The gate outcome, e.g. `DONE_PASS`, `DONE_FAIL`, or `DONE_UNVERIFIABLE`. |
| `check_count` | How many checks were executed to reach that verdict. |
| `manifest_hash` | The SHA-256 hash of the executed-evidence manifest. |

Optional fields may add timestamps, the contract revision, or tool
versions, but the badge is only meaningful if `verdict`,
`check_count`, and `manifest_hash` are all present and consistent.
A token that omits the manifest hash, or whose verdict does not
follow from the manifest, is invalid on its face.

## How a CI comment would verify it

A CI system can post or check the done badge on a pull request as a
comment, then verify it independently rather than trusting it:

1. Parse the badge token from the CI comment (verdict, check_count,
   manifest_hash).
2. Fetch the referenced manifest and recompute its SHA-256 hash.
3. Compare the recomputed hash with `manifest_hash` in the token.
4. Confirm `check_count` matches the number of entries in the
   manifest, and that every entry records an executed outcome.
5. Confirm the verdict follows from the manifest: pass only if all
   executed checks passed; unverifiable if any check could not run.
6. Optionally re-run the checks in CI itself and compare outcomes.

If any step fails — hash mismatch, count mismatch, or a verdict the
evidence does not support — CI treats the badge as invalid and the
change as not done, regardless of what the comment claims. A CI
comment is a transport for the token, not a source of truth.

## Why this matters

Badges built on executed evidence cannot be earned by assertion.
The SHA-256 manifest ties the verdict to a specific, tamper-evident
record of what ran; the token's fields let any reviewer or CI job
re-derive the verdict from that record. If the evidence is missing,
altered, or unverifiable, the honest badge says so — and the model's
claim, unsupported by executed checks, is never trusted.
