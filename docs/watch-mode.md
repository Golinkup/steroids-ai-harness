# Watch mode (`steroids watch`)

Watch mode turns the done contract into something you can run while you
work: change a file, and the harness re-executes the pinned checks and
prints a one-token verdict. It is the dev-loop companion to the one-shot
`done verify` documented in [done-badge.md](done-badge.md), and it exists so
nobody has to remember to re-run the gate by hand before calling a task
finished.

The verdict line is the last thing watch prints, and it is the only part
scripts should rely on: either every check passed or at least one failed.

## Two modes: loop and `--once`

### Interactive debounced loop

```bash
node harness/run.mjs watch
```

`watch` runs the contract once, opens a recursive `node:fs.watch` listener on
the project root, and re-runs verification after edits stop landing. Each
run prints one line:

```
watch: DONE_PASS (2/2 checks, 41ms)
```

The debounce, fan-out and loop live in `harness/watch.mjs` so they can be
unit-tested without filesystem events or real sleeps. Verification writes
`.steroids/` state, so changes under `.git`, `.steroids`, `node_modules`,
`.harness` and `coverage` are ignored — watching them would re-trigger
forever.

Useful options:

| Flag | Meaning |
| --- | --- |
| `--debounce <ms>` | quiet window before re-verifying after file changes (default `250`) |
| `--interval <ms>` | alias for `--debounce` |
| `--max-runs <n>` | stop after `n` verification runs (bounded runs and tests); exits with the last verdict code |
| `--json` | machine-readable result (see the JSON contract below) |
| `--plain` | disable ANSI colour |
| `--help` | print watch usage |

The same defaults can be set with `STEROIDS_WATCH_DEBOUNCE_MS` and
`STEROIDS_WATCH_MAX_RUNS`. For a bounded test run:

```bash
node harness/run.mjs watch --max-runs 2 --debounce 50
```

### One-shot mode (`--once`) for scripts and CI

```bash
node harness/run.mjs watch --once
```

`--once` loads `steroids.contract.json` from the repo root, executes the
contract exactly one time, prints the full summary and verdict, and exits.
No watcher, no file subscription, no resident process: the invocation is a
plain script, which is exactly what CI needs. Its output and exit codes are
byte-compatible with the original one-shot behaviour; `--json` is opt-in.

## Debounced re-verification

The roadmap name for this feature is `verify-on-change`: a debounced
loop that re-runs verification after edits stop landing. Debouncing
matters because saves cluster — a formatter touches a dozen files at
once, a codegen rewrite rewrites fifty — and re-running the contract
once per touched file would burn the whole CPU budget on intermediate
states nobody ever wanted to see.

The debounce window owns that cost: every change restarts one shared
timer, and only when the tree has been quiet for the window does the
harness execute the pinned checks. Changes that arrive while a verification
is already running coalesce into a single follow-up run. `--once` is the
degenerate form of the same loop with the window and the listener removed,
so the check execution path is identical: one contract load, one run, one
verdict.

## Exit codes

Every exit code from watch comes from the verdict, so a script never has
to scrape prose. `harness/run.mjs` maps them:

| Exit | Verdict | Meaning |
| --- | --- | --- |
| 0 | `DONE_PASS` | every check passed |
| 1 | `DONE_FAIL` | at least one check failed |
| 1 | `DONE_UNVERIFIABLE` | nothing failed, nothing could be checked |
| 2 | — | no contract here, or it is invalid |
| 4 | `DONE_TAMPERED` | contract changed after it was locked |
| 64 | — | usage error (unknown flag or bad value) |

In loop mode the process keeps running until `--max-runs` is reached, the
contract becomes missing/invalid (exit 2), or it is interrupted. With
`--max-runs` the exit code is the last run's verdict code. `DONE_UNVERIFIABLE`
shares exit 1 with a plain failure — a check that could not run is never a
pass, and CI should stop either way. Digest what blocked it, then install the
missing piece (a browser, a CLI) and run again. Full verdict definitions,
including what counts as evidence, live in `harness/done/verify.mjs`.

## Colour and `--json` contract

Key verdict and status lines use a tiny zero-dependency ANSI helper
(`harness/cli-color.mjs`). Colour is off by default when stdout is not a TTY
(so pipes, CI logs and tests stay plain). `NO_COLOR` (set to any value) or
`--plain` anywhere in argv disables ANSI escapes unconditionally, even when
`FORCE_COLOR` is set. `FORCE_COLOR=1` forces colour on for a TTY-less check.

Commands that accept `--json` emit valid JSON only (no prose mixed in when the
flag is passed) with stable top-level shapes:

| Command | Shape |
| --- | --- |
| `status --json` | `{ verdict, open, reason, task, evidence, parity, humanPending, sim }` |
| `gate --json` | `{ verdict, open, reason, taskId, score, threshold, pinned, evidence, parity, humanPending, requiredTask }` (exit 0 open, 1 closed) |
| `watch --once --json` | one `watch-result` object: `{ event, run, verdict, tampered, exitCode, passed, total, goal, checks, ts }` |
| `watch --json` | newline-delimited `watch-result` objects, one per run |
| `lessons --json` | array of lesson objects |
| `doctor --json` | doctor report object (exit code is the CI-safe verdict) |
| `skill list --json`, `skill show --json` | array of skill entries / skill object |
| `eval run --suite pilot --json` | pilot report object |
| `eval abc --json` | ABC checklist report object |
| `eval agent-judge --results <file> --json` | judge report object |
| `done verify --json` | `{ verdict, tampered, goal, results, ... }` |
| `steroids bridge --json` | bridge report object |
| `replay <id> --json` | replay report object |

Some commands are JSON by default and need no flag: `audit`, `evidence pack`,
`tools catalog|meta|stats|search|schema|call`, `mcp:capabilities`,
`mcp:inspect`, and `graph state`.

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

For interactive work `watch` supplies the listener and the debounced run;
in CI or a one-shot script use `--once`.

## Why watch must not co-run with the 24h worker verify

The resident 24h worker (see [24h-worker-runbook.md](24h-worker-runbook.md))
drives the very same contract: its loop-agent claims one queue item per tick,
executes the pinned checks against the live working tree, and writes the
ledger row the gate later reads. Watch mode exists to do that on demand —
together they would race each other.

Two verifiers running the same checks at the same time spend duplicate
CPU and duplicate agent budget, and the second run can read state the
first is rewriting: half-written ledgers, evidence captured for a
tree that has already moved on. A worker holding a claim and a lease
has no idea a watch run is mid-check, so the artifact it records may
describe a state that no longer exists.

So the rule is: when the worker is live, let it verify. Stop the unit
(`systemctl --user stop steroids-worker.service`) before leaning on
watch, and start it again once your hands-on session is over. In CI,
where no resident worker claims items, `watch --once` alone is safe.

## Troubleshooting

- exit 64 with a usage line — an unknown flag or bad `--debounce` /
  `--max-runs` value; run `node harness/run.mjs watch --help`.
- exit 2 saying no contract — run `done init`, or move to the repo root.
- exit 4 naming tampering — edit the contract back or re-lock it;
  a weakened lock is a blocked gate, not a bypass.
- `DONE_UNVERIFIABLE` — the harness could not run something (often a
  missing browser); fix the environment and re-run to earn `DONE_PASS`.
