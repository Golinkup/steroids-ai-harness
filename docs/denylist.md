# Steroids Denylist: Protected Paths and Exit 2 Semantics

## Overview

The Steroids harness treats a fixed set of filesystem locations
(`PROTECTED_PATHS` in `harness/denylist.mjs`) as **protected**. These
are the secret, credential, and environment-configuration files that
an agent must never read or write through the normal task flow. The
denylist is the enforcement point: any tool call that touches a
**protected path** is refused with a dedicated signal (the `BLOCKED`
line, exit `2`) instead of a generic error.

This document explains:

1. Which paths are on the denylist.
2. Which actions are denied (read vs write).
3. What `run.mjs check` exit code `2` means.
4. Why rating depends on the denylist.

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
| `**/.ssh/**`, `**/.gnupg/**` | Agent and operator SSH/GPG material |
| `**/.aws/credentials`, `**/.config/gcloud/**` | Cloud provider credentials |
| `**/credentials/`, `**/secrets/`, `**/secret/` | Credential and secret directories |
| `**/*secret*`, `**/*passwd*`, `**/*password*`, `**/*private_key*` with a data/key extension (`.json`, `.yml`, `.yaml`, `.txt`, `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`) | Secret-named files (a test file that merely mentions a word is not blocked) |
| `**/id_rsa*`, `**/id_dsa*`, `**/id_ecdsa*`, `**/id_ed25519*` | SSH private keys |
| `**/*.keystore`, `**/*.jks` | Java/Android signing stores |
| `**/.git-credentials`, `**/.netrc` | Stored git/host credentials |

Template files (`.env.example`, `.env.sample`, `.env.template`,
`.env.dist`) are deliberately exempt: they match the `.env` shape
but carry no secrets.

The list is a static module (`PROTECTED_PATHS` in
`harness/denylist.mjs`), not a per-project config: there is no
`steroids.config.json` extension. Extending it is a code change
pinned by `evals/denylist.test.mjs`. `steroids.contract.json` is
NOT a denylist entry — contract integrity is enforced by the lock
mechanism (`done lock` → `DONE_TAMPERED`), a separate guard.

## Read vs Write Actions

The denylist is symmetric: reading a protected path is denied just
like writing it, because the content ends up in the transcript
regardless of the tool used. There is no override flag and no
per-run opt-in — an audited read escape hatch does not exist today.

### Tool calls (always denied)

The OpenCode enforcement plugin (`plugins/opencode/enforcement.js`)
denies `read`, `edit`, and `write` tool calls whose resources match
a protected path, with no override:

- any read/edit/write tool call touching a protected path.
- `run.mjs check <path...> [--action read|edit|write]` is the
  scriptable probe for the same decision.

### Shell commands (refused by text match)

`blockedCommandReason()` refuses shell text that touches the same
places — deliberately broader than the path list, because a command
carries its target in an argument:

- commands naming `.env`, `.ssh`, `.gnupg`, `.aws/credentials`,
  `.git-credentials`, `.netrc`, `id_rsa`-family keys, or
  secret-named data files.
- circular checks that would execute the gate or the rater being
  rated (`run.mjs gate`, `laya-rate`, `npm run gate`, including
  `sh -c` payloads and variable indirection).

## Exit 2 Semantics of `run.mjs check`

`node harness/run.mjs check <path...> [--action read|edit|write]`
is a read-only probe: it runs the target paths through the same
permission hooks the enforcement plugin uses and prints `ALLOW` or
`BLOCKED`. It never executes a check command:

| Exit code | Meaning |
| --- | --- |
| `0` | `ALLOW` — no protected path matched. |
| `2` | `BLOCKED` — a protected-path denial; the reason is printed. |
| `64` | usage error (no path given). |

A different command, `node harness/run.mjs done verify`, runs the
contract and has its own verdict codes:

| Exit code | Meaning |
| --- | --- |
| `0` | `DONE_PASS` — every check passed. The only success code. |
| `1` | `DONE_FAIL` — one or more contract checks failed. |
| `2` | the contract is missing or invalid — NOT a denylist signal. |
| `3` | `DONE_UNVERIFIABLE` — a check could not run. |
| `4` | `DONE_TAMPERED` — the contract changed after lock. |

There is no `DONE_BLOCKED` verdict in the codebase. The two
denial channels need different responses:

- `done verify` exit `1` is a defect signal: fix the code, rerun.
- `run.mjs check` exit `2` is a policy signal: something attempted
  to touch a **protected path**. Rerunning unchanged exits `2` again.

`done verify` does not consult the denylist at all: protection is
applied upstream, so a passing test suite can never be used to
launder a secret read — the read itself is refused first.

## Why the Rating Relies on the Denylist

The done-gate claims, on the operator's behalf, that the work is
finished and safe to merge. That claim is only meaningful if no
secret was touched to earn it. The gate itself (`run.mjs gate`)
does not read the denylist — the protection is applied where the
evidence is produced:

- The auto-rater refuses to execute denylist-rejected checks:
  `refuseReason()` in `harness/auto-rate.mjs` is
  `blockedCommandReason(cmd)`, so a circular or secret-touching
  check can never run and can never pass.
- The worker applies the same eligibility filter before an ensemble
  run (`bin/steroids-worker.mjs`): denylist-rejected checks force
  K=1, they never become free points.
- `steroids.contract.json` integrity is a separate guard — the lock
  mechanism (`done lock` → `DONE_TAMPERED`), not a denylist entry.

In short: the denylist is what turns "checks passed" into "checks
passed *and* nothing sensitive was executed". Removing it would
reduce the gate to a test runner with a stamp of approval.

## Failure Modes and What to Do

| Symptom | Cause | Action |
| --- | --- | --- |
| `test: -ge: unary operator expected` | The line-count check ran with an empty/missing path | Create the file; confirm it has >= 40 lines |
| `grep: .../denylist.md: No such file or directory` | The doc was not written at the expected path | Recreate `docs/denylist.md` |
| `BLOCKED` (run.mjs check, exit 2) | A tool touched a protected path | Inspect the command, remove the offending path, rerun |
| `DONE_TAMPERED` | The contract changed after lock | Restore the locked contract or re-lock deliberately |

## Summary

- The denylist enumerates protected paths: secrets, env files,
  credentials, and SSH/GPG material.
- Reads and writes to a protected path are denied alike; there is
  no override flag.
- `run.mjs check` exits `0` for `ALLOW`, `2` for a protected-path
  `BLOCKED`, and `64` on a usage error; `done verify` never exits
  `2` for a denial (its `2` means missing/invalid contract).
- Rating depends on the denylist because a pass that says nothing
  about secrets is not a pass: rejected checks can never run.