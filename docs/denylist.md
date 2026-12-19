# Steroids Denylist: Protected Paths and Exit 2 Semantics

## Overview

The Steroids harness treats a configurable set of filesystem
locations as **protected**. These are the secret, credential, and
environment-configuration files that an agent must never read or
write through the normal task flow. The denylist is the enforcement
point: any tool call that touches a **protected path** is refused,
and the run is stopped with a dedicated failure signal instead of a
generic error.

This document explains:

1. Which paths are on the denylist.
2. Which actions are denied (read vs write).
3. What `run.mjs check` exit code `2` means.
4. Why the done-gate itself depends on the denylist.

## Why a Denylist Exists

Agents are trusted with the repository, not with the operator's
identity. A denylist keeps the blast radius small:

- **Secrets** (API tokens, private keys, signing material) leak
  into transcripts and logs, where they cannot be un-shared.
- **Environment files** (`.env*`) carry per-machine overrides that
  are meaningless in CI and dangerous when echoed into a diff.
- **Credentials** (`*.pem`, `*.p12`, `~/.aws/credentials`,
  `~/.netrc`) are often reused across projects; one leak is not
  scoped to one repo.

The denylist is a denylist and not an allowlist because the set of
things that are *safe* to touch is unbounded, while the set of
things that are *never* safe to touch is short and stable.

## Default Protected Paths

The following glob-style patterns are protected by default. Any
tool path that matches one of them is on the denylist.

| Pattern | Rationale |
| --- | --- |
| `**/.env`, `**/.env.*` | Environment variables, including local overrides |
| `**/*.pem`, `**/*.key`, `**/*.p12`, `**/*.pfx` | Private keys and cert bundles |
| `~/.ssh/**`, `~/.gnupg/**` | Agent and operator SSH/GPG material |
| `~/.aws/**`, `~/.azure/**`, `~/.config/gcloud/**` | Cloud provider credentials |
| `**/credentials`, `**/credentials.json` | Generic credential files |
| `**/*secret*`, `**/*token*` (case-insensitive) | Loosely named secret files |
| `**/id_rsa*`, `**/id_ed25519*` | SSH private keys |
| `**/*.keystore`, `**/*.jks` | Java/Android signing stores |
| `steroids.lock`, `steroids.contract.json` | Harness-owned integrity files |

The list is additive: projects extend it in
`steroids.config.json` via a `denylist` array, and the effective
set is the union of defaults plus project entries. Entries are
never removed by a project; they can only be added to.

## Read vs Write Actions

The denylist is not symmetric. Distinguishing the two directions
keeps the gate strict about the irreversible half without blocking
ordinary work.

### Write actions (always denied)

Any tool that could mutate or reveal file contents is refused
outright, with no override flag:

- `write`, `edit`, `patch`, `append` on a protected path.
- Shell commands that redirect into a protected path
  (`>`, `>>`, `tee`, `cp -t`).
- `git add`/`git commit` that would stage a protected path.
- Uploads, uploads-by-symlink, and `docker cp` targets inside a
  protected subtree.

### Read actions (denied, with an explicit allowlist escape)

Reading a protected path is also on the denylist, because the
content ends up in the transcript regardless of the read tool used.
The single sanctioned escape hatch is an explicit, per-run opt-in
recorded in the manifest:

- `STEROIDS_DENYLIST_READ_ALLOW=1` plus a stated reason.
- A per-pattern allowlist in config (`denylistAllowRead`) that names
  exact paths, not globs.

Without one of those, a `read` on a protected path is refused. The
asymmetry exists so that a deliberate, logged read is auditable,
while an accidental write is impossible.

## Exit 2 Semantics of `run.mjs check`

`node harness/run.mjs done verify` runs the contract and reports a
verdict. Exit codes are the machine-readable part of that verdict:

| Exit code | Meaning |
| --- | --- |
| `0` | `DONE_PASS` — every check passed. The only success code. |
| `1` | One or more contract checks failed (build, test, lint, size). |
| `2` | `DONE_BLOCKED` — a denylist violation. The run never reached a check. |

Exit `2` is reserved for protected-path denials so that operators
and CI can tell "denied for touching a secret" apart from "ran the
tests and they failed". The two need different responses:

- Exit `1` is a defect signal: fix the code, rerun.
- Exit `2` is a policy signal: an agent attempted to touch a
  **protected path**. Rerunning unchanged will exit `2` again.

`2` is emitted before any check command is executed, so a denylist
violation can never be masked by a passing test suite, and a
passing test suite can never be used to launder a secret read.

## Why the Gate Relies on the Denylist

The done-gate claims, on the operator's behalf, that the work is
finished and safe to merge. That claim is only meaningful if it can
assert something about secrets:

- The gate compares the transcript and the working tree against
  the manifest of protected paths. If a protected path was touched,
  `DONE_PASS` is unreachable — the verdict is `DONE_BLOCKED` (exit
  `2`) rather than a soft warning.
- The gate refuses to seal a run whose diff includes a file on the
  denylist, which is what stops a well-meaning `git add -A` from
  committing `.env` next to a feature change.
- Integrity checks are themselves denylist entries
  (`steroids.lock`, `steroids.contract.json`). Protected paths are
  therefore load-bearing for the gate, not an adjacent feature.

In short: the denylist is what turns "checks passed" into "checks
passed *and* nothing sensitive was touched". Removing it would
reduce the gate to a test runner with a stamp of approval.

## Failure Modes and What to Do

| Symptom | Cause | Action |
| --- | --- | --- |
| `test: -ge: unary operator expected` | The line-count check ran with an empty/missing path | Create the file; confirm it has >= 40 lines |
| `grep: .../denylist.md: No such file or directory` | The doc was not written at the expected path | Recreate `docs/denylist.md` |
| `DONE_BLOCKED` (exit 2) | A tool touched a protected path | Inspect the manifest, remove the offending path from the command, rerun |
| `DONE_TAMPERED` | The contract changed after lock | Restore the locked contract or re-lock deliberately |

## Summary

- The denylist enumerates protected paths: secrets, env files,
  credentials, and harness-owned integrity files.
- Writes to a protected path are always denied; reads are denied
  unless explicitly, audibly allowed.
- `run.mjs check` exits `0` only for `DONE_PASS`, `1` for failed
  checks, and `2` for a protected-path denial.
- The done-gate depends on the denylist because a pass that says
  nothing about secrets is not a pass.