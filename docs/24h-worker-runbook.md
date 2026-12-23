# 24h Worker Runbook

Resident worker for unattended, queue-drained work. The service runs
`bin/steroids-worker.mjs` (no args) under the user systemd manager. It claims at
most one queue item per tick, runs `scripts/loop-agent.mjs` once (which invokes
the `LOOP_AGENT_BRAIN` script), persists state before each spawn, and resumes
from durable state on restart.

## Enable / start / stop

Enable and start now (linger is on, so the user manager survives logout):

```bash
systemctl --user daemon-reload
systemctl --user enable --now steroids-worker.service
```

Confirm it is running:

```bash
systemctl --user is-active steroids-worker.service
systemctl --user status steroids-worker.service
```

Disable and stop (rollback):

```bash
systemctl --user disable --now steroids-worker.service
```

The unit file lives at `~/.config/systemd/user/steroids-worker.service` and points
`ExecStart` at `/usr/bin/node /home/twigrapper/Projects/steroids-ai-harness/bin/steroids-worker.mjs`
with `Restart=on-failure`. Caps are set in drop-ins under
`~/.config/systemd/user/steroids-worker.service.d/` (`smoke.conf`, `brain.conf`).
Reload after editing the unit or a drop-in:

```bash
systemctl --user daemon-reload
```

## Monitoring

Follow the live log:

```bash
journalctl --user -u steroids-worker.service -f
```

Read-only durable state plus whether the worker lock is held:

```bash
cd ~/Projects/steroids-ai-harness
node bin/steroids-worker.mjs --status
```

Tail the completion ledger (every heartbeat and tick lands here):

```bash
tail -n 50 ~/.harness-completion.jsonl
```

## Environment caps

Set these in a drop-in `~/.config/systemd/user/steroids-worker.service.d/worker.conf`
(or the existing `smoke.conf`/`brain.conf`), then `systemctl --user daemon-reload`:

| Variable | Default | Meaning |
|---|---|---|
| `WORKER_BUDGET_MS` | `86400000` | Absolute 24h budget; `deadlineAt = startedAt + budget`, checked every tick |
| `WORKER_MAX_GOAL_ATTEMPTS` | `5` | Max work-loop attempts per goal/task before capping |
| `WORKER_MAX_CALLS` | `0` (unlimited) | Hard cap on total calls |
| `WORKER_MAX_COST_USD` | `0` (off) | Hard cap on total cost in USD |
| `LOOP_AGENT_BRAIN` | `z-ai` (code fallback) | Brain script run as `chat -p <prompt> -t -o <out>`; replaced by a fake in tests. The `smoke.conf` drop-in points it at `scripts/brain.mjs` |

The worker reads only these caps plus `WORKER_POLL_MS`, `WORKER_STATE_DIR`,
`WORKER_LOCK_STALE_MS`, `WORK_LOOP_TIMEOUT_MS`, `FREEQUEUE_CLAIM_TTL_MS`,
`WORKER_GOAL`, and `HARNESS_DIR`. It never
reads or logs secrets; brain auth is the provider CLI's own credentials, not a
steroids env file.

## Kill / resume test

`resumeCount` increments every time the worker restarts with an unfinished task
(`bin/steroids-worker.mjs` persists `currentTaskId` before each work-loop spawn, so
a restart resumes from the task checkpoint instead of zero).

Steps:

1. Start the service and let it claim a task.
2. Kill it: `systemctl --user stop steroids-worker.service`
   (or `pkill -f steroids-worker.mjs`).
3. Confirm `resumeCount` in `~/.local/state/steroids-247/worker-state.json` is
   `>= 1` and `currentTaskId` still names the interrupted task.
4. Start again: `systemctl --user start steroids-worker.service`.
5. Confirm the next tick reports `action: resumed` from checkpoint and
   `resumeCount` increased.

Simulate one tick + checkpoint/resume cycle without the queue, a spawn, or disk
writes:

```bash
cd ~/Projects/steroids-ai-harness
node bin/steroids-worker.mjs --dry-run --goal smoke-test
```

## Failure triage

| Symptom | Likely cause | First response |
|---|---|---|
| Ticks stop, `is-active` inactive | Service not enabled / crashed | `systemctl --user status steroids-worker.service`; `enable --now` |
| `worker.lock` held but no ticks | Dead or wedged holder | Lock self-recovers when the pid is gone or silent past `WORKER_LOCK_STALE_MS`; otherwise remove `worker.lock` manually |
| Repeated `429` / rate-limit rows in the ledger | Brain hitting a rate cap | The brain backs off (bounded retries) then fails closed, leaving no output file; wait, then check `WORKER_MAX_CALLS` / `WORKER_MAX_COST_USD` |
| Task never completes | `MAX_GOAL_ATTEMPTS` reached or goal capped | Inspect `goalAttempts` and `lastFailures` in worker-state.json; raise `WORKER_MAX_GOAL_ATTEMPTS` or fix the failing check |
| Two workers running | `worker.lock` O_EXCL + liveness check; second worker exits 0 | Confirm only one holder via `--status` |

Stalled repins / 429 backoff: when the brain returns a 429 (rate limit) it retries
with bounded backoff and then fails closed, leaving no output file. The worker
logs the tick error and continues on the next poll. Triage means checking
`journalctl --user -u steroids-worker.service` for the `tick error` line, then
confirming `~/.harness-completion.jsonl` shows the heartbeat stopped, then
throttling or raising `WORKER_MAX_CALLS` / `WORKER_MAX_COST_USD`.

## Rollback

`disable --now` stops the resident loop and the lock is released on SIGTERM:

```bash
systemctl --user disable --now steroids-worker.service
```

State (`worker-state.json`, `worker.lock`) stays under `WORKER_STATE_DIR`
(default `~/.local/state/steroids-247`) so the next enable resumes from the last
checkpoint; clear that directory only when you want a fully fresh start.
