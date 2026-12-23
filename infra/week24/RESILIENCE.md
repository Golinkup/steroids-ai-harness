# RESILIENCE.md — steroids-ai-harness 24h unattended worker: week-long failure-mode audit

Audit date: 2026-12-18 ~01:10 SAST (23:10Z). Read-only audit; no code, services, git, or LLM calls touched.
Scope: `/home/twigrapper/Projects/steroids-ai-harness` worker/feeder/queue + brain supply (`scripts/brain.mjs`, `scripts/loop-agent.mjs`) + NIM proxy (`claude-nim-proxy.service` :4000) + systemd units/drop-ins.

## Verdict (one paragraph)

The worker itself is resilient where it matters: crash-resume from disk, stale-lock takeover across reboots, window renewal, and fail-closed brain are all real and were **proven live this boot** (rebooted 00:04 SAST, worker auto-started, resumed `queue-day4-7` to score=100, NRestarts=0). The week-killers are **not** crashes — they are *supply and liveness logic*: (1) the 27-goal pool exhausts in ~27 h, after which the worker idles for the remaining ~5 days of the week **with certainty**; (2) a single goal the brain cannot pass trips the 40-attempt cap, and because the worker keeps heartbeating the capped item, the queue lease never expires — the item is immortal, blocks the FIFO, and the system retries it 40×/day forever (the muse-ember failure pattern, structurally intact); (3) right now the worker is demonstrably holding a dead task id (`queue-day4-7`, done 50 min ago) and can only get work via the queue service's busy-claim path. Everything else (disk, journal, OOM, locks) is mitigated or theoretical at week scale.

---

## Ranked findings

| # | Failure mode | Likelihood (7 d) | Impact | Trips when |
|---|--------------|------------------|--------|------------|
| R1 | Goal pool exhaustion → idle-forever-but-ticking | **CERTAIN (~27 h)** | Week effectively over on day 2 | ~2026-12-19T02:25Z |
| R2 | Capped-item deadlock: heartbeats keep a poisoned item ACTIVE forever | **POSSIBLE–LIKELY** (brain already failed 1,444× on step-5) | Whole queue + feeder stall; repeats daily | First goal needing >40 attempts |
| R3 | Stale-hold: `currentTaskId` never cleared on `not-pending` | **CERTAIN mechanism — live now** | Benign while queue service lives; day-idle if it dies | Every queue-service-side `done` |
| R4 | Brain supply outage (proxy/upstream/quota) burns attempts → feeds R2 | **POSSIBLE** | Fast-fail: 40 attempts in ~10 min; slow-fail ~3 h | Proxy/upstream down or overloaded |
| R5 | Reboot-window `worker.lock` PID-reuse race → clean exit, no restart | UNLIKELY (pid-space gap on this box) | Day-idle, silent | Hard reboot + exact pid collision |
| R6 | Machine power/sleep (laptop) | **LIKELY** (observed 9.4 h off yesterday) | All idle while off | Suspend/shutdown on AC |
| R7 | Unbounded growth: ledger parse cost, opencode.db | UNLIKELY to kill in a week | Latency drag, quantified below | Eval campaigns / daily brain use |
| R8 | `WORKER_MAX_COST_USD=100` is dead code | CERTAIN (already true) | None — protection doesn't exist | n/a |
| R9 | Drop-in edited after boot; daemon-reload pending | done (00:32 edit) | None currently (env matches) | Next restart w/o reload |
| R10 | `WORKER_MAX_CALLS=2000` trip | THEORETICAL (inert at current rates) | Same shape as R2 | Pathological loops only |

---

## R1 — Pool exhaustion: guaranteed idle from ~2026-12-19T02:25Z onward

**Mechanism.** `maybeSelfFeed()` is the only goal source (standalone `steroids-feeder.service` is disabled by design). It feeds `POOL[state.nextIndex]` only when no day4 item is in flight and `FEEDER_INTERVAL_MS=5100000` (85 min) elapsed since `lastFedAt` (`bin/steroids-feeder.mjs:214-233`, interval at `:38`, drop-in `steroids-worker.service.d/brain.conf:8`). When `nextIndex >= POOL.length` it returns `{fed:false, reason:"pool-exhausted"}` (`bin/steroids-feeder.mjs:217-218`). The worker logs that verdict every 15 s tick and **keeps ticking forever** (`bin/steroids-worker.mjs:240-251` → `:314`) — it never exits, never errors, never refills.

**Live numbers (verified now).** `POOL.length=27`, `feeder-state.json: nextIndex=7, lastFedAt=2026-12-17T22:05:14.388Z` → 20 goals left, interval-bound exhaustion ≈ **2026-12-19T02:25:14Z** (~27 h from audit). Next feed due 23:30:14Z (day4-8). No other supply exists: `WORKER_GOAL` env is null (`worker-state.json: goal:null`), and the only non-done queue items are `queue-37`/`queue-53` (waiting-human, prose) and `queue-110` (stalled, `autoRepins=3` — re-pin cap exhausted, `bin/steroids-queue.mjs:62,299-304`). Window renewal does **not** reset feeder state (separate file; `freshState()` in the worker only touches worker state, `bin/steroids-worker.mjs:102-122`).

**Answer to "idle-forever but keep ticking, or exit?"** — Worker-native path: idles forever but keeps ticking (logs `selfFeed:{reason:"pool-exhausted"}` every 15 s). Standalone feeder (disabled): prints `pool-exhausted` and `process.exit(0)` (`bin/steroids-feeder.mjs:257-262`).

**Smallest fix.** Append goals to `POOL` in `bin/steroids-feeder.mjs:56-113` **before ~2026-12-18** (`nextIndex=27` continues seamlessly; nothing re-feeds done ids). Critical: the resident worker loaded the module at process start — **new pool entries require `systemctl --user restart steroids-worker`** (safe: state is on disk, resume path proven). Alternatively run the standalone feeder once manually with the extended pool.

**Honest severity.** Highest-confidence week-killer. Not a crash; a silent 5-day idle. Everything else below is secondary to fixing this.

---

## R2 — Capped-item deadlock: the poisoned item is immortal and blocks everything

**Mechanism (all in `bin/steroids-worker.mjs`).**
1. Per-goal cap: `goalAttempts[id]` incremented per work tick (`:258-262`), capped at `MAX_GOAL_ATTEMPTS=40` (`:40`, `smoke.conf:4`). When tripped: `rec.capped="goal-attempts"; return rec` (`:259-261`) — but `state.currentTaskId` was already set and saved (`:253-256`) and **`appendHeartbeat` already ran** (`:257`, before the cap check).
2. The 10-min heartbeat interval keys off `currentTaskId` (`:290-293`), and every capped tick re-appends a heartbeat at `:257` — so a capped worker writes ~5,760 heartbeat rows/day **and the queue's lease recovery sees a fresh ledger row every time** (`bin/steroids-queue.mjs:265,270-287`: item stays `active`, never `stalled`).
3. The active item holds the **single FIFO slot** (`bin/steroids-queue.mjs:307-314`): the queue service can never claim anything else; auto-repin never triggers (needs `stalled`, `:299-304`).
4. `maybeSelfFeed` only runs when `!d.run` (`bin/steroids-worker.mjs:240`), and `day4Inflight` counts `active` as in-flight (`bin/steroids-feeder.mjs:173-176`) — so **no new goal is ever fed** while the poison holds.
5. At window renewal (`:299-308`), `Object.assign(state, freshState(), {resumeCount})` (`:305`) resets `goalAttempts={}`, `currentTaskId=null` — the next tick **re-adopts the same still-active item** (`bin/steroids-queue.mjs:307-313` returns it; `decide()` "working" branch, `bin/steroids-worker.mjs:175-181`) with a fresh 40 attempts. → **40 brain burns/day, zero progress, forever**, until a human touches the item.

**Evidence this is a live pattern, not theory.** `worker-state.json`: `queue-day4-2` needed **14 attempts** yesterday; `queue-day4-7` needed 4 (first brain attempt at 22:05:29Z logged `brainExit:1`). Proxy log: **1,444 upstream 429/5xx lines for stepfun-ai/step-5-preview** (of 41,190 total error lines). Any goal the brain can't solve in 40 attempts (weak model on a hard check, unparseable reply, wrong file path) enters this loop.

**Caps summary (answer to Q2).** `WORKER_MAX_GOAL_ATTEMPTS=40`: per-goal-id, persists across restarts (state file), resets only on window renewal. `WORKER_MAX_CALLS=2000`: global per window, `calls++` per work step (`:263-265`), resets on renewal — inert (worst realistic ~680 calls/day). `WORKER_MAX_COST_USD=100`: **dead code** — `costUsd` is initialized (`:119`) and checked (`:264`) but never incremented anywhere. None of the caps can *permanently* stop work across windows (renewal resets all), but the goal-attempts cap **does** stop work for the remainder of each window via the hold-not-released path above.

**Smallest fix (describe only).**
- *Minimal, worker-only:* on any `rec.capped`, set `state.currentTaskId = null` before returning (`bin/steroids-worker.mjs:259-264`). Heartbeats stop (interval + tick both key off it), the queue's own 30-min stall recovery (`bin/steroids-queue.mjs:280-286`) + auto-repin≤3 contains the item, and the FIFO drains around it. Cost: the poison gets re-pinned up to 3× (each re-claim re-caps instantly since `goalAttempts[id]` persists — cheap, no brain calls).
- *Cleaner, slightly larger:* add a queue CLI verb (`park <id> --reason worker-capped`) setting status `waiting-human`, and have the worker call it on cap. No repin treadmill.
- *Optional hardening:* lower `MAX_GOAL_ATTEMPTS` (40 is generous for single-file doc goals); consider resetting `goalAttempts[id]` when an item leaves `active` so a re-fed goal isn't pre-capped.

**Honest severity.** HIGH impact, MEDIUM likelihood over a week given observed brain failure rates. This is the structural survivor of the muse-ember QuotaExceeded incident: the quota wall changed models, the 40-attempt-burn-then-hold logic did not.

---

## R3 — Stale-hold on `not-pending`: live right now; masked by the busy-adopt path

**Mechanism.** `executeTick` always calls `queueTick(state.currentTaskId)` (`bin/steroids-worker.mjs:235`), which passes `--id <held>` to the queue (`:153-161`). If the held item is no longer `active`/`pending` (e.g., the **queue service** marked it `done` first), `tick()` returns `{missing:true}` → status `not-pending` (`bin/steroids-queue.mjs:315-320,334`). `decide()` has a clear branch only for `done` (`:165`); `not-pending` falls through to the default `{action:"none", taskId: held}` (`:185`) — **the held id is never cleared**. With a stale held id and no active item, the worker's own tick can only ever look for *that* id (`bin/steroids-queue.mjs:315-317`: `wantId` restricts the claim to the held id) → it can never claim a fresh pending item on its own.

**Live evidence (verified this audit).** `queue-day4-7` marked `done` at 22:18:41Z (queue-history + queue.json); `worker-state.json` still shows `currentTaskId:"queue-day4-7"`; journal shows `{"tick":"not-pending","action":"none","taskId":"queue-day4-7"}` every 15 s from 22:18Z through 23:09Z (50+ min and counting). This is the *normal* outcome whenever serve beats the worker to the `done` marking (`bin/steroids-queue.mjs:396-407` runs in serve's tick too).

**Why work still flows (the rescue path).** When the queue service claims the next item, the worker's tick with the stale held id gets `{busy:true, activeId:<next>}` (`bin/steroids-queue.mjs:311-313`) and `decide()` adopts it (`bin/steroids-worker.mjs:170-174`). Proven live: day4-7 was fed 22:05:14Z while the worker held stale day4-6, claimed by serve 22:05:29-33Z, and the worker's 22:05:29.819Z tick shows `{"tick":"busy","action":"adopted","taskId":"queue-day4-7"}`. **Consequence: the worker is an executor, not a claimer, in practice — it depends on `steroids-queue.service` (PID 903, Restart=on-failure) being alive.** If the queue service dies or its lock jams, the stale-hold worker idles until window renewal (≤24 h).

**Smallest fix.** One line in `decide()` (`bin/steroids-worker.mjs:163-186`): treat `not-pending` with a held id as cleared —
`if (tick.status === "not-pending" && held) return { action: "cleared", run: null, taskId: null };`
Then the next tick claims FIFO directly (`queueTick(null)` → `bin/steroids-queue.mjs:315-317,322-327`) and the dependency on serve-claim disappears. Safe because `not-pending` implies the held item is done/waiting/repin-exhausted — nothing the worker could act on anyway.

**Honest severity.** Mechanism certainty: 100% (live now). Impact: LOW-MEDIUM today (busy-adopt masks it; queue service is healthy with Restart=on-failure), but it is a single-point dependency the design doesn't acknowledge, and it's the reason R2's hold is so sticky.

---

## R4 — Brain supply: fail-closed everywhere, but no worker-level backoff; outage → attempt burn → R2

**Path.** worker → `workClaimedItem` spawns `scripts/loop-agent.mjs` (30-min timeout, `bin/steroids-worker.mjs:37,203-207`) → `LOOP_AGENT_BRAIN` = `scripts/brain.mjs` (drop-in `smoke.conf:6`) → `opencode run -m nvidia/stepfun-ai/step-5-preview` (`brain.mjs:34,49`) → provider `nvidia` → `baseURL http://127.0.0.1:4000/v1` (`~/.config/opencode/opencode.json:92-97`, verified in worker env) → `claude-nim-proxy.service` (Restart=always, 35/min pace, `NIM_MAX_WAIT=259200` = **72 h persistent wait**, `OC_CLI_FALLBACK=0`).

**What happens when the proxy/network is down (answer to Q6).**
- *Proxy fully down:* `opencode` fails fast (ECONNREFUSED-style text). `brain.mjs` RATE regex (`:42`) doesn't match → **no retry** (`:85` breaks on non-rate failure) → exit 1 → loop-agent exit 1 → `workClaimedItem` still rates + gates, score stays <100, item stays `active`, **next tick 15 s later burns another goalAttempt**. Fail-closed: yes (never a silent success). Attempt burn: ~40 in ≈10 min → R2 deadlock for the rest of the window.
- *Proxy up, upstream overloaded/quota:* proxy holds the HTTP request in its pace/429 wait loop (up to 72 h, `nim_proxy.py:37,43-79`); `opencode` hangs until `BRAIN_TIMEOUT_MS=200000` kills it (`brain.mjs:41`); RATE matches (429/quota/exceeded/overloaded) → 3 attempts with 1s/2s backoff (`:75-91`) — **but** loop-agent kills brain at 240 s (`loop-agent.mjs:59`), which is *less* than brain's own worst case (~603 s), so the retry design is mostly truncated to ~1 attempt. Burn: ~40 in ≈2.7 h → R2.
- *Quota-exhaustion replay risk:* structurally identical to muse-ember (the drop-in comment at `brain.conf:2-5` documents the 2026-12-15 QuotaExceeded incident). The difference is only the model. **Observed already:** 1,444 step-5-preview error lines in the proxy log; day4-2 took 14 attempts yesterday. There is **no worker-level circuit breaker**: nothing distinguishes "brain failed because the model is bad" from "brain failed because the infrastructure is down" — both increment `goalAttempts` at the 15 s tick rate.

**Already mitigated:** fail-closed contract (no stale success file — `brain.mjs:27,92`); rate-limit retries with backoff (`:86-90`); proxy `Restart=always,RestartSec=2` + daily logrotate timer; `OC_CLI_FALLBACK=0` keeps OC failures visible instead of hiding them in the NIM wait loop.

**Smallest fixes (describe only).**
1. Consecutive-failure backoff in the worker: track consecutive `brainExit!==0` results; after ~10 in a row, stretch `POLL_MS` (e.g., to 5 min, decaying on success) and/or skip the `goalAttempts` increment so an infra outage doesn't consume the per-goal budget. (Touch: `bin/steroids-worker.mjs:258-267`.)
2. Align timeouts so brain's retries can actually run: `loop-agent.mjs:59` timeout 240000 → ≥660000, or drop `BRAIN_TIMEOUT_MS` (`brain.mjs:41`) to ~70 s so 3 attempts + backoff fit inside 240 s.
3. R2's cap-release fix is the backstop that turns any supply outage from "day dead" into "item parked, queue drains".

**Honest severity.** MEDIUM-LOW likelihood of a multi-hour outage this week (proxy is Restart=always and local; upstream preview models are flaky — 1,444 errors observed). HIGH impact *via R2*; on its own it is only attempt-burn + idle-until-renewal.

---

## R5 — Reboot-window `worker.lock` PID-reuse race

**Mechanism.** After a hard reboot the lock file (`~/.local/state/steroids-247/worker.lock`) holds the pre-crash pid. `acquireLock()` treats it as live if `pidAlive(h.pid) && Date.now()-h.at <= 30min` (`bin/steroids-worker.mjs:83`). The lock's `at` is refreshed every tick while alive (`:90-95,310`), so post-crash it's ~boot-age old (<30 min at the ~70 s mark when systemd starts the worker). If the old pid was **reused by any live process** in that window → `live=true` → worker `process.exit(0)` (`:282-285`) → `Restart=on-failure` does **not** restart a clean exit → worker dead until manual start or next reboot.

**Why unlikely here.** Pre-reboot pids on this box are huge (journal shows `node[123832]`, `node[4100433]`); post-boot pids are tiny (this boot: proxy 897, queue 903, worker 904). Collision needs the machine to reboot within minutes of the worker starting. **Proven working today:** boot 00:04 SAST → worker acquired the lock 00:05:13Z and resumed (resumeCount=2, day4-7 → done). Queue-side lock is more robust (dead-pid OR 10 s mtime staleness, `bin/steroids-queue.mjs:82-102`).

**Smallest fix.** Stamp the lock with the boot id (`/proc/sys/kernel/random/boot_id`) and treat a mismatch as stale regardless of pid (`bin/steroids-worker.mjs:74-89`); or exit non-zero when the holder's `startedAt` predates system boot, so `Restart=on-failure` engages.

**Honest severity.** THEORETICAL-LOW likelihood, HIGH impact if hit (silent day-idle; only visible as one `console.error` line in the journal).

---

## R6 — Machine power/sleep (operational, not code)

Journal shows the machine was **off ~9.4 h yesterday** (last tick 2026-12-17T14:38:50+02:00, next entry = boot 2026-12-18T00:05:13+02:00). That gap also explains the 13:52Z→22:05Z feed stall (day4-7 wasn't fed 8.2 h past due — the machine was off, not the software). systemd user services cannot run while the machine is off/suspended. Over a week, any sleep/shutdown = idle. **Fix (outside the repo):** prevent suspend on AC (mask `sleep.target`/`suspend.target` or logind config) if this box is meant to be the 24 h runner. Honest severity: likely over a week; unavoidable from inside the harness.

---

## R7 — Disk/log growth (answer to Q5): nothing kills the box this week; one measurable drag

Measured now:
- **Ledger `~/.harness-completion.jsonl`: 6.85 MB / 32,203 lines, no rotation or truncation anywhere.** Composition: `suite-file` 24,076 (past eval campaigns), `auto-rate` 7,594, `laya-router` 258, `worker-heartbeat` 275. Worker-native growth is small (~275 heartbeats + a few hundred auto-rate rows over 2 days of intermittent work) — **except** in the R2 deadlock, where capped ticks append a heartbeat every 15 s (`bin/steroids-worker.mjs:257`) ≈ **+5,760 rows / +1.2 MB per day**. Cost: `readLedger` full-parses the file (`evals/harness-score.mjs:141-151`) — **measured 83 ms per call** — and it runs at least twice per 15 s tick (queue serve `bin/steroids-queue.mjs:265` + `activeState` `harness-score.mjs:215`), which matches the queue service's 37 s CPU / 56 min. A week of R2 deadlock ≈ +40K rows → ~2-3× parse cost. Tolerable, sloppy. *Fix:* size-based rotate, or keep heartbeats in a separate file the lease check tail-reads (it only needs the newest row per task).
- **opencode.db: 381 MB** (dir 480 MB), every `opencode run` appends session history, no pruning visible. ~+50 MB/day with an active brain → ~+350 MB/week. Disk has **439 GB free** — not a space risk; only a risk if opencode degrades with DB size (unverified). *Fix (optional):* periodic prune.
- **Journal: 93.5 MB total; `SystemMaxUse` unset** → systemd default (10% of fs, capped 4 GB) — worker adds ~1 MB/day of tick lines. **Not a week risk.**
- **Proxy log 5.0 MB, append-only — but `claude-nim-logrotate.timer` rotates daily (copytruncate). Mitigated.**
- **No OOM kills** in `journalctl -k` since Dec 10. RAM 30 GiB, 19 GiB available. Observation: worker cgroup **peaked 8.7 GB** in the last hour (queue service peaked 3.5 GB) — that's the spawned `opencode` child inside the service cgroup; survivable, but it's the biggest single memory consumer and worth watching if anything else grows.

---

## R8 — `WORKER_MAX_COST_USD=100` is dead code

`costUsd` is initialized (`bin/steroids-worker.mjs:119`) and checked (`:264`) but **never incremented** — no cost tracking exists anywhere in the worker. The configured cap cannot fire, so it cannot stop work; conversely, if the NIM path ever becomes metered, nothing bounds spend except `MAX_CALLS` (per-window, near-inert) and `MAX_GOAL_ATTEMPTS`. *Fix:* either accumulate cost per brain call or delete the env + check and document the caps honestly. Informational.

## R9 — Drop-in drift: `brain.conf` edited 00:32 SAST, after the 00:05 boot

`steroids-worker.service.d/brain.conf` mtime = Dec 18 00:32; the running worker (PID 904) loaded the **pre-edit** file at boot (systemd warned `brain.conf:5: Missing '=', ignoring line` at 00:05:13 — that refers to the old version; `systemd-analyze verify` on the current file is clean). Verified non-issue for now: `/proc/904/environ` contains `BRAIN_MODEL=nvidia/stepfun-ai/step-5-preview` and `FEEDER_INTERVAL_MS=5100000`, matching the current file. `systemctl --user status` flags "changed on disk — run daemon-reload". *Fix:* `daemon-reload` at a safe moment; after any future restart, re-verify `systemctl --user show steroids-worker -p Environment`. Hygiene only.

## R10 — `WORKER_MAX_CALLS=2000` (global/window)

Inert at realistic rates (~17 goals/day × ≤40 attempts is bounded far below 2,000 in normal operation; only pathological tick loops approach it). If it ever trips: `rec.capped="calls"` (`bin/steroids-worker.mjs:263`) — same hold-not-released shape as R2. Fix = same cap-release fix as R2. Theoretical.

---

## Verified-mitigated / theoretical (honest-severity list)

- **Heartbeat starvation during long brain calls (Q3):** `spawnSync` blocks the event loop, so the 10-min heartbeat interval cannot fire mid-work-step (`bin/steroids-worker.mjs:290-293` vs `:203-211`). Real gap = work-step duration; worst realistic step ≈ 6 min (loop-agent killed at 240 s + rate + 60 s gate) vs 30-min TTL (`:35-39`, `bin/steroids-queue.mjs:57`) → **safe margin; theoretical**. It becomes real only if `WORK_LOOP_TIMEOUT_MS` is raised or `run.mjs gate` hangs. Also: a fresh heartbeat is written at claim (`:257`), and a >30-min outage stalls → auto-repin ≤3 → re-claim; resume is serial (no double brain — one worker lock + spawnSync), and `goalAttempts` persists across the stall. **No double-work risk found.**
- **Reboot mid-claim resume (Q3/Q4):** proven live — `resumePending` + on-disk `currentTaskId` (`:286-289`), day4-7 finished after today's reboot. `worker.lock` takeover works (R5 is the narrow pid-collision caveat). `queue.lock` stale recovery (dead pid or 10 s mtime, `bin/steroids-queue.mjs:90-97`) survived the hard reboot cleanly.
- **Window renewal (Q2):** in-process renewal at deadline (`:299-308`) resets `goalAttempts/calls/costUsd/currentTaskId/lastFailures` (via `freshState()`, `:102-122`), keeps `resumeCount`, and prevents the old `Restart=on-failure`-plus-clean-exit death. It also **resets per-item attempt counters mid-item** — which is what makes R2's poison retry daily instead of once.
- **Queue-service-side `done` racing the worker:** benign today (R3's busy-adopt), but see R3.
- **`steroids.contract.json` in repo root** is a stale artifact of the Dec-16 smoke task; `pin()` never overwrites an existing contract (`bin/steroids-queue.mjs:211-214`), so pool items (workdir=REPO) are unaffected.
- **Stale comment debt:** worker header claims execution via `scripts/work-loop.mjs` (`:10-11`) and defines `WORK_LOOP` (`:27`), but the real path is `loop-agent.mjs` (`:203-207`); `work-loop.mjs` is unused by the worker. Cosmetic.

---

## Live-state snapshot + what happens next (timeline)

- **Now (23:10Z):** worker PID 904 active, holding stale `currentTaskId=queue-day4-7` (done 22:18:41Z), ticking `not-pending` every 15 s (R3, live). Queue service PID 903 healthy. Lock healthy. Deadline `2026-12-18T06:47:11Z`.
- **23:30:14Z:** day4-8 feed due → self-feed adds+approves → serve claims (≤15 s) → worker adopts via busy path (exact day4-7 pattern). System keeps working **through the queue service**, not its own claim logic.
- **2026-12-18T06:47:11Z:** window renewal (attempts/calls reset; `resumeCount` → 3).
- **~2026-12-19T02:25Z:** **pool exhaustion (R1)** → `selfFeed:{reason:"pool-exhausted"}` every tick; queue drains to empty; week is idle from here unless POOL is extended **and the worker restarted**.
- **Any time:** first goal needing >40 brain attempts (or a multi-hour proxy outage) → R2/R4 deadlock for the remainder of the window, repeating daily.

### Priority order for the owner (fixes described, none applied)
1. **R1:** extend `POOL` + restart worker before 2026-12-19 (certainty item; everything else is moot after exhaustion).
2. **R2:** release the hold on cap (`currentTaskId=null` at `bin/steroids-worker.mjs:259-264`) — converts every supply/poison failure from "day dead" to "item parked".
3. **R3:** one-line `not-pending`-clears-hold in `decide()` — removes the hidden dependency on the queue service.
4. **R4:** consecutive-failure backoff + timeout alignment (loop-agent 240 s vs brain ~603 s).
5. R5 boot-id lock stamp; R6 suspend prevention (operational); R7 ledger rotation; R8/R9 cleanup.
