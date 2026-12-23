# Watch mode (`steroids watch`)

Watch mode turns the done contract into something you can run while you
work: change a file, and the harness re-executes the pinned checks and
prints a one-token verdict. It is the dev-loop companion to the one-shot
`done verify` documented in `done-badge.md`, and it exists so nobody has
to remember to re-run the gate by hand before calling a task finished.

The verdict line is the last thing watch prints, and it is the only part
scripts should rely on: either every check passed or at least one failed.

## What ships today: `watch --once`

The long-running "re-run on every file change" watcher is the roadmap
goal (ROADMAP.md:114, `X3`); it is not implemented yet. What does ship
today is the once-mode pass of that goal:

```bash
node harness/run.mjs watch --once
```

`--once` loads `steroids.contract.json` from the repo root, executes the
contract exactly one time, prints the summary, and exits. No watcher,
no file subscription, no resident process: the invocation is a plain
script, which is exactly what CI needs. Called without `--once` it
prints the usage line above and exits 64 rather than pretending to
support a mode that does not exist.

## Debounced re-verification

The roadmap name for this feature is `verify-on-change`: a debounced
loop that re-runs verification after edits stop landing. Debouncing
matters because saves cluster — a formatter touches a dozen files at
once, a codegen rewrite rewrites fifty — and re-running the contract
once per touched file would burn the whole CPU budget on intermediate
states nobody ever wanted to see.

The debounce window owns that cost: every change restarts one shared
timer, and only when the tree has been quiet for the window does the
harness execute the pinned checks. `--once` is the degenerate form of
the same loop with the window and the listener removed, so the check
execution path is identical: one contract load, one run, one verdict.

## Exit codes

Every exit code from watch comes from the verdict, so a script never
has to scrape prose. `harness/run.mjs` (around line 1577) maps them:

| Exit | Verdict | Meaning |
| --- | --- | --- |
| 0 | `DONE_PASS` | every check passed |
| 1 | `DONE_FAIL` | at least one check failed |
| 1 | `DONE_UNVERIFIABLE` | nothing failed, nothing could be checked |
| 2 | — | no contract here, or it is invalid |
| 4 | `DONE_TAMPERED` | contract changed after it was locked |
| 64 | — | usage error (no `--once`) |

`DONE_UNVERIFIABLE` shares exit 1 with a plain failure — a check that
could not run is never a pass, and CI should stop either way. Digest
what blocked it, then install the missing piece (a browser, a CLI) and
run again. Full verdict definitions, including what counts as evidence,
live in `harness/done/verify.mjs`.

## Using it in scripts and CI

Because `--once` starts nothing long-lived, the whole CI job is one
line:

```bash
set -e
node harness/run.mjs watch --once
```

Exit 0 means green; anything else means red. Three habits keep this
reliable in automation:

1. run it from the repo root, because that is where the contract is
   discovered — run it two directories down and you get exit 2;
2. check the exit code, never grep the rendered summary, since styling
   and wording of the report can change while the codes cannot;
3. expect `DONE_TAMPERED` (exit 4) after a contract edit that was never
   re-locked — restore or re-lock instead of disabling the contract.

For interactive work the same command under a file-watching wrapper is
a decent stand-in for the roadmap watcher: the wrapper supplies the
listener, and `--once` still supplies the honest debounced run after it
fires.

## Why watch must not co-run with the 24h worker verify

The resident 24h worker (see `24h-worker-runbook.md`) drives the very
same contract: its loop-agent claims one queue item per tick, executes
the pinned checks against the live working tree, and writes the ledger
row the gate later reads. Watch mode exists to do that on demand —
together they would race each other.

Two verifiers running the same checks at the same time spend duplicate
CPU and duplicate agent budget, and the second run can read state the
first run is rewriting: half-written ledgers, evidence captured for a
tree that has already moved on. A worker holding a claim and a lease
has no idea a watch run is mid-check, so the artifact it records may
describe a state that no longer exists.

So the rule is: when the worker is live, let it verify. Stop the unit
(`systemctl --user stop steroids-worker.service`) before leaning on
watch, and start it again once your hands-on session is over. In CI,
where no resident worker claims items, `watch --once` alone is safe.

## Troubleshooting

- exit 64 with a usage line — `--once` was omitted; add the flag.
- exit 2 saying no contract — run `done init`, or move to the repo root.
- exit 4 naming tampering — edit the contract back or re-lock it;
  a weakened lock is a blocked gate, not a bypass.
- `DONE_UNVERIFIABLE` — the harness could not run something (often a
  missing browser); fix the environment and re-run to earn `DONE_PASS`.