# Worker triage guide — 24h resident worker

This guide covers triaging `bin/steroids-worker.mjs`, the resident worker that
drains the queue under the user systemd manager (`steroids-worker.service`).
It is the companion to `docs/24h-worker-runbook.md` (enable/start/stop,
environment caps, kill/resume test, rollback) — this document is for
*diagnosing* why the worker is not making progress: budget-exhausted vs
stalled, heartbeat rows in `~/.harness-completion.jsonl`, `resumeCount`,
429 backoff, SIGKILL resume proof, and fresh-window restart behavior.

## One-line triage

```bash
# 1. Is the service alive?
systemctl --user is-active steroids-worker.service

# 2. What is the durable state and lock?
cd ~/Projects/steroids-ai-harness
node bin/steroids-worker.mjs --status

# 3. What is the service log saying?
journalctl --user -u steroids-worker.service -n 100 --no-pager

# 4. What did the ledger last record?
tail -n 50 ~/.harness-completion.jsonl
```

> **UPDATE 2026-12-17 — the worker is its own goal source and renews its window
> in-process.** On every idle tick the worker calls `maybeSelfFeed()` from
> `bin/steroids-feeder.mjs` and feeds one pool goal when nothing day4 is in
> flight and `FEEDER_INTERVAL_MS` (default 85 min) has elapsed (tick lines show
> `"selfFed":"queue-day4-N"`). The standalone `steroids-feeder.service` is
> disabled by design — the worker is the single feeding authority
> (`docs/feeder.md`). At an expired deadline the worker no longer exits: it logs
> `{"event":"window-renewed","reason":"budget-exhausted: expired deadline
> starts a fresh window",...}` and continues with a fresh 24h window,
> incrementing `resumeCount`. The `budget-exhausted`-then-dead sections below
> describe the pre-2026-12-17 behavior. Grep the journal for
> `window-renewed|selfFed|fresh-window`.

If you only read one thing: compare `deadlineAt` in `worker-state.json` against
`now`. Past deadline = **budget-exhausted** — the running worker renews in-process
(`window-renewed` log line, fresh 24h window); a stopped worker resets to a fresh
window on its next start (`fresh-window`). Within budget but no ticks = **stalled**
(lock, 429 backoff, or capped goal attempts).

## States and what they mean

### budget-exhausted

When `Date.now()` passes `deadlineAt` (`startedAt + WORKER_BUDGET_MS`,
default `86400000` ms = 24h) the loop exits and prints:

```json
{ "event": "budget-exhausted", "deadlineAt": "...", "resumeCount": 2 }
```

Since 2026-12-17 the loop does **not** exit here: it emits `window-renewed`
(see the UPDATE above) and continues with a fresh window. The pre-fix behavior —
exit on exhaustion, which hot-looped under `Restart=always`/`on-failure` and is
what the 50 `budget-exhausted` journal rows from 2026-12-17 show — is gone.

### Fresh-window restart (expired deadline resets)

On every start, `loadState()` reads `worker-state.json`. If `deadlineAt` is in
the past, the worker emits a `fresh-window` event and returns a brand-new
state: a new `startedAt`, a new `deadlineAt` 24h out, `resumeCount` reset to
`0`, cleared `currentTaskId`/`goalAttempts`/`lastFailures`. This means an
expired deadline is a **reset**, not a permanent lockout:

```json
{ "event": "fresh-window", "reason": "expired-deadline", "previousDeadlineAt": "..." }
```

Practical consequence: you usually do not need to do anything — a running worker
crossing its deadline renews itself in-process (`window-renewed`, resumeCount +1)
and keeps ticking. Restart only matters when the service is stopped or dead: the
expired deadline resets on start (`fresh-window`) and a fresh 24h window begins.
Do not edit `deadlineAt` by hand; renewal/restart are the supported resets.

## budget-exhausted vs stalled — decision table

| Symptom | Diagnosis | First response |
|---|---|---|
| `window-renewed` event; `deadlineAt` jumped forward | Budget exhausted, renewed in-process | None needed — worker keeps ticking; only restart if the service is stopped (`fresh-window` reset on start) |
| `is-active` inactive; no `tick` rows for `POLL_MS` × several ticks | Stalled (service not running) | `systemctl --user status ...`; `enable --now` if needed |
| `worker.lock` held but no ticks; holder pid dead or silent past `WORKER_LOCK_STALE_MS` | Stale lock | Lock self-recovers; otherwise remove `worker.lock` manually |
| Ticks run but each ends in `tick error` | Work-loop / brain failure | `journalctl` for the error line; inspect `lastFailures` |
| Repeated `429` / rate-limit rows | Brain hitting a rate cap | Bounded backoff then fail-closed; wait, then check `WORKER_MAX_CALLS` / `WORKER_MAX_COST_USD` |
| `goalAttempts[task] >= WORKER_MAX_GOAL_ATTEMPTS` | Capped on attempts | Inspect `lastFailures`; raise cap or fix the failing check |
| Two workers running (same lane) | Second exits 0 due to `worker.lock` O_EXCL; K-slot lanes (`steroids-worker@0/1/2`, `infra/lanes/`) use per-lane `WORKER_STATE_DIR`s, so different lanes never collide | `--status` per lane confirms one holder each |

## Heartbeat rows in `~/.harness-completion.jsonl`

The worker appends one heartbeat row per claim/adopt/resume tick and one every
`HEARTBEAT_MS` (default 15 min = 45-min `LEASE_TTL_MS / 3`, floor 1 s) while it
holds `currentTaskId`. Each row is:

```json
{ "ts": "...", "taskId": "...", "sessionID": "...", "taskFingerprint": "...",
  "source": "worker-heartbeat", "pid": 12345 }
```

Heartbeats live in the same ledger the queue service reads
(`bin/steroids-queue.mjs:404-405`, `readLedgerTail`) but are a distinct
source, kept out of scoring. A heartbeat row means the worker is alive and still working that task.
If heartbeats stop while `currentTaskId` is still set, the worker is stalled
or dead — check `journalctl --user -u steroids-worker.service` and
`--status`.

Tail it live:

```bash
tail -f ~/.harness-completion.jsonl
```

## resumeCount

`resumeCount` lives in `worker-state.json` (default location
`~/.local/state/steroids-247/worker-state.json`, override via
`WORKER_STATE_DIR`). It increments by one every time the worker starts with an
unfinished `currentTaskId` — i.e. every resume from a checkpoint. It is
**not** incremented on a fresh start with no interrupted task, and it resets
to `0` on a fresh-window restart (expired deadline).

```json
{ "resumeCount": 1, "currentTaskId": "task-7", ... }
```

`resumeCount` is printed on every `tick` line and on the `window-renewed`
event. Use it to answer: "did this worker resume from an interrupted task?"
A stuck `resumeCount` with `currentTaskId` still set means restarts are not
resuming — check that state persists across restarts (the worker writes state
before each spawn so a crash mid-task resumes from disk).

## 429 backoff

When the brain returns a 429 (rate limit) it retries with **bounded backoff**
and then fails closed, leaving no output file. The worker logs the tick error
and continues on the next poll. Triage:

1. `journalctl --user -u steroids-worker.service` → find the `tick error`
   line mentioning 429 / rate limit.
2. Confirm `~/.harness-completion.jsonl` shows the heartbeat stopped for that
   task (worker backed off).
3. Throttle: wait for the rate cap to clear, then confirm heartbeats resume.
4. If 429s persist, review `WORKER_MAX_CALLS` / `WORKER_MAX_COST_USD` caps in
   the drop-ins under `~/.config/systemd/user/steroids-worker.service.d/`
   (`smoke.conf`/`brain.conf`), then `systemctl --user daemon-reload` — the
   worker never reads or logs secrets; brain auth is the provider CLI's own
   credentials, not a steroids env file.

## SIGKILL resume proof

The worker persists `currentTaskId` to `worker-state.json` **before** each
work step (brain + executed checks), so a restart resumes from the task
checkpoint instead of zero — including after `SIGKILL` (`systemctl --user stop` sends SIGTERM, but
`kill -9` / `pkill -9 -f steroids-worker.mjs` is SIGKILL and cannot be
handled).

Proof steps:

1. Start the service and let it claim a task (`currentTaskId` set, `resumeCount`
   incremented on start).
2. Kill it with SIGKILL: `pkill -9 -f steroids-worker.mjs` (or
   `systemctl --user kill --signal=SIGKILL steroids-worker.service`).
3. Confirm `resumeCount >= 1` and `currentTaskId` still names the interrupted
   task in `worker-state.json` — state survived because it was written to disk
   before the spawn.
4. Start again: `systemctl --user start steroids-worker.service`.
5. Confirm the next tick reports `action: resumed` from checkpoint and
   `resumeCount` increased.

The `--dry-run --goal smoke-test` command simulates one claim +
checkpoint/resume cycle in memory only (no queue, no spawn, no disk writes)
and prints the five required tokens (`state`, `checkpoint`, `lease`, `tick`,
`resumed`).

## journalctl

Use the user journal (linger is on, so the manager survives logout):

```bash
# Follow live
journalctl --user -u steroids-worker.service -f

# Last 100 lines, no pager
journalctl --user -u steroids-worker.service -n 100 --no-pager

# Since a time / for the fresh-window or budget-exhausted events
journalctl --user -u steroids-worker.service --since "1 hour ago" \
  | grep -E 'window-renewed|fresh-window|tick error|429'
```

Look for: `tick` event lines (each tick), `tick error` lines (failures),
`window-renewed` (deadline passed, fresh window in-process), `fresh-window`
(expired deadline reset on start), and the worker's `stderr` for brain/work-loop
errors. Combine with
`--status` and the ledger tail for the full picture.

## Quick commands

```bash
systemctl --user is-active steroids-worker.service
cd ~/Projects/steroids-ai-harness
node bin/steroids-worker.mjs --status
journalctl --user -u steroids-worker.service -f
tail -n 50 ~/.harness-completion.jsonl
cd ~/Projects/steroids-ai-harness
node bin/steroids-worker.mjs --dry-run --goal smoke-test
```
