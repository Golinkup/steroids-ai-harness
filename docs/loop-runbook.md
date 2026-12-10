# Loop Runbook

## Add a task

Create a directory `scripts/queue/<NN-id>/` (a two-digit prefix and a short name) containing:

- `task.md`: what has to be built, written for an agent that cannot ask questions.
- `steroids.contract.json`: the checks that decide whether the work exists. The contract is written independently of the agent.
- `ship.json` (optional): a list of entries `[src, dst]`. `src` is a file in the task directory and `dst` is the path it is copied to in the repository after a pass. An existing repository file is never overwritten unless the entry is `[src, dst, true]`.

A task that should wait its turn goes into `scripts/queue/backlog/<NN-id>/`. It is queued automatically when the task before it passes.

## Sealed inputs

The agent works inside the task directory, where the contract lives. Before an agent's first run on a task, the runner seals the task's inputs: a copy of every file the task came with, kept in `scripts/queue/sealed/<task>/`. If the agent changes one of them — the contract, the ship plan, the prompt or a helper the contract uses — the file is put back before the verifier reads anything, and the change is written to `log.jsonl` as `inputs_restored`.

So a task directory should contain only the task's inputs until the runner has picked the task up. Files added later are the agent's to write.

To change the prompt or the contract of a parked task, edit them in `scripts/queue/failed/<task>/` and run the `--requeue` command below: the reviewed files become the task's sealed inputs.

## Run the chain

```
node scripts/work-loop.mjs
```

Tasks are consumed back-to-back, and after every pass the next backlog task is queued. The agent's claim is ignored: only the contract verifier decides whether a task passed.

## Check the board

```
node scripts/work-loop.mjs --status
```

This prints the waiting board without running anything.

## When the verifier fails

The task returns to `todo` with the error in `error.log`, and the next attempt is told what the verifier reported. After 3 verifier failures the task is parked in `failed/` for review.

## Reviewing a parked task

To put a parked task back in the queue as a fresh todo:

```
node scripts/work-loop.mjs --requeue <task> --by <who> --reason "<why>"
```

To judge a deliverable that was written outside the loop, without running the agent:

```
node scripts/work-loop.mjs --verify-only <task> --by <who> --reason "<why>"
```

## Audit trail

- `STATUS.md`: the waiting board.
- `log.jsonl`: every verdict and every queue event.
- `status.json`: the state of one task, on disk next to its files.

> Queue item is only removed by Verifier PASS, never by Agent DONE.
