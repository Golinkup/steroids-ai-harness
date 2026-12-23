# Queue leases and worker heartbeat

A queue **lease** is Steroids' time-boxed claim on one queue item.
It answers one question: is somebody still working this item, or has
the holder gone silent and left the FIFO jammed behind it?

This document covers the claim TTL, the heartbeat rows that refresh
the lease, stalled-claim recovery, and the active-slot rule (K lanes).
The code lives in `bin/steroids-queue.mjs` (claim authority) and
`bin/steroids-worker.mjs` (execution); see also
`docs/worker-triage.md` and `docs/24h-worker-runbook.md`.

## The 45-minute claim TTL

- Default TTL: `45 * 60 * 1000` ms = **45 minutes**
  (`CLAIM_TTL_MS` in `steroids-queue.mjs`, `LEASE_TTL_MS` in
  `steroids-worker.mjs` — both read the same env var). It was **30
  minutes** until wave-12 (PERF-SCALE §2a item 4): the worst-case
  single-attempt brain wall is ≈ 21 min (`BRAIN_TIMEOUT_MS=420000`
  → 3×420 s + 3 s retry budget), and the worker's brain call is a
  `spawnSync` that blocks its heartbeat timer for the whole wall, so
  the TTL must exceed claim-time heartbeat + worst wall. 30 min could
  repin a healthy 21-min attempt mid-flight (the double-run window);
  45 min covers it with margin.
- Override: `FREEQUEUE_CLAIM_TTL_MS` (read-only in the worker).
- The clock starts at claim time: `claimedAt` (falling back to
  `startedAt`, then `createdAt`) on the queue item.
- TTL is not a deadline for finishing the task. A long task is fine
  as long as it keeps proving it is alive (next section). The TTL
  only measures *silence* since the last sign of life.

## Heartbeat rows refresh the lease

The worker appends heartbeat rows to the completion ledger,
`~/.harness-completion.jsonl` — the same ledger the queue service
reads on every tick:

```json
{ "ts": "...", "taskId": "queue-7", "sessionID": "ses_...",
  "source": "worker-heartbeat", "taskFingerprint": "...", "pid": 12345 }
```

- One row is written immediately at claim, before work starts.
- After that, a `setInterval` heartbeat fires every
  `HEARTBEAT_MS = LEASE_TTL_MS / 3` — about **15 minutes** at the
  default TTL, so roughly three heartbeats land per TTL window. A
  long `spawnSync` brain call blocks the timer for its whole wall
  (up to ≈ 21 min), which is exactly why the TTL is 45 min: the
  claim-time row plus one full wall of silence must stay inside one
  TTL window.
- `source: "worker-heartbeat"` is deliberate: the row refreshes the
  lease but is kept **out of scoring**. A heartbeat is proof of
  life, not proof of progress, and never a passing score.
- On each tick the queue takes the newest ledger timestamp for the
  item's `taskId` (matching `sessionID` when both are set) and uses
  `max(claimedAt, last ledger row)` as `lastSeen`. Silence is
  measured from there.

## Stalled-claim recovery

If `now - lastSeen > CLAIM_TTL_MS` on an `active` item, tick marks
it **`stalled`** before claiming anything else:

- `status` becomes `stalled`, with `stalledAt` and a `stallReason`
  such as "no ledger row within 45 min of claim".
- A `{ "event": "stalled", "reason": "claim lease expired" }` line
  is appended to `queue-history.jsonl`.
- Recovery is automatic, capped: with harness auto-approve on
  (default), a stalled item is **auto-repinned** — re-approved as
  `harness-auto-repin`, back to `pending`, fresh fingerprint — up to
  `MAX_AUTO_REPINS = 3` times, then it can be claimed again FIFO.
- Items with relative-path checks and no workdir are *not*
  auto-repinned; they wait for a human `repin --workdir` instead of
  burning 45-minute leases in a treadmill.
- Only a passing harness gate (`run.mjs gate --require-task`)
  finishes an item as `done`. A heartbeat row alone never does.

## The active-slot rule (K lanes)

- `FREEQUEUE_MAX_ACTIVE` (default **3**, PERF-SCALE §2a) caps how
  many items are `active` at once. While fewer than that many are
  active, tick claims the next `pending` item (one per pass); at the
  cap it returns `{ "status": "busy", "activeId": ... }`.
  It never steals the slot from a live holder.
  `FREEQUEUE_MAX_ACTIVE=1` restores the original single-slot rule
  exactly (and is the rollback knob).
- A new claim happens only while a slot is free: the first `pending`
  item (or the requested `--id` if pending) becomes `active`, gets
  `claimedAt`/`startedAt`/`claimedBy`, and is pinned.
- Claiming is serialized under `queue.lock` (an O_EXCL lockfile
  with stale-lock recovery), so the queue service, the lanes and a
  manual `tick` cannot both claim in the same read-modify-write. The
  10 s session probe runs OUTSIDE the lock and the claim is
  re-validated on re-entry (fencing), so a slow probe can never
  open a double-claim window (BUG-1 fix).
- Each claim stamps `claimedBy` with the claimant's lane id. An item
  claimed by another lane is never adopted by this lane (adoption of
  unclaimed items is first-writer-wins under the same lock), so K
  lanes never double-work one item.
- This is separate from `worker.lock`, which guarantees one resident
  worker process PER LANE (each lane has its own `WORKER_STATE_DIR`,
  so lanes never fight over each other's lock), and from the claim
  lease itself, which guarantees a claimed item is still being
  worked. Three different guards: one worker per lane, K claims at a
  time, no silent holders.

## Worked example

1. `tick` claims `queue-7` (lane 0); the worker appends a heartbeat row.
2. At +15m and +30m more heartbeat rows refresh the lease.
3. The lane dies at +35m; no rows after that.
4. At +80m+ (35m + the 45-minute TTL) the next tick sees the silence,
   marks `queue-7` stalled, auto-repins it to `pending`, and the
   FIFO moves on instead of jamming forever — a free slot on any
   lane picks it up.

## Troubleshooting

- Item stuck `active`, no recent rows in `~/.harness-completion.jsonl`:
  the holder is dead or wedged — it will go `stalled` at TTL expiry;
  check `journalctl --user -u steroids-worker.service`.
- Repeated `stalled` on the same item: look at its last ledger rows
  and `lastFailures` in `worker-state.json` before raising caps.
- `busy` with an `activeId` you do not recognize: that item owns
  an active slot (another lane holds it — `claimedBy` says which);
  wait for its heartbeat to lapse or finish it — do not hand-edit
  `queue.json` status to steal the claim.
