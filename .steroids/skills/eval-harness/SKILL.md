---
name: eval-harness
description: Define capability and regression evals before changing the Steroids harness, then gate the change on measured pass counts and repeat reliability.
---
# Eval harness

Use this when a change to the harness, a prompt, or an agent adapter needs
evidence that it works — not a demo that it ran once.

## Before code

1. Write the capability eval: the task, the observable output, and two to four
   pass criteria. If you cannot name the command that decides pass, it is not
   an eval.
2. Write the regression eval: the existing suite or baseline file the change
   must not break.

## Evals live in `evals/*.test.mjs`

- `node --test evals/<name>.test.mjs` is the grader; exit code 0 is pass.
- Build fixtures under a temp dir (`fs.mkdtempSync`), never the developer's
  home or the repo root.
- One test per criterion; assert exact counts and strings, not "looks right".
- For model-backed evals, run k times and report pass@k (at least one pass)
  and pass^k (every run passes). One green run is a smoke test, not
  reliability.

## Gate

- Run the targeted eval, then the full suite with the repo's documented
  command.
- Report the eval name, command, pass/total, and the baseline compared
  against.
- A skipped eval is not a pass. Say SKIPPED and why.

## Stop conditions

- Criteria changed after seeing the result: rewrite the eval first, then
  re-run.
- Only the happy path is covered: add the failure case before claiming done.
- The eval depends on the network or a downloaded tool: replace it with a
  local fixture or mark it unverifiable instead of faking a pass.
