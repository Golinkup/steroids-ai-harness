# Unattended 24h worker

`bin/steroids-worker.mjs` is one resident Node process that keeps working while the
owner is away. Hand it a goal via `WORKER_GOAL` (or via the queue's `add`/`tick`
machinery) and it drains the queue for up to 24 hours, restarting from durable
state instead of memory.

## What it does

- Every `WORKER_POLL_MS` (default 15s) it calls `bin/steroids-queue.mjs tick`
  (with `--id` when resuming) to claim/confirm **at most one** item under the
  existing `queue.lock`, then runs `scripts/work-loop.mjs` **once** via
  `spawnSync` to actually execute it. No overlapping work-loop runs.
- The queue service (`steroids-queue.service`, 15s tick) remains the claim
  authority. It never executes an agent, so the worker also adopts whatever
  item currently owns the active slot. Both go through `queue.lock`.
- Durable JSON at `~/.local/state/steroids-247/worker-state.json`:
  `startedAt`, `deadlineAt` (absolute 24h budget), `lastTick`, `currentTaskId`,
  `lastRunTaskId`, `resumeCount`, `goal`. The id is written **before** each
  work-loop spawn; a restart re-reads the file and resumes from the task's own
  checkpoint/`status.json`.
- `worker.lock` (O_EXCL + stale-lock recovery) guarantees a single worker. It is
  a different filename from `queue.lock`, so it cannot interfere with the queue
  service. The lock is heartbeated each tick and released on SIGTERM/SIGINT.
- No secrets are read or printed. The brain/API key stays in the 0600
  `worker.env`; work-loop inherits it from the environment.

## Commands

```bash
# simulate one tick + checkpoint/resume cycle; no queue, no spawn, no writes
node /home/twigrapper/Projects/steroids-ai-harness/bin/steroids-worker.mjs --dry-run --goal smoke

# read-only: durable state + whether the worker lock is held
node /home/twigrapper/Projects/steroids-ai-harness/bin/steroids-worker.mjs --status

# resident mode (no args) — this is what the service runs
node /home/twigrapper/Projects/steroids-ai-harness/bin/steroids-worker.mjs
```

Dry-run prints one JSON line containing `state`, `checkpoint`, `lease`, `tick`
and `goal`, and exits 0 immediately. Any bad argument prints usage to stderr
and exits 2.

## Env vars

| Var | Default | Purpose |
|---|---|---|
| `WORKER_GOAL` | unset | goal recorded into durable state |
| `WORKER_POLL_MS` | `15000` | delay between ticks |
| `WORKER_BUDGET_MS` | `86400000` | 24h budget; deadline is absolute from `startedAt` |
| `WORKER_STATE_DIR` | `~/.local/state/steroids-247` | state + lock location |
| `WORKER_LOCK_STALE_MS` | `1800000` | stale single-instance lock age |
| `WORK_LOOP_TIMEOUT_MS` | `1800000` | max one work-loop execution |
| `FREEQUEUE_CLAIM_TTL_MS` | `2700000` | queue claim lease TTL (read-only here); 45 min covers the ≈21 min worst-case brain wall (PERF-SCALE §2a item 4) |

Existing work-loop env (`LOOP_AGENT`, `LOOP_AGENT_BRAIN`, `WORK_LOOP_REPO`,
`WORK_LOOP_QUEUE`, `WORK_LOOP_MAX`, `WORK_LOOP_ATTEMPTS`) is inherited unchanged.

## Enable as a service (documentation only — NOT executed here)

Unit `~/.config/systemd/user/steroids-worker.service`:

```ini
[Unit]
Description=Steroids autonomous worker (24h, one task at a time)
After=default.target steroids-queue.service
Wants=steroids-queue.service

[Service]
Type=simple
WorkingDirectory=/home/twigrapper/Projects/steroids-ai-harness
EnvironmentFile=/home/twigrapper/.config/steroids/worker.env
ExecStart=/usr/bin/node /home/twigrapper/Projects/steroids-ai-harness/bin/steroids-worker.mjs
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=steroids-worker

[Install]
WantedBy=default.target
```

Install/verify (owner runs these; this file does not):

```bash
systemctl --user daemon-reload
systemctl --user enable --now steroids-worker.service
systemctl --user is-active steroids-worker.service
journalctl --user -u steroids-worker.service -f
```

Linger is already `yes` (`loginctl show-user twigrapper -p Linger`), so the
user manager and this service survive logout. Keep the key only in the 0600
`worker.env`, never in the unit file or logs.

> **K worker lanes (wave-12):** this README describes the SINGLE-worker unit.
> The K=3 lane setup (template unit `steroids-worker@.service` + drop-ins,
> `FREEQUEUE_MAX_ACTIVE=3`) lives in `infra/lanes/README.md` — owner enables
> it explicitly; nothing there is auto-installed.

## Five failure modes and guards

1. **Two workers / double-claim** — `worker.lock` O_EXCL + liveness/stale check
   allows one resident process; `queue.lock` serializes claims; `spawnSync`
   keeps one work-loop in flight. A second worker exits 0 without touching state.
2. **Crash mid-task** — `currentTaskId` is persisted before the spawn;
   `resumeCount` increments on restart and tick uses `--id` so work-loop resumes
   from the task's checkpoint/`status.json` rather than restarting from zero.
3. **Dead/wedged holder jams the queue** — stale `worker.lock` is recovered when
   its pid is gone or silent past `WORKER_LOCK_STALE_MS`; the queue's 45m claim
   TTL recovers an `active` item with no fresh ledger row.
4. **Runaway / budget overrun** — absolute `deadlineAt` is checked every tick;
   a single work-loop is capped by `WORK_LOOP_TIMEOUT_MS`; on budget end the
   worker logs `budget-exhausted` and releases the lock.
5. **Bad invocation / secret leak** — only the three documented arg forms are
   accepted; anything else exits 2 with usage on stderr. The worker never reads
   or logs `process.env` secrets; the key is only in the 0600 env file.
