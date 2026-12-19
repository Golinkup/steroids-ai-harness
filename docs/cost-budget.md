# Loop cost controls: `max_cost`, `max_wall_s`, and call caps

Steroids bounds agent loops in three places: the `done loop` runner, the
interactive completion-loop plugin, and the resident 24h worker. Whichever
cap fires first wins. Every cap is fail-closed: hitting one is never a pass,
never DONE_PASS, and never a reason to keep nudging the agent.

| Layer | Wall-clock cap | Cost cap | Attempt / call cap |
|---|---|---|---|
| `done loop` | `--max-wall-s` / `limits.max_wall_s` | `--max-cost` / `limits.max_cost` | `--max` / `limits.max_blocks` |
| Completion-loop plugin | `HARNESS_TASK_BUDGET_MS` (default 2h) | none (no meter) | `HARNESS_MAX_ROUNDS` (8), `HARNESS_PLATEAU` (3) |
| 24h worker | `WORKER_BUDGET_MS` (default 24h) | `WORKER_MAX_COST_USD` (default off) | `WORKER_MAX_CALLS`, `WORKER_MAX_GOAL_ATTEMPTS` (5) |

## 1. `done loop`: `max_wall_s` and `max_cost`

Source: `harness/done/cli.mjs` (`cmdLoop`). Set caps in the contract
`limits` block; a CLI flag overrides the contract value:

`limits: { max_blocks: 5, max_wall_s: 600, max_cost: 2.50 }`

Example: `node harness/run.mjs done loop --agent '<cmd>' --prompt-file task.md --max 5 --max-wall-s 600 --max-cost 2.50`

Behaviour:

- Both caps are checked at the top of every attempt, before the agent
  spawns. A breach prints DONE_FAIL loop budget exhausted and exits 1.
- `0` or absent disables that cap. `max_wall_s` is the reliable hard
  bound: attempt counts alone cannot bound cost, because varying failure
  output can reset plateau counters.
- Cost caveat: `spentUsd` grows only by `LOOP_ATTEMPT_COST_USD` per
  attempt. An unmetered shell agent counts as $0, so `max_cost` alone will
  not stop an unmetered run; pair it with `max_wall_s` or `--max`.
- Exhausting `--max` without a pass prints DONE_FAIL still failing after
  N attempts; escalating to a human, exit 1. DONE_UNVERIFIABLE (exit 3)
  is also not a pass. Covered by `evals/loop-budget.test.mjs`.

## 2. Completion-loop plugin: wall-clock budget per task

Source: `harness/plugins/completion-loop.js`. Different knob from
`max_wall_s`: a millisecond env var bounding one interactive task.

- `HARNESS_TASK_BUDGET_MS`, default 7200000 (2h), `0` disables. The clock
  starts at the first rated round for a task; a new task never inherits it.
- Call caps: `HARNESS_MAX_ROUNDS` default 8, `HARNESS_PLATEAU` default 3
  consecutive identically-failing rounds. Nudges stop when either fires.
- `stuckReason()` checks the wall-clock budget first, and reports the task
  budget exhausted. The `budgetExceeded` flag feeds the orchestrator packet,
  so it can choose escalate-human instead of another round.

## 3. 24h worker: where caps are configured

Source: `bin/steroids-worker.mjs`, run by `steroids-worker.service`.
Caps are environment variables, not contract limits. Set them in
a drop-in under `~/.config/systemd/user/steroids-worker.service.d/`
(the unit has no EnvironmentFile), then `daemon-reload` + restart:

- `WORKER_BUDGET_MS` default 86400000: 24h wall-clock budget;
  `deadlineAt = startedAt + budget`, persisted in worker state.
- `WORKER_MAX_CALLS` default 0 = unlimited: hard cap on brain calls.
- `WORKER_MAX_COST_USD` default 0 = off: hard cap on `costUsd` in state.
  Caveat: the worker increments `calls` but currently never adds to
  `costUsd`, so treat calls, attempts, and wall-clock as enforced today.
- `WORKER_MAX_GOAL_ATTEMPTS` default 5 per goal; `WORK_LOOP_TIMEOUT_MS`
  default 1800000 per spawn. State: `~/.local/state/steroids-247/worker-state.json`;
  inspect read-only with `node bin/steroids-worker.mjs --status`.

## Budget-exhausted behaviour

- `done loop`: stops before the next attempt, DONE_FAIL, exit 1, no spend.
- Plugin: logs loop-stuck, drains its queue, gate stays closed; a human
  must act or mark done by hand.
- 24h worker: past `deadlineAt` it logs event `window-renewed` and opens a
  fresh 24h window in-process (the service keeps running; it does not exit).
  A process restart with an expired deadline logs
  `fresh-window` and opens a new 24h window, so an auto-restart cannot
  hot-loop forever. Restart before deadline resumes the checkpointed task.

## Fail-closed escalation

- No cap converts to a pass. Exhaustion means: stop spending, exit 1,
  escalate to a human naming the failing checks.
- To continue deliberately, raise the cap at its source: contract
  `limits.max_wall_s` / `limits.max_cost` (then `done lock` if locked),
  the `--max-wall-s` / `--max-cost` flags, `HARNESS_TASK_BUDGET_MS`, or
  the `WORKER_*` env vars plus a worker restart. Never weaken a locked
  contract to pass; that is tamper-evident (DONE_TAMPERED).
- Rule of thumb: always set a wall-clock cap even when calls are capped;
  it is the one bound noisy, always-different failures cannot evade.
