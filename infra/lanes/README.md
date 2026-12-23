# K=3 worker lanes — runbook (owner-operated; nothing here is auto-installed)

PERF-SCALE §2 design (a) + rank 1 (c), wave-12. The queue allows up to
`FREEQUEUE_MAX_ACTIVE` (default 3) concurrent `active` items; each lane is one
`steroids-worker.mjs` process with its OWN state dir (`worker.lock` +
`worker-state.json`), so lanes never fight over a lock and one lane's crash
stalls only its own item (recovered by the queue's lease TTL, never by a
stolen lock).

Why K=3 (measured budget, PERF-SCALE §3): 31.7 GB total / ~17.9 GB available;
per lane ≈ 0.7 GB (worker 58 MB + one-shot brain 0.4–0.6 GB peak + rater
0.1 GB); 4 GB headroom kept for vega/laya CLM peaks (8.7 GB-class) + desktop.
K=3 ≈ 2.1 GB. K=4 fits memory but 4 cores at load 3.8 make gate `cmd:` checks
the CPU ceiling; K≥6: no. CPU, not RAM, caps lanes at 3–4.

## What the diff changes (see Lanes-REVIEW for the full proposal)

- `bin/steroids-queue.mjs`: K-slot claim semantics under the existing
  `queue.lock` (BUG-1: session probe moved outside the lock + fenced
  re-validation; BUG-2: unique tmp name per write); claim TTL 30→45 min;
  `claimedBy` adoption fence (a lane never adopts another lane's item).
- `bin/steroids-worker.mjs`: `WORKER_LANE_ID` identity (`FREEQUEUE_CLAIM_AS`
  on its queue children); lane-safe canonical queue.json read; `LEASE_TTL_MS`
  default 45 min.
- `bin/steroids-feeder.mjs`: inflight gate `< FREEQUEUE_MAX_ACTIVE` instead
  of "nothing in flight"; `FEEDER_INTERVAL_MS=0` legal (no pace floor);
  self-feed serialized under a short lock (K lanes can't skip pool entries).
- Tests: `evals/lanes-acceptance.test.mjs` (the five PERF-SCALE §4 checks).

## Install (owner runs; copy, do not symlink — systemd does not follow links
for drop-in dirs on all versions)

```bash
cd ~/Projects/steroids-ai-harness
mkdir -p ~/.config/systemd/user/steroids-worker@.service.d \
         ~/.config/systemd/user/steroids-queue.service.d
cp infra/lanes/steroids-worker@.service ~/.config/systemd/user/
cp infra/lanes/lanes.conf ~/.config/systemd/user/steroids-worker@.service.d/lanes.conf
cp infra/lanes/queue-lanes.conf ~/.config/systemd/user/steroids-queue.service.d/lanes.conf
systemctl --user daemon-reload
```

## Enable (order matters: queue cap + lanes together)

```bash
# 1. Reload the queue service with the K-slot cap (drop-in above).
systemctl --user restart steroids-queue.service
# 2. Retire the single worker, start the three lanes.
systemctl --user disable --now steroids-worker.service
systemctl --user enable --now steroids-worker@0.service steroids-worker@1.service steroids-worker@2.service
```

Safe alternative order: enable the lanes FIRST (old queue code ignores
`FREEQUEUE_MAX_ACTIVE`; single-slot claim still serializes everything), then
apply the diff + restart the queue service.

## Monitor

```bash
systemctl --user is-active steroids-worker@0.service steroids-worker@1.service steroids-worker@2.service
journalctl --user -u steroids-worker@0.service -u steroids-worker@1.service -u steroids-worker@2.service -f
# per-lane state + lock:
for i in 0 1 2; do WORKER_STATE_DIR=~/.local/state/steroids-247/lane-$i \
  node ~/Projects/steroids-ai-harness/bin/steroids-worker.mjs --status; done
# queue shape (actives must stay <= FREEQUEUE_MAX_ACTIVE):
node ~/Projects/steroids-ai-harness/bin/steroids-queue.mjs list
```

## Rollback (either knob)

```bash
# Soft: single-slot behavior, no code revert (queue + lanes keep running;
# claims serialize to one active again). BOTH SIDES MUST FLIP: the lane
# template carries Environment=FREEQUEUE_MAX_ACTIVE=3 and each worker passes
# its WHOLE env to its `tick` children, so a queue-only flip leaves the
# lane-driven claims enforcing cap 3 (wave-47 rollback sim R2: actives=2
# under a =1 queue knob). The worker-side override drop-in name must sort
# AFTER lanes.conf lexically — '-'(0x2D) < '.'(0x2E), so "lanes-rollback.conf"
# would sort BEFORE lanes.conf and LOSE; "lanes2-rollback.conf" sorts after
# and wins (last assignment to the same var takes effect).
mkdir -p ~/.config/systemd/user/steroids-queue.service.d
printf '[Service]\nEnvironment=FREEQUEUE_MAX_ACTIVE=1\n' \
  > ~/.config/systemd/user/steroids-queue.service.d/lanes.conf
printf '[Service]\nEnvironment=FREEQUEUE_MAX_ACTIVE=1\n' \
  > ~/.config/systemd/user/steroids-worker@.service.d/lanes2-rollback.conf
systemctl --user daemon-reload
systemctl --user restart steroids-queue.service
systemctl --user restart steroids-worker@0.service steroids-worker@1.service steroids-worker@2.service
# post-flip check (read-only): every writer must report =1
systemctl --user show steroids-worker@0.service -p Environment
systemctl --user show steroids-queue.service -p Environment
# Hard: back to the single worker.
systemctl --user disable --now steroids-worker@0.service steroids-worker@1.service steroids-worker@2.service
systemctl --user enable --now steroids-worker.service
```

After a rollback, in-flight items claimed by lanes keep their `claimedBy`
stamp and the fence holds: the single worker never adopts a lane-stamped
item, so each one recovers through the normal lease path (stall -> auto-repin
-> claimed, within the 45-min TTL) instead of being double-worked. Soft
rollback keeps each lane's `WORKER_LANE_ID` across its restart, so its
in-flight item stays adoptable by its own lane (wave-47 sim R3/R5: no new
claims at cap 1; lane stamps never stolen).

## What stays serial (do not parallelize)

1. `queue.json` read-modify-write — always under `queue.lock` (atomic-rename
   write with a unique tmp name).
2. Ledger appends (`~/.harness-completion.jsonl`) — append-only short lines,
   kernel-atomic; K lanes may append concurrently (acceptance check 5).
3. `worker.lock` / `feeder.lock` — one holder each by design; per-lane state
   dirs keep lanes from colliding. `feeder-self.lock` serializes the
   self-feed state RMW only.
4. `steroids.contract.json` per workdir — first-writer-wins init; lanes share
   `--workdir REPO`, so contract lifecycle stays serial per workdir.
5. NIM :4000 RPM pace — the proxy's global lock serializes brains at 35 RPM;
   3 lanes ≈ 1 request / 7 min each. Do not raise `NIM_PROXY_RPM` to "fix"
   lane latency.