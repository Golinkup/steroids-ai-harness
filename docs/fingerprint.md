# Task fingerprinting — what approval pins, and tamper detection

## Short version

When a queued task is approved, Steroids does not trust the task file alone
ever again. It computes a **fingerprint**: a `sha256` hash over the things
that define "done" — the goal, the checks, the workdir, and the pass/fail
policy — and stores that hash in a separate **pin sidecar** file next to the
task file (`<task>.json.pin`).

From then on, every rating and every gate check recomputes the fingerprint
from the current task file and compares it to the pin. If they differ, the
task is refused: nothing is rated, nothing passes. That mismatch is the
**tamper** signal — something changed after approval without a new approval.

## What is hashed

The hash is computed by `taskFingerprint(goal, checks, extra)` in
`evals/harness-score.mjs`. The input to `sha256` is, in order:

```text
<goal, trimmed>
workdir=<workdir, trimmed>
policy=<threshold>|<parityThreshold>|<requireEvidence 0/1>|<requireParity 0/1>
<check 1>
<check 2>
...
```

- **Goal** — the task's `goal` string, trimmed of surrounding whitespace.
- **Checks** — every entry of `checks`, in order. String checks are hashed
  verbatim (trimmed). Object checks are normalised to a fixed key order —
  `name`, `cmd`, `timeoutMs` joined with a NUL byte — so reordering JSON
  keys does not change the hash, but renaming a check, editing its command,
  or changing its timeout does.
- **Workdir** — `workdir`, trimmed. The workdir decides which code a
  `cmd:` check actually runs against, so pointing it at a different repo
  is a different task.
- **Policy** — the four pass/fail fields from `taskPolicy()`:
  `threshold` (default 90), `parityThreshold` (default 95),
  `requireEvidence` (default false), and `requireParity` (default false).

The digest is truncated to the first 32 hex characters
(`digest('hex').slice(0, 32)`) when stored and compared — still a `sha256`
fingerprint, just shortened for display and storage.

Everything in that list changes what gets executed, where it runs, or what
counts as passing. That is the rule for inclusion: if editing a field could
turn a failing task green, the field is in the fingerprint. Lowering
`threshold` to 0, or switching off `requireEvidence` after approval, changes
the policy line and therefore the hash.

Fields that do not decide pass/fail — `status`, `pinnedAt`, `approvedAt`,
`proseAcknowledged` — are deliberately not hashed, so routine updates
(status transitions, acknowledging a prose check) do not invalidate an
approval.

## What the pin sidecar contains

Approval writes `<taskFile>.pin` as JSON next to the task file. In the
queue flow the sidecar is written by `pin()` in `bin/steroids-queue.mjs`
at claim time (after `approve`/`approve --auto` pinned the fingerprint on
the item); `run.mjs pin` is a separate manual path that writes the same
shape:

```json
{
  "taskId": "...",
  "sessionID": "...",
  "fingerprint": "<32 hex chars>",
  "threshold": 90,
  "parityThreshold": 95,
  "requireEvidence": false,
  "requireParity": false,
  "approvedAt": "<ISO timestamp>",
  "pinnedAt": "<ISO timestamp>"
}
```

The pin records both the fingerprint **and** the approved policy values.
Recording the policy separately matters: the sidecar is then checked from
both directions, not only via the hash (see below).

The sidecar path is derived from the session id —
`TASK_DIR/<sessionID>.json.pin` — not trusted from `task.taskFile` inside
the task JSON, because that field is a value in the very file being checked.
A task file cannot redirect verification to a pin of its own choosing.

## How tamper detection works

`pinStatus()` in `harness/auto-rate.mjs` is the shared check used before
rating (and by the gate, so rater and gate refuse the same edits):

1. Load the pin sidecar. If there is no pin and the task is queue-owned,
   verification fails: a queue-owned task with no sidecar is an approval
   that never happened.
2. Recompute `taskFingerprint(goal, checks, { workdir, ...policy })` from
   the **current** task file.
3. Compare to `pin.fingerprint`. On mismatch, fail with
   `task fingerprint mismatch (approved <first 12>, now <first 12>) —
   goal/checks/workdir/pass-fail policy changed after approval`.
4. Also compare each policy field stored in the pin against the current
   task policy, key by key (`threshold`, `parityThreshold`,
   `requireEvidence`, `requireParity`). Any difference fails closed with
   `task policy mismatch: <key> differs from the approved pin`.

Step 4 is the pin-sidecar half of tamper detection: editing only the pin
file — for example rewriting its stored policy to match an edited task —
is caught because the pin's fingerprint and the pin's policy must agree
with the task, and with each other, simultaneously. Editing only the task
file is caught by step 3. Editing one side alone never passes.

`rateTask()` adds two more comparisons on top: if the task file itself
carries a `fingerprint` field, it must equal the recomputed fingerprint,
and it must equal the pin's fingerprint. A task file that claims a
different pin than the approved sidecar is refused.

Downstream, ratings are bound to the fingerprint too: `activeState()`
only accepts ledger rows written by the auto-rater whose
`taskFingerprint` equals the current fingerprint. So even a previously
passing score stops counting once the task definition changes.

## Why prose and goal edits after approval are detected

The goal is the first line of the hashed input. Changing any word of the
goal — softening "all tests pass" to "tests mostly pass", for instance —
produces a different `sha256` digest, and the recomputed fingerprint no
longer matches the pin. Only the ends are trimmed, so whitespace-only
edits are tolerated but real wording changes are not.

Prose checks are hashed exactly like runnable ones. A prose check such as
"screens look right" cannot be executed, so the rater routes it to
`waitingOnHuman` instead of failing it — but it is still part of the
fingerprint. Editing it, weakening it, or deleting it after approval
changes the hash and is detected as tamper. Without this, deleting the
human-only checks from an approved task would silently remove them from
"done" while the machine checks still passed.

The same applies to rearranging the checks list (order is hashed),
adding a trivial `cmd: true` check, or rewording a check name: each one
changes the digest.

## Changing an approved task legitimately

The pin is not a lock against all change; it is a lock against
*unapproved* change. To alter an approved task, re-run the approval/pin
flow, which recomputes the fingerprint and rewrites the `.pin` sidecar
with a fresh `approvedAt`. Both files change together, verification
passes again, and old ledger rows tied to the previous fingerprint stop
counting — new work must be rated against the new definition.

## Limits

The fingerprint is tamper-evident, not tamper-proof cryptography. There
is no signature key: anyone who can rewrite **both** the task file and
the pin sidecar consistently, and re-pin through the normal flow, has
effectively performed a new approval. The protection is that a lone edit
to either file — the realistic accident or shortcut — fails closed at
both the rater and the gate, with the mismatch reason shown.
