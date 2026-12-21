---
name: verification-loop
description: Run the full Steroids verification sequence — syntax, lint, targeted tests, full suite, contract check, diff review — before claiming work is complete.
---
# Verification loop

Evidence before assertions. Run the phases in order; stop at the first failure
and fix the cause.

## Phases

1. Syntax: `node --check` on every changed `.mjs` file, or the repo build
   command when one exists.
2. Lint: the repo's configured linter on changed files (for this repo,
   `npx oxlint --deny-warnings <files>`). Do not add a new linter.
3. Targeted tests: `node --test evals/<changed-area>.test.mjs` — the tests
   that cover the change.
4. Full suite: the documented full command. Compare pass, fail, and skip
   counts to the baseline; a new skip is a change.
5. Contract: `node harness/run.mjs done verify` when the repo has a contract.
   Only `DONE_PASS` is a pass; `DONE_UNVERIFIABLE` needs a human.
6. Diff review: read `git diff` end to end. Check for debug output, stray
   files, unrelated edits, and secrets.

## Report

- Name the command and quote the result: `X passed, Y failed, Z skipped`.
- Do not claim "tests pass" from an earlier run, a partial run, or a green CI
  badge.
- If a phase cannot run, say which and why; never mark it pass.

## Red flags

- "Should work", "probably fine", or "the linter passed" (lint is not a test).
- Fixing the test instead of the bug.
- Re-running until green without understanding the flake.
- Trusting an agent's success report without running the command yourself.
