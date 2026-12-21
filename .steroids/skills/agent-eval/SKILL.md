---
name: agent-eval
description: Compare coding agents or harness configurations on the same pinned tasks with pass rate, cost, time, and repeat consistency instead of impressions.
---
# Agent eval

Use when choosing an agent, model, or harness configuration, or when a change
claims to make agents better.

## Method

1. Pick three to five tasks that represent real work in this repo. Pin each
   task to a commit or a fixture.
2. Give every arm the identical prompt, repo state, tool policy, and time
   limit.
3. Run each task at least three times per arm. Isolate runs in separate
   worktrees or temp dirs so one arm cannot seed another.
4. Grade with a command (tests, lint, a small checker), never by reading the
   transcript and guessing.

## Record

For each arm and task, record pass/fail per run, wall-clock seconds, token or
dollar cost when available, and the failure signature. Keep the raw JSON next
to the summary so the numbers are auditable.

## Report

- Pass rate is passes divided by runs, with k shown. Distinguish pass@k (at
  least one pass) from pass^k (every run passes).
- Cost and time are medians, not totals that hide a slow outlier.
- A tie is a result. Do not pick a winner from a single lucky run.
- State the exact command and task set used. If a task changed mid-run,
  discard that run.

## Guardrails

- Do not install or download tools to run the comparison. Use what is already
  in the repo.
- Do not edit the tasks to fit the agent after seeing results.
- Do not compare runs made on different hardware, timeouts, or model
  versions and call the difference a win.
