# Harness gate cache

The gate cache is the local snapshot of the VM gate verdict, kept for
diagnostics: `run.mjs doctor` and `gate-explain.mjs` read it. Note that
`run.mjs gate` itself does NOT read the cache — the VM verdict was removed
on 2026-12-14 and the real gate is local-only (harness/run.mjs:1456-1458).
Its implementation lives in `harness/gate-cache.mjs`; the writer is
`vm-gate-status.mjs` (also reachable as `node vm.mjs status`).

By default the cache is `~/vm-loop-status.json`. Set
`HARNESS_GATE_CACHE` to override the path (tests and parallel harnesses
use this to isolate their cache row).

## What is stored

Each refresh rewrites the whole cache file as one verdict row:

```json
{
  "ts": "2026-12-17T12:00:00.000Z",
  "vm": "user@oracle-vm",
  "ok": true,
  "ageSeconds": 0,
  "stale": false,
  "status": "...",
  "score": 90,
  "threshold": 90,
  "complete": true,
  "nextAction": "..."
}
```

- `ts` is the timestamp of the moment the row was written. It is the
  only timestamp consumers trust: readers recompute the age from `ts`
  on every read, because a refresh that silently stopped running is
  exactly the failure a cached `ageSeconds: 0` would hide.
- `ok`, `score`, `threshold`, `complete`, and `nextAction` are the
  verdict fields reported by the VM.
- `ageSeconds` / `stale` in the file describe the row at write time
  only; they are not evidence on later reads.

## The 15-minute staleness window

`GATE_TTL_MS` is 15 minutes (`15 * 60 * 1000`). On each read,
`readGateCache()` computes `age = now - Date.parse(ts)`:

- age <= 15 minutes: the row is **fresh** and its verdict may be used.
- age > 15 minutes: the row is **stale** and its score must be ignored,
  however green it looks.
- a timestamp more than 60 seconds in the future is also untrusted
  (treated as stale, flagged `future`): clock skew must not extend a
  verdict's life.

Why so strict? A dead refresh looks exactly like a green gate. Without
the window, the loop can sit idle reporting "complete" from a verdict
nobody has re-checked in hours.

## Fails closed when stale or missing

The cache **fails closed**: when the verdict cannot be trusted, cache
consumers report it untrusted (`VM_UNKNOWN` from `vmVerdict()` — never a
pass), and `gate-explain` marks the `vm-cache` component failed. The real
gate never consults the cache, so a stale row cannot open or close it —
its verdict comes only from local conditions. A stale verdict is not a
failing grade either — it is no verdict at all. All of these count as
stale or missing:

| Condition | Result |
| --- | --- |
| Cache file missing or unparsable | `missing: true`, `stale: true` |
| `ts` missing or not a valid date | `missing: true`, `stale: true` |
| Row older than 15 minutes | `stale: true`, score ignored |
| Timestamp >60s in the future | `stale: true`, `future: true` |
| `ok: false` (refresh failed, or no `VM_HOST`) | `stale: true`, error shown |

In every case the printed line says the cached score is **NOT
trusted**, and names the remedy (refresh the VM gate status).

## Task fingerprint binding

A fresh cache row is necessary but not sufficient: the verdict is also
bound to one specific task by its **task fingerprint**. When a task is
approved, the queue stores a `.pin` sidecar holding a fingerprint
computed from the goal, the checks, the workdir, and the pass/fail
policy (threshold, parity threshold, evidence/parity requirements).

`pinStatus()` in `harness/auto-rate.mjs` recomputes that fingerprint
from the current task file and compares it to the pin:

- fingerprint mismatch (goal/checks/workdir/policy edited after
  approval) — gate stays closed, even with a fresh cache;
- policy mismatch between pin and task — gate stays closed;
- pin sidecar missing for a queue-owned task — not approved, closed.

So a verdict earned by one version of a task never transfers to an
edited task. Changing the task means a human re-approves it
(`approve`) or re-pins it (`repin`), which recomputes the fingerprint;
only then can a fresh rating bind to the new task.

## Forcing a fresh verdict

There are two different refreshes, and confusing them wastes rounds:

1. **Refresh the cache row** (new `ts`, new VM verdict — for the
   diagnostic consumers, not for the gate verdict):

   ```bash
   node vm-gate-status.mjs        # or: node vm.mjs status
   ```

   This SSHes to `$VM_HOST`, runs the VM gate status, and rewrites
   the cache with `ts = now`. It requires `VM_HOST=user@host`; with
   no `VM_HOST` configured the harness is local-first and writes an
   `ok: false`, stale row instead of SSHing anywhere. `maybeRefresh()`
   exists to queue a throttled background refresh (at most once per
   60s, only when `VM_HOST` is set and `HARNESS_NO_REFRESH` is unset),
   but nothing in the tree calls it today — refreshes are manual or
   cron-driven.

2. **Re-rate the task** (checks re-executed against the current
   fingerprint):

   Re-rating is `rateTask()` in `harness/auto-rate.mjs` — the resident
   worker runs it at claim time (bin/steroids-worker.mjs
   `workClaimedItem()`), executing the pinned checks and writing a fresh
   ledger row. It is what binds a rating to the task's current
   fingerprint; rows from an older fingerprint stop counting.

   ```bash
   node harness/run.mjs gate      # evaluate + decide — run by the human,
                                  # agents are blocked on purpose
   ```

   `run.mjs gate` does NOT re-execute checks: it reads the pin, the latest
   matching ledger row, and the local conditions, then prints the verdict.
   If the fingerprint changed, re-approve/repin first (above); gating a
   mismatched task correctly stays closed.

To diagnose without rating, use the read-only explainer:

```bash
node gate-explain.mjs [--session <id>] [--json]
```

It prints the cache file, its `ts`, its age, and each gate component
with its next action. It is a prediction, not a verdict — the human
real gate decides done.

### Local-first mode

The gate has been local-only since 2026-12-14 (VM removed): `run.mjs
gate` decides from local conditions — active approved task at/above
threshold, pin fingerprint valid, no open prose, evidence/parity
satisfied. `HARNESS_LOCAL_GATE=1` is still accepted (run.mjs:75 sets it
when `VM_HOST` is unset, and `npm run gate:local` sets it) but is no
longer needed — run.mjs:1466. The cache-side `VM_UNKNOWN` label
(`vmVerdict()`) marks "could not refresh the remote cache" for the
diagnostic consumers; it is never a pass and never a local fail.

## Troubleshooting

- `STALE ... NOT trusted; refresh queued` — cache older than 15 min;
  refresh (step 1), then re-check.
- `no usable status cache` — file missing, malformed, or `ts`
  unreadable; refresh writes a valid row.
- `VM_HOST not set` — local-first mode; set `VM_HOST` for the VM
  gate or use the local gate.
- `FUTURE timestamp` — clock skew; fix the clock, then refresh.
- Fresh cache but gate closed — look at the other components:
  fingerprint/pin mismatch, below-threshold score, unacknowledged
  prose checks, or missing evidence/parity. `gate-explain` lists
  each one with its exact next step.
