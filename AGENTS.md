# Working in a repo with a Steroids done-contract

If this project contains `steroids.contract.json`, a harness will independently verify your work
before you are allowed to finish. These rules make that smooth.

## Rules

1. **Verify before you claim.** Run `node harness/run.mjs done verify` (path may differ in your setup)
   before saying a task is complete. Only `DONE_PASS` means done.
2. **Never edit `steroids.contract.json` to make a check pass.** The contract is the human's definition
   of done. If a check is wrong, say so and ask — don't weaken it. A contract changed after the human
   locked it is detected and blocked (`DONE_TAMPERED`).
3. **Read the failure, then fix the cause.** The verifier prints the failing check, its exit code and
   the tail of its output. If the same failure appears three times, change approach — don't retry the same fix.
4. **Say so if you're stuck.** After repeated failures the harness escalates to a human. Report what
   is blocked plainly instead of claiming success.
5. **`DONE_UNVERIFIABLE` is not a pass.** It means something couldn't be checked (for example, no browser
   is installed). Tell the human exactly what needs checking.

## Commands

```bash
node harness/run.mjs done verify    # run the contract; exit 0 is the only pass
node harness/run.mjs done init      # create steroids.contract.json (auto-detects checks)
node harness/run.mjs done lock      # freeze the contract so it cannot be weakened
node harness/run.mjs done install   # add the Stop hook to .claude/settings.json
node harness/run.mjs done loop --agent "<cmd>" --prompt-file task.md   # agents without hooks
node harness/run.mjs done status    # contract, lock and last verdict at a glance
```
