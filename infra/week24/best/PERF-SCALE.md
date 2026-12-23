# PERF-SCALE — parallelism for the steroids harness (fail-closed)

Agent 6/8, BEST initiative. READ-ONLY probe of repo + live services, 2026-12-18 01:44 UTC.
Repo: /home/twigrapper/Projects/steroids-ai-harness. All file:line refs below are to this repo unless noted.

## 1. Measurement (live, 2026-12-17T06:38Z → 2026-12-18T01:44Z, 19.1 h window)

Sources: `~/.local/state/steroids-247/{queue.json,queue-history.jsonl,feeder-state.json,worker-state.json}`,
`~/.harness-completion.jsonl` (32,261 rows), `journalctl --user -u steroids-{worker,feeder,queue}`, `:4000/health`, `free`.

| Metric | Value | Notes |
|---|---|---|
| Goals fed / done in window | 9 fed, 9 done (queue-day4-1..9) | feeder pool size 18, nextIndex 9 → 9 remain; week pool (~114–128 goals) not yet in live feeder |
| Feed interval (actual) | 8.6, 85.0, 85.0, 85.1, 85.0, **577.7**, 85.0, 85.1 min | 7/8 gaps pinned at the 85-min floor (`FEEDER_INTERVAL_MS=5100000`, drop-in); one 9.6 h hole |
| The 9.6 h hole (12:39→22:05Z) | worker logged 684 ticks (~2.9 h wall) inside a 10.5 h window | laptop suspend/worker-down, not pacing logic |
| Per-goal brain+gate latency (claim→done) | n=9: p50 **6.3 min**, mean 10.6, min 1.3, max **32.0** | all-time n=157 p50=1.5 min but p90=527 min (stale-claim artifacts); day4 is the clean sample |
| Latency tail cause | day4-9: 9 launches SIGTERMed at the old 200 s brain timeout, then BRAIN_TIMEOUT_MS=420000; 5 attempts → 32 min | `~/.config/systemd/user/steroids-worker.service.d/*.conf`; brain.mjs:38 |
| **Worker utilization** | **95.5 min busy / 1146 min = 8.3%** | the other ~92% is pacing + suspend idle |
| Queue state now | 156 done / 2 waiting / 1 stalled / **0 active, 0 pending** | queue is *starved by the feeder*, not by the worker |
| Caps this window | calls **34 / 2000**, cost **$0 / 100** (cost unaccounted), goalAttempts max 14 / 40 | worker-state.json; caps are ~1.7% utilized |
| NIM proxy :4000 | 35 RPM global pace, queue depth 0, max_wait 72 h | `~/.config/claude-nim/nim_proxy.py:34,43-60` — pace_slot serializes via global lock |
| Box | 4 cores, load avg 3.8; RAM 31.7 GB total / **17.9 GB available**; laya/vega RSS 5.1 GB (CLM GGUF weights 8.7 GB, INSTALL.md:181); worker RSS 58 MB | `free -m`, `ps` |

**Verdict — the real bottleneck is PACING, not brain latency and not caps.** The 85-min feed
interval (feeder.mjs:1174-1175 `isDue`, gate at 1199: no feed while anything is in flight)
idles the single worker ~92% of the time; median goal finishes in 6.3 min and then waits ~79 min
for the next feed. Caps are at 1.7%. Brain latency only becomes the bottleneck after pacing is
removed (then p50 6.3 / tail 32 min sets the per-lane cycle). Secondary: suspend/downtime holes.
Throughput today: 9 goals / 19.1 h ≈ **0.47 goals/h** → a 128-goal pool ≈ 11 days (matches "6+ days").

## 2. Designs, ranked

### Rank 1 — (c) Pacing-only: shorten the interval, keep one lane (config change, zero code)
- Change: drop-in `FEEDER_INTERVAL_MS=5100000 → 600000` (10 min) or `0`. Nothing else.
- Safety: the single-slot invariant is unchanged — queue.mjs:316 claims one `active` item, and
  maybeSelfFeed's inflight gate (feeder.mjs:1150-1155, 1199) already refuses to feed while any
  item is proposed/pending/active. Lease logic untouched.
- Yield: cycle = max(interval, goal time) ≈ 10 min at p50 → ~5–6 goals/h (**~12×**), 128 goals
  in ~1 day. Caps: unchanged accounting (34 calls/9 goals ≈ 3.8/goal → 128 goals ≈ 490 calls ≪ 2000).
- Why not first place forever: leaves the heartbeat gap (§2b) and one-process failure isolation.

### Rank 2 — (a) N worker lanes sharing one queue (the recommendation, combined with c)
Run K=3 worker processes; queue allows K concurrent actives.

Exact changes:
1. `bin/steroids-queue.mjs:316` — replace the single-slot
   `const active = q.items.find(i => i.status === "active")` with
   `const actives = q.items.filter(i => i.status === "active")`; claim the next pending only when
   `actives.length < MAX_ACTIVE` (new env `FREEQUEUE_MAX_ACTIVE`, default 1 = today's behavior);
   otherwise return `{busy:true, activeId:actives[0].id}` as now.
2. `bin/steroids-queue.mjs:332` — move `pickSession()` (10 s spawnSync, :148-149) **outside**
   `withLock`. It runs *inside* the lock today with a 10 s timeout vs `staleMs=10000` (:89,
   stale-steal at :100): a slow session probe lets a second lane steal queue.lock mid-claim →
   double-claim window. Pre-resolve the session before the lock, or raise tick's staleMs to 60 s.
3. `bin/steroids-queue.mjs:127-131` — `writeQueue` uses a fixed `${QUEUE}.tmp`; make it
   `${QUEUE}.${process.pid}.tmp`. Today safe only because every writer holds queue.lock; item 2's
   stale-steal (or any >10 s lock hold) breaks that assumption.
4. Lease/TTL: set `FREEQUEUE_CLAIM_TTL_MS=2700000` (45 min) in both units so TTL > worst-case
   single-attempt wall (loop wall 1263 s ≈ 21 min per the drop-in comment; WORK_LOOP_TIMEOUT_MS
   30 min, worker.mjs:37). Then the spawnSync heartbeat gap (§2b) cannot cause a mid-call repin:
   claim-time heartbeat (worker.mjs:266) + 21 min wall < 45 min TTL.
5. Lanes: `WORKER_STATE_DIR=~/.local/state/steroids-247/lane-%i` (worker.mjs:28-31 already
   honors it) → each lane gets its own `worker.lock` (:32, O_EXCL :74-89) and `worker-state.json`
   (:31). Systemd template `steroids-worker@.service`, instances 0..K-1, `Restart=on-failure`.
6. Caps per lane: caps live in per-lane state (`state.calls`, worker.mjs:282-285), so they are
   per-lane by construction. Set `WORKER_MAX_CALLS=666`, `WORKER_MAX_COST_USD=33` per lane
   (= 2000/100 ÷ 3) to keep the *window* budget honest; keep `WORKER_MAX_GOAL_ATTEMPTS=40`
   per lane (attempts are per-goal, already keyed by id). Optional later: shared cap file with
   O_APPEND rows counted under queue.lock.
7. Feeder: inflight gate feeder.mjs:1199 `if (inflight.length)` → `if (inflight.length >= K)`;
   interval per c (600000 or 0).

Lock/lease safety argument:
- All queue mutation stays inside `withLock` (queue.mjs:89-109, O_EXCL + dead-pid/stale recovery).
  Claim, lease recovery (:279-296), auto-repin (:302-315), done-marking (:405-414) are already
  per-item loops — they scale to K actives with **zero** changes.
- Contention: K lanes × 15 s poll + queue serve 15 s loop; lock hold ≈ ledger-tail read (bounded
  2 MiB, :64, :274; 62 ms at 6.5 MB per the :59-63 comment) + JSON ops. Retry budget 300×20 ms
  = 6 s (:89) is ample for K≤8; alert on `queue lock busy` (:108).
- Double-claim: prevented by claim-under-lock (:269-337) + unique tmp (item 3) + pickSession moved
  out (item 2). A lane that crashes holding an active item: no heartbeat → queue's per-item lease
  recovery (:279-296) stalls it at TTL → auto-repin (≤3, :308-313) → another lane claims it. That
  is the existing stall→repin path, unchanged.
- Failure isolation: separate processes, separate locks, separate state dirs; one lane's crash
  stalls only its own item (recovered by lease TTL) and never blocks queue.json for others.
  Worker.lock stale-steal (worker.mjs:83, LOCK_STALE_MS 30 min) is per-lane-dir, so lanes never
  fight over each other's lock.

### Rank 3 — (b) Parallel brain calls inside one worker (async spawn; the hardening)
- Gap being fixed: `workClaimedItem` uses `spawnSync` for the brain (worker.mjs:212-216), gate
  (:219-220) and `queueTick` (:157). While spawnSync runs, the event loop is blocked: the
  heartbeat `setInterval` (worker.mjs:310-313, HEARTBEAT_MS=TTL/3=10 min, :39) **cannot fire**,
  `heartbeat()` on worker.lock (:330) cannot run, and ticks stop. Today that is masked because
  one goal = one 21-min attempt < TTL; with (a) + TTL 45 min it is masked again, but any
  >TTL hang still reopens the double-run window.
- Changes: replace the three spawnSync calls with `spawn` + promise; heartbeat a *set* of
  in-flight taskIds (worker.mjs:311 becomes `for (const [id,meta] of inflight) appendHeartbeat(...)`);
  `executeTick` launches up to `MAX_INFLIGHT` concurrent `workClaimedItem` promises, each wrapped
  in its own try/catch + timeout so one rejected brain cannot take the process down.
- Cap accounting: `state.calls` increment (worker.mjs:285) is synchronous single-threaded JS —
  already safe under concurrency; no change.
- Per-call lease: each in-flight id gets heartbeats every TTL/3 regardless of brain duration →
  lease starvation becomes impossible; a crashed call simply stops heartbeating and the queue
  recovers it via :279-296.
- Cost/risk: single process remains a single point of failure (one unhandled crash stalls all
  in-flight goals until lease recovery). That is why (b) ranks *below* (a): process lanes give
  crash isolation; async gives heartbeat liveness. Best combined: (a) lanes, each lane internally
  async with MAX_INFLIGHT=1–2.

### Not proposed
Sub-second feed intervals with K lanes (>4): NIM proxy pace_slot (nim_proxy.py:43-60) serializes
all brains at 35 RPM globally — fine for K≤6 (each brain ≈ 1 request / 7 min), but the box's
4 cores at load 3.8 are already saturated by gate `cmd:` checks (§3).

## 3. Safety envelope — what MUST stay serial, and the lane budget

Must stay serial (with reason):
1. **queue.json read-modify-write** — every writer already inside `withLock` (queue.mjs:89-109);
   the atomic-rename `writeQueue` (:127-131) is only safe under that lock. Never add a writer
   outside it; make tmp names unique so the stale-steal window can't corrupt it.
2. **Ledger appends** (`~/.harness-completion.jsonl`) — append-only single-line `appendFileSync`
   (worker.mjs:52-59; auto-rate rows). O_APPEND + short lines (<4 KB) are kernel-atomic on local
   fs; K lanes may append concurrently. Never rewrite/truncate the ledger; stall detection reads
   it tail-bounded (queue.mjs:64, :274) so concurrent appends are harmless.
3. **worker.lock / feeder.lock** — one holder each by design (worker.mjs:74-89); keep per-lane
   state dirs so lanes don't collide. Never share one lock across lanes.
4. **steroids.contract.json per workdir** — `pin()` writes it only if absent (queue.mjs:218-227);
   all lanes share `--workdir REPO`, so contract init is first-writer-wins and `done install
   --global` (:230-233) is idempotent-but-racy. Keep contract lifecycle serial per workdir
   (or give lanes per-lane workdir copies) — do not parallelize `done init`.
5. **NIM :4000 RPM pace** — the proxy's own global lock serializes requests (nim_proxy.py:38-60).
   Parallel brains queue there by design; do not raise NIM_PROXY_RPM to "fix" lane latency.
Already safe to parallelize: task files are per-sessionID (`taskFileFor`, evals/harness-score.mjs:200-202,
unique `ses_feeder_queue_*` per item), gate is per-session (`run.mjs gate --session`), gate-cache
never blocks (harness/gate-cache.mjs:56), lease recovery/auto-repin are per-item.

Memory/CPU budget (measured): 31.7 GB total, 17.9 GB available now; vega/laya RSS 5.1 GB with
8.7 GB-class CLM peaks on the table (INSTALL.md:181; the 8.7G-peak incident class), Chrome/desktop
~2 GB, swap 8 GB unused. Per lane: worker 58 MB + one-shot `opencode run` brain ≈ 0.4–0.6 GB peak
+ rateTask node ≈ 0.1 GB → **~0.7 GB/lane**. Keeping 4 GB headroom for vega peaks + desktop:
**K=3 lanes** (~2.1 GB) is the safe setting; K=4 fits memory but 4 cores at load 3.8 make gate
`cmd:` checks the CPU ceiling. **K≥6: no.** CPU, not RAM, caps lanes at 3–4.

Projected throughput: (c) alone ~5–6 goals/h; (a, K=3, interval 0) ≈ 3 × (60/10.6 mean) ≈
**15–17 goals/h** → 128-goal pool in **<1 day** (vs 11 days today), bounded by WORKER_MAX_CALLS
(2000/window ≈ 400+ goals at 3.8 calls/goal — fine) and by attempt-tail goals like day4-9.

## 4. Acceptance checks (cmd:) — run hermetically with `HOME=$(mktemp -d)`

Queue state resolves under `$HOME` (queue.mjs:45-48), so a temp HOME isolates every check.

1. **No double-claim** (K lanes race one queue):
   `cmd: T=$(mktemp -d); for i in 1 2 3 4 5 6; do HOME=$T node bin/steroids-queue.mjs add "g$i" --checks "cmd: true" --id queue-t-$i >/dev/null; done; for l in 1 2 3 4; do (FREEQUEUE_MAX_ACTIVE=2 HOME=$T node bin/steroids-queue.mjs tick >/dev/null 2>&1) & done; wait; H=$T/.local/state/steroids-247/queue-history.jsonl; c=$(grep -c '"event":"claimed"' $H); u=$(grep '"event":"claimed"' $H | grep -o 'queue-t-[0-9]*' | sort -u | wc -l); a=$(HOME=$T node bin/steroids-queue.mjs list | grep -c '"active"'); test "$c" -eq "$u" -a "$c" -le 2`
   (claimed count == distinct claimed ids, and never above MAX_ACTIVE)
2. **No lease starvation while alive / recovery when dead**:
   `cmd: T=$(mktemp -d); HOME=$T node bin/steroids-queue.mjs add "g" --checks "cmd: true" --id queue-l-1 >/dev/null; FREEQUEUE_CLAIM_TTL_MS=4000 HOME=$T node bin/steroids-queue.mjs tick >/dev/null; L=$T/.harness-completion.jsonl; echo "{\"ts\":\"$(date -u +%FT%T.000Z)\",\"taskId\":\"queue-l-1\",\"source\":\"worker-heartbeat\"}" >> $L; sleep 2; HOME=$T node bin/steroids-queue.mjs tick | grep -q working; sleep 5; HOME=$T node bin/steroids-queue.mjs tick | grep -q stalled`
   (fresh heartbeat → still `working`; heartbeat stops past TTL → `stalled`, i.e. recovery works and only when it must)
3. **Caps respected per lane**:
   `cmd: T=$(mktemp -d); for l in 0 1; do WORKER_STATE_DIR=$T/lane$l WORKER_MAX_CALLS=1 BRAIN_OPENCODE_BIN=/bin/false FREEQUEUE_ALLOW_NONTTY=1 timeout 25 node bin/steroids-worker.mjs >/dev/null 2>&1 & done; wait; for l in 0 1; do c=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$T/lane$l/worker-state.json','utf8')).calls)"); test "$c" -le 1; done`
   (each lane's own state counts calls; neither exceeds its share; a stub brain makes this hermetic)
4. **Crash isolation**:
   `cmd: T=$(mktemp -d); WORKER_STATE_DIR=$T/a WORKER_LOCK_STALE_MS=8000 BRAIN_OPENCODE_BIN=/bin/false timeout 60 node bin/steroids-worker.mjs & P=$!; sleep 12; kill -9 $P; WORKER_STATE_DIR=$T/b timeout 20 node bin/steroids-worker.mjs >/dev/null 2>&1; test -f $T/b/worker.lock`
   (lane a SIGKILLed mid-work; lane b acquires its own lock and ticks; lane a's item returns to
   the pool via lease recovery, not via a stolen lock)
5. **Ledger integrity under concurrency** (no interleaved rows):
   `cmd: T=$(mktemp -d); for l in 1 2 3; do (for i in $(seq 1 200); do echo "{\"ts\":\"$(date -u +%FT%T.%3NZ)\",\"taskId\":\"x$l\",\"n\":$i,\"pad\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}" >> $T/ledger.jsonl; done) & done; wait; node -e "const l=require('fs').readFileSync('$T/ledger.jsonl','utf8').trim().split('\n'); l.forEach(JSON.parse); console.log(l.length)" | grep -q 600`
   (600 concurrent appends, every line parses — mirrors worker.mjs:57 + auto-rate append paths)

Sequencing recommendation: ship (c) today (one drop-in line), then (a) items 1–7 behind
`FREEQUEUE_MAX_ACTIVE=1` default so the change is inert until the owner flips K, with checks
1–5 in `evals/` as the gate. (b) lands with (a) as the heartbeat-set refactor.
