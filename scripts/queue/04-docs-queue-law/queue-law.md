# The Queue Law

> Queue item is only removed by Verifier PASS, never by Agent DONE.

## The four states

- `todo` — the item is waiting in the queue and nothing has verified it yet; the next run of the loop picks it up.
- `in_progress` — a runner picked the item up and an agent is working on it; a run that stops here resumes from this state instead of losing the item.
- `done` — the verifier passed; this is the only way out of the queue and the item is considered complete and no longer part of the active workflow.
- `parked` — the verifier failed the item the maximum number of times (3 by default), so it waits in failed/ until someone reviews it.

## The three laws

- agent_done is a no-op in every state
- only verifier_pass reaches done
- done is terminal

## What the agent cannot do

The agent's claim is ignored in every state; only the contract decides. Before an agent's first run on a task, the runner seals the task's inputs — the prompt, the contract, the ship plan and everything else the task came with — in `scripts/queue/sealed/<task>/`. Whatever the agent changes among them is put back before the verifier reads anything, and the change is logged as `inputs_restored`. A reply that contains a task input at all is refused without writing anything.

A `done` written into a task's `status.json` while the task is still in the queue is not believed either: the runner judges the files as they are, without an agent run, and the board keeps showing the task until the verifier decides.

## Where new tasks come from

Tasks wait in `scripts/queue/backlog/`; when a task passes, the runner queues the next one, so finishing a task is never the end of the work. `--requeue <task> --by <who> --reason "<why>"` puts a parked task back as a fresh todo, and `--verify-only <task> --by <who> --reason "<why>"` judges files that were finished outside the loop.

## Resuming

- `node scripts/work-loop.mjs` (resume)
- `node scripts/work-loop.mjs --status` (check only)
