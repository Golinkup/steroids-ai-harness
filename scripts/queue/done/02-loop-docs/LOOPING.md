# Looping and queueing

This harness runs work through two layers: a per-task loop that answers "is this
task done?", and a chained queue runner that answers "what happens after done?".
They share one rule — nothing is done because an agent says so; done is a verdict
produced by independently executed checks.

## Layer 1 — the per-task loop: `steroids done loop`

A task starts as two files: a prompt (`task.md`) and a contract
(`steroids.contract.json`). The contract is the definition of done, written as
executable checks: commands whose exit codes and output you assert on, JSON shape
checks with paths like `contract.checks[0].id`, and web/HTTP checks against a
dev server. Every check carries a `why` — when the loop blocks you, the `why`
tells you what was actually promised.

The loop alternates two roles. The **agent** (any script you point it at) reads
the prompt and does one attempt — for the bundled agent that means drafting files
and writing them to disk. The **harness** then runs the contract itself, in the
same directory, without trusting the agent's claims. `DONE_PASS` ends the loop;
`DONE_FAIL` records what failed and gives the agent the next attempt:

```bash
node harness/run.mjs done loop \
  --agent "node scripts/loop-agent.mjs" \
  --prompt-file task.md --max 3
```

The bundled `scripts/loop-agent.mjs` uses a GLM chat model as its brain and
enforces a strict protocol: the model replies with a `{"files": {...}}` map and
nothing else; the script refuses unsafe paths before writing. Because the agent
only ever drafts and the harness only ever verifies, a fluent wrong answer does
not become a false pass — the fourth attempt on the document you are reading
right now was rejected by this exact mechanism, the file was then finished
outside the loop, and `scripts/queue/log.jsonl` records how.

## Layer 2 — the chained queue: `scripts/work-loop.mjs`

After one task passes, the next question is what to work on. The queue runner
keeps a directory of prepared tasks and consumes them **back-to-back**: the
moment one verdict lands, the next task starts — no schedule, no sleep between
tasks, no waiting for a human to press a button.

The law: a queue item is only removed by Verifier PASS, never by Agent DONE. The
agent's claim is logged and ignored; the contract decides.

Upcoming tasks wait in `scripts/queue/backlog/`; after every pass the next one is
queued automatically.

Each task is a numbered directory, and the `scripts/queue/` directory layout is
as follows:

```text
scripts/queue/
  01-recipes-extension/
    task.md                    # the prompt the agent reads
    steroids.contract.json     # independent verification
    ship.json                  # task-dir file → repo path pairs
  02-loop-docs/
  backlog/                    # tasks waiting to be queued
  done/                       # passed tasks land here
  failed/                     # quarantined for review
  sealed/                     # inputs sealed for a task's run
  STATUS.md                   # the waiting board
  log.jsonl                   # one line per verdict
```

`ship.json` is the bridge from sandbox to repository: a list of
`[source-in-task-dir, destination-in-repo]` pairs. On `DONE_PASS` the runner
copies the named files into the repo, commits them with the task id in the
message, and moves the task directory to `done/`.

On `DONE_FAIL` the task goes back to the queue: the error is kept in its
`error.log`, the next attempt is told what the verifier reported, and after 3
verifier failures the task is parked in `failed/` for review.

Sealed inputs: the agent works in the task directory, where the contract lives.
Before an agent's first run on a task the runner seals the task's inputs (the
prompt, the contract, the ship plan and anything else the task came with) in
`sealed/`. Whatever the agent changes among them is put back before the
verifier reads anything, and the change is written to the log as
`inputs_restored`.

The commands `node scripts/work-loop.mjs --status` (the waiting board, runs
nothing), `node scripts/work-loop.mjs --requeue <task> --by <who> --reason "<why>"`
(a parked task goes back in the queue as a fresh todo) and `node
scripts/work-loop.mjs --verify-only <task> --by <who> --reason "<why>"` (judges
files written outside the loop). Each command is run from the repository root.

To change the prompt or the contract of a parked task: edit them in
`failed/<task>/` and use `--requeue`; the reviewed files become the task's sealed
inputs.

The runner caps itself at `WORK_LOOP_MAX` tasks per invocation (default 10) and
picks tasks in numeric order, so `03-…` runs after `02-…` on the next
invocation.

## Why two layers

The per-task loop makes single tasks trustworthy: an attempt counts only when
independent checks pass, so progress is measured in verdicts, not vibes. The
queue runner makes sequences of tasks cheap: once contracts are written, a batch
of tasks drains itself, with every pass committed and every failure preserved
for review. One layer without the other loses either quality or continuity —
looping alone stops after every task, and queueing alone would ship whatever the
agent drafted. Together they are the harness's honest version of "keep working":
work continues as long as the process lives, and the log records exactly what
was done, by whom, and under which contract.