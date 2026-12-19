# LETTA-CODE DEEP DIVE — unattended-durability patterns for steroids (agent 3/8, BEST)

Read-only analysis of `/home/twigrapper/Projects/letta-code` (Apache-2.0; architectural reference only —
cannot run live: needs LETTA_API_KEY + Letta REST). Mapped onto steroids modules:
`bin/steroids-worker.mjs`, `scripts/brain.mjs`, `harness/queue-once.mjs`, `evals/harness-score.mjs`,
plus `bin/steroids-queue.mjs` (queue service) where the lease actually lives.

## 1. Pattern inventory (file:line, all under letta-code/src)

### Scheduler cadence
- Constants: tick 60s, GC hourly, lease-heartbeat 1s (scoped), lease retry 30s, max 3 retries,
  then slow retry every 5min — `cron/scheduler.ts:82-87`.
- Tick = holdLease → recover() → read store → per-task match; minute-key dedup (`state.fired` cleared
  per minute) — `cron/scheduler.ts:511-570`, `:99-101`, `:519-524`, `:544-545`.
- Per-task jitter offsets spread thundering-herd fires — `cron/scheduler.ts:546-562`.
- Burst behavior tested: one tick queues all 27 due tasks in a single fire transaction —
  `cron/scheduler-burst.test.ts:13`.
- Missed one-shots: >5min past `scheduled_for` → marked `missed`, never fired late —
  `cron/scheduler.ts:208-250`. Invalid cron reported once, `failed_count++` — `cron/scheduler.ts:161-206`.

### Lease / lock / fencing
- Scheduler lease = `{pid, token(randomUUID)}`; claim refuses live owners, refresh verifies
  token match, release checks token — `cron/cron-lease.ts:7-17`, `:71-101`, `:102-142`, `:143-157`.
- Lease liveness defeats PID reuse: owner record carries `process_start_ticks` + `boot_id`;
  both compared against `/proc/<pid>/stat` + `/proc/sys/kernel/random/boot_id` —
  `cron/process-identity.ts:75-91`, `:93-138`, `:185-223`; written at claim time `cron/cron-lock.ts:113-118`.
- `crons.lock` directory lock: mkdir + hardlinked `owner.json`, stale reap after 30s via
  rename-to-retired + inode/token recheck + pin files, 5s acquire deadline with 50-100ms jitter —
  `cron/cron-lock.ts:18-20`, `:53-100`, `:102-162`.
- Generic file lock: `O_EXCL` write + hardlink publish, permit file, reap-marker serialization,
  staleMs 90s / timeout 10s defaults — `utils/file-lock.ts:24-29`, `:56-85`, `:98-123`, `:151-196`, `:223-255`.
- Store mutations = read-modify-write inside the lock, published via tmp-file `wx` + rename +
  `syncDirectory` (fsync) — `cron/cron-store.ts:56-72`, `utils/durable-lock-async.ts:80-108`.
- Lease refresh fast path is read-only; only a tombstone-restore needs a write —
  `cron/cron-store.ts:118-142`. Heartbeat on lease loss: stop (all-scope) or reclaim (scoped) —
  `cron/scheduler.ts:477-509`. Retry ladder tested — `cron/scheduler-lease-retry.test.ts:38`.
- Memory checkout serialized by a lock inside the memory git dir, `reapOnlyDeadOwner: true` —
  `agent/memory-operation.ts:14-28`.

### Retry / backoff / error recovery
- Transient API reads (408/429/5xx/timeouts) retry with `min(30s, 1s*2^n)`; anything else fails fast
  with a typed error — `headless-super-run-wait.ts:65-99`.
- Queue-buffer-full fire → task marked failed with reason `queue_full`, `failed_count++`, run-log row —
  `cron/scheduler.ts:338-354`. Publish failure inside a fire transaction rolls back claims/queues —
  `cron/cron-fire.ts:205-233`.
- Git memory sync: push failure → fetch + integrate + retry; merge conflict → typed repair path —
  `agent/memory-sync.ts:458-461`, `:490-640`.

### Budget enforcement
- `LETTA_RUN_MAX_COST_USD` cap; per-usage-event cost metering; at 85% publishes a spend file with a
  wrap-up instruction ("launch no new work, commit what you have, and finish") — `usage/run-budget.ts:11-57`.
- Hard stop at limit: `stop_reason: max_steps` exit — `headless-run-limits.ts:86-100`; `maxTurns` cap —
  `headless-run-limits.ts:52-61`. On budget stop, uncommitted memory is git-committed so work survives —
  `headless-run-limits.ts:105-122`.

### Self-wake / sleep-wake / occurrence durability
- Each scheduled fire is a persisted occurrence `taskId@<ISO-time>` with a
  claim → started → settled/dropped lifecycle in a per-task JSONL run log (2MB / 2000-line prune) —
  `cron/cron-fire.ts:25-31`, `cron/run-log.ts:47-48`, `:103-135`.
- Restart recovery: `recover()` replays claimed-but-unsettled occurrences (ordered by chain) and drops
  ones interrupted — no double-fire, no silent loss — `cron/cron-fire.ts:262-287`, `:339-346`; called
  every tick — `cron/scheduler.ts:517`.
- Fire-and-forget enqueue with receipt, then poll-wait: `onWake` fires when a new child run appears;
  idle detection (`loop_state=WAITING_ON_INPUT` + active bash/monitor counts) triggers `onIdle` —
  `headless-super-run-wait.ts:34`, `:173-204`, `:224-229`; 60s run-link grace before declaring failure —
  `headless-super-run-wait.ts:241-250`.
- Autonomous-prompt contract injected into every scheduled turn: "You are running autonomously: no user
  is watching this turn and questions will not be answered…" — `cron/scheduled-task-prompt.ts:37-40`.
- Orphan self-kill: exit when reparented to PID 1 — `utils/orphan-detection.ts:3-16`.
- Reflection/"dream" is a server-enqueued run (cloud) or a local workflow writing memory files —
  `agent/reflection-runs.ts:54-71`, `headless-dream-local.test.ts`.

### Memory blocks (letta-code's memfs)
- Memory = git-backed markdown filesystem under `.letta/agents/*/memory` with tree-shape limits
  (max lines/chars/children) — `agent/memory-filesystem.ts:25-31`.
- Single-writer via the memory-operation lock (`agent/memory-operation.ts`); post-turn sync bounded to
  an 8s wait cap — `agent/memory-post-turn-sync.ts:20-22`; layout enforced by a git-hook validator —
  `agent/memory-constraints.ts:12+`.

## 2. TOP 5 patterns steroids should adopt (+ acceptance checks)

Steroids evals run with `node --test "evals/*.test.mjs"` (package.json:16). All checks below are new
test files in that dir; commands assume repo root `/home/twigrapper/Projects/steroids-ai-harness`.

### P1 — Fenced lock identity: pid + start-ticks + boot_id (ADOPT)
Steroids liveness = `process.kill(pid,0)` (EPERM counts alive) + 30min staleness
(`steroids-worker.mjs:61-64`, `:83`; same pattern in `steroids-queue.mjs:77-108`). The lock payload
already records `startedAt` (`steroids-worker.mjs:78`) but never verifies it. After a reboot with PID
reuse (or an EPERM-owned recycled pid), a dead holder looks alive and the worker idles up to
LOCK_STALE_MS. Letta verifies `process_start_ticks` + `boot_id` before trusting a pid
(`process-identity.ts:93-138`). Map: in `acquireLock`/`heartbeat`/`pidAlive`
(`steroids-worker.mjs:61-95`), read `/proc/self/stat` field 22 + boot_id into the lock payload and
require all three to match before treating a holder as live.
Acceptance: `node --test evals/lock-identity.test.mjs` — lock with live pid but wrong start_ticks →
stolen; wrong boot_id → stolen; full identity match → refused.

### P2 — Token-fenced lease heartbeat, gated on lock ownership (ADOPT)
Letta's scheduler lease is pid+token fenced; refresh verifies the token and lease loss stops/reclaims
(`cron-lease.ts:71-142`, `scheduler.ts:477-509`). Steroids' queue lease is unfenced — any ledger row
with matching taskId/sessionID keeps an item alive (`steroids-worker.mjs:52-59`; stall detection
`steroids-queue.mjs:276-295`) — and the worker's heartbeat interval fires even if `worker.lock` was
stolen: the `setInterval` callback (`steroids-worker.mjs:310-313`) never re-checks lock ownership
(only the separate `heartbeat()` at `:330` does). A second worker can therefore inherit a lease the
first one is still heartbeating. Map: (a) gate `appendHeartbeat` on `readLock()?.pid === process.pid`;
(b) queue items carry a `claimToken`; heartbeat rows carry it; `steroids-queue.mjs` stall detection
counts only rows with the current token (tombstone-style, `cron-lease.ts:126-133`).
Acceptance: `node --test evals/lease-token.test.mjs` — steal worker.lock mid-hold → no further
heartbeat rows from the old holder; queue tick ignores heartbeat rows with a stale token.

### P3 — Durable occurrence log with idempotent ids + crash replay (ADOPT)
Steroids resume is state-file-only (`steroids-worker.mjs:306-309`): a crash between `saveState` and
the ledger write lets a restarted worker re-run a brain call that actually completed, burning
`goalAttempts`. Letta persists every fire as `taskId@<ISO>` with claim→started→settled/dropped rows
and replays unsettled claims on restart (`cron-fire.ts:25-31`, `:262-287`, `:339-346`). Map: in
`executeTick` before `workClaimedItem` (`steroids-worker.mjs:243-299`), append
`{"event":"occurrence-claimed","occurrenceId":"<taskId>@<ts>","pid":...}` to the ledger; at startup,
unsettled occurrences get an `interrupted` drop row and count as one attempt. Also adopt letta's
durable publish for `saveState`/queue writes: current tmp+rename (`steroids-worker.mjs:145-150`)
lacks fsync; letta's `replaceFile`+`syncDirectory` (`durable-lock-async.ts:80-108`) is the reference.
Acceptance: `node --test evals/occurrence-replay.test.mjs` — state file with `currentTaskId` and no
settle row → restart yields exactly one `interrupted` drop + one resume; `goalAttempts` +1 once.

### P4 — Budget wrap-up zone + commit-on-stop (ADOPT)
Letta publishes an 85%-of-budget wrap-up instruction and git-commits memory at the hard stop
(`run-budget.ts:20-41`, `headless-run-limits.ts:86-122`). Steroids caps are binary: at MAX_CALLS /
MAX_COST_USD the item is released with no warning zone and no persistence of partial progress
(`steroids-worker.mjs:282-283`). Map: (a) `writeGoalPrompt` (`steroids-worker.mjs:228-239`) appends a
wrap-up clause ("finish what you have, start nothing new") when `calls`/`costUsd` ≥ 85% of cap;
(b) on `release("calls"|"cost")`, append a ledger row snapshotting `lastFailures[id]` so the next
window resumes with context. This is the single cheapest durability win here.
Acceptance: extend `evals/loop-budget.test.mjs` — at 85% the generated prompt file contains the
wrap-up marker; cap-release appends a `capped` ledger row with failures. Run:
`node --test evals/loop-budget.test.mjs`.

### P5 — Missed-run policy + per-window dedup (ADOPT, small)
Letta marks one-shots >5min past due `missed` instead of firing late (`scheduler.ts:208-250`) and
dedups per task per minute (`scheduler.ts:519-524`, `:544-545`). Steroids has no expiry: an
impossible goal is auto-repinned up to MAX_AUTO_REPINS, each repin burning a 30-min lease
(`steroids-queue.mjs:308-311`) — the same treadmill the `hasRelativePathCmd` patch fixed for one
class (`steroids-queue.mjs:250-262`). Map: in `tick()`, items past an expiry (e.g. `expiresAt` or
age > N windows) → status `missed`, parked for human repin, excluded from auto-repin.
Acceptance: `node --test evals/missed-task.test.mjs` — expired item → tick parks it as `missed`,
no claim, `autoRepins` unchanged.

### Explicitly REJECTED (with reason)
- **WebSocket runtime pump / in-process scheduler singleton** (`scheduler.ts:409` module-level
  `context`; enqueue via `getActiveRuntime()` → "No active runtime" task failure `scheduler.ts:299-309`).
  Steroids is a systemd-resident disk-first poller; a live-runtime object model adds reconnect state
  and a new fail-closed gap for zero gain over the tick loop. Adopt only the idle-detection
  *semantics* as pure functions over ledger rows.
- **Directory-lock ceremony** (`cron-lock.ts` mkdir+hardlink+rename+pin dance, `:53-162`). Correct for
  letta's cross-platform desktop; over-engineering for single-host Linux where O_EXCL already gives
  steroids its single authority. Take the identity check (P1), skip the Windows/retired-dir machinery.

## 3. What letta does better that steroids must NOT copy

1. **Server-held execution state.** Letta's progress lives in Letta REST resources (conversations,
   runs, super runs; the CLI polls them — `headless-super-run-wait.ts:136-291`,
   `backend/api/conversation-enqueue.ts`). Steroids' authority is `queue.json` + the ledger on disk;
   a restart must resume with zero network. Any pattern that needs a reachable server to make progress
   violates local-first fail-closed: if the brain can't run, the item fails — it never hangs on I/O.
2. **Key-holding broker architecture.** Letta holds OAuth/device credentials and routes model traffic
   through its client/server (`auth/openai-oauth.ts`, `auth/desktop-credentials.ts`, LETTA_API_KEY).
   Steroids' `brain.mjs` keeps keys env-only, never in argv/logs (`brain.mjs:8-9`) and spawns local
   CLIs directly. Do not introduce a broker process that holds keys on behalf of workers — every extra
   key-holder is an extra fail-closed surface.
3. **Socket-driven wake.** `TO_SUBSCRIBERS` broadcasts + `emitProtocolV2Message`
   (`scheduler.ts:125-149`) require a live listener and die with it ("No active runtime" fails the
   task, `scheduler.ts:299-309`). Polling + ledger heartbeat degrades gracefully across crashes; a
   24h unattended worker must never depend on a connection being up to notice work.
4. **Cross-platform lock archaeology.** win32 EPERM retries (`durable-lock-async.ts:60-78`), non-Linux
   `ps` fallbacks (`process-identity.ts:205-221`), retired-directory reap (`cron-lock.ts:75-99`).
   Steroids is Linux-only; copying this adds attack/maintenance surface without a threat model.
5. **Server-enqueued reflection/dream.** `enqueueReflectionRun` ships self-improvement to a cloud job
   queue (`reflection-runs.ts:54-71`). Steroids' reflection must stay local and inspectable: memory as
   git-committed files (the commit-on-stop *principle* of `headless-run-limits.ts:105-122` is worth
   adopting; the cloud queue is not), ratings via `evals/harness-score.mjs` gates, all visible in the
   ledger.

## Bottom line
Steroids already has letta's two hardest durability ideas in embryo: O_EXCL single-authority locks and
a disk-first resume-from-checkpoint worker. The gap is *fencing*: letta proves every ownership claim
with token + process identity + boot id, and proves every fire with an idempotent occurrence row.
P1-P3 close that gap in ~150 lines total; P4-P5 are small policy wins that directly kill the
lease-burn treadmills steroids has already had to patch twice (`steroids-queue.mjs:250-262`,
`steroids-worker.mjs:268-276`).
