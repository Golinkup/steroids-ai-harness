# BRAIN.md — Steroids worker brain supply audit (READ-ONLY, 2026-12-17 23:00Z → 2026-12-17 23:10Z)

Repo: `/home/twigrapper/Projects/steroids-ai-harness` (dirty WT, owner commits — untouched).
Method: code reading + read-only probes (GET :4000, journalctl, state/ledger/log files). No LLM calls, no restarts, no git writes.
Everything below marked **[proven]** is directly evidenced by code or observed data; **[inferred]** marks reasoning; **[untested]** marks what would need a live run (not performed).

---

## 0. Verdict up front

**Rate capacity: yes, trivially.** The workload (~1 brain call / 85 min, ≈0.012 calls/min) is ~3 orders of magnitude below every rate surface (NIM proxy paces at 35 RPM; MAX_CALLS=2000/24h-window).

**Reliability: no — and the current "successes" do not prove otherwise.** In the live 24h window (started 2026-12-17T06:47:11Z), **all 28 executed brain attempts failed closed (`brainExit:1`), zero succeeded** — yet all 7 fed day4 goals reached `done` score=100. The completions were produced by **checks that pass without any brain output** (target docs files already existed / appeared from outside the worker). The brain→loop-agent contract has **zero verified successes in-window**. See §6.

**When it can't sustain, nothing alarms and nothing skips:** a quota/brain-down condition burns `goalAttempts` exactly like a genuine task failure (`steroids-worker.mjs:258-267` — increment happens *before* the brain runs and `brainExit` is recorded but never used for accounting). At 40 attempts the item is "capped" but the worker **keeps holding it and heartbeating its lease**, which prevents the queue's stall→auto-repin path from ever firing; the only escape is the silent 24h window renewal. The old "no auto-repin for heartbeat-keeping active items" gap is **NOT closed** in `bin/steroids-worker.mjs` (§4).

**Two structural landmines specific to this task mix:**
1. `brain.mjs:42` RATE regex scans the model's own successful output for `429|quota|exceeded|capacity|overloaded` — goals whose *required content* contains those words (day4-7's checks literally `grep -qi 429`) **fail by construction even with a perfect model reply** (§2.4).
2. The goal pool (27 goals, mostly "create docs/X.md" for files the director session already wrote) is self-fulfilling: the pipeline "passes" regardless of brain function (§6.3). A week of *real* 85-min tasks needs ~118 goals; the pool supplies ~20 more ≈ 1.2 days (§5).

---

## 1. The brain chain, as wired **[proven]**

```
steroids-worker.service (systemd, active, MainPID 904, NRestarts 0, started 2026-12-17T22:05:13Z)
  └─ bin/steroids-worker.mjs            tick 15s; WORKER_BUDGET_MS=86400000 (24h)
       └─ scripts/loop-agent.mjs        spawnSync timeout 240_000ms (loop-agent.mjs:59-60)
            └─ scripts/brain.mjs        LOOP_AGENT_BRAIN; spawnSync(opencode) timeout 200_000ms (brain.mjs:41,49)
                 └─ opencode run --archived --format json -m nvidia/stepfun-ai/step-5-preview <prompt>
                      └─ ~/.config/opencode/opencode.json providers.nvidia.settings.baseURL = http://127.0.0.1:4000/v1 (apiKey sk-nim-local)
                           └─ claude-nim-proxy.service (active) ~/.config/claude-nim/nim_proxy.py
                                └─ upstream https://integrate.api.nvidia.com/v1 (nim_proxy.py:26), model passthrough (map_model :185-193)
```

- Drop-ins verified live via `systemctl show` Environment: `BRAIN_MODEL=nvidia/stepfun-ai/step-5-preview`, `FEEDER_INTERVAL_MS=5100000` (brain.conf) + `WORKER_BUDGET_MS=86400000`, `WORKER_MAX_GOAL_ATTEMPTS=40`, `WORKER_MAX_CALLS=2000`, `WORKER_MAX_COST_USD=100`, `LOOP_AGENT_BRAIN=.../brain.mjs` (smoke.conf).
- Note: the brain is **still the OpenCode CLI** — only the model/provider changed. The OpenCode *free-tier* (Zen `opencode/*` models) is bypassed for `nvidia/*`, but OpenCode itself is still a dependency (binary, config, plugins, MCP servers).
- Cosmetic: journal logs `brain.conf:5: Missing '=', ignoring line` at every start; line 5 is a comment and `systemctl show` confirms all env vars are applied — harmless, but the drop-in deserves a cleanup pass by the owner.

## 2. `scripts/brain.mjs` semantics (read in full)

### 2.1 BRAIN_MODEL use **[proven]**
`brain.mjs:34` — `MODEL = process.env.BRAIN_MODEL || "nvidia/stepfun-ai/step-5-preview"`. Used only in the opencode invocation `["run","--archived","--format","json","-m",MODEL,prompt]` (`:49`). `BRAIN_PROVIDER` defaults to `opencode`; the `claude` branch (`:45-47`) is dead code on this machine (claude binary removed 2026-12-17, per comment `:36-37`). Model string travels to the proxy after OpenCode strips the `nvidia/` provider prefix; the proxy passes any `/`-containing id through to NVIDIA upstream (`nim_proxy.py:185-193`), so `stepfun-ai/step-5-preview` is not in the proxy's MODELS alias table (only alias `nim` maps to it) — passthrough is what makes it work.

### 2.2 429/backoff/timeout/fail-closed **[proven]**
- Retry loop: 3 attempts (`:75`), exponential backoff 1s/2s via `Atomics.wait` (`:86-90`).
- Success requires **all**: exit 0/null, extracted non-empty text, AND `!RATE.test(combined)` (`:79`). On success writes the chat envelope and exit 0 (`:80-82`).
- `RATE = /429|rate.?limit|quota|too many requests|exceeded|capacity|overloaded/i` (`:42`) — matched against **stdout+stderr combined**, i.e. including the model's own text (§2.4).
- Non-rate hard failure: `break` after first attempt, no retry (`:85` — condition requires `r.status !== null`; a **timeout has status null and IS retried**).
- Timeout: `BRAIN_TIMEOUT_MS || 200000` (200s) per opencode spawn (`:41`). Worst case brain.mjs itself runs ~3×200s+3s ≈ 603s, but **loop-agent kills it at 240s** (`loop-agent.mjs:59`), so the effective per-attempt brain budget is 240s. The proxy's own wait budget (`NIM_MAX_WAIT=259200` = 72h) is unreachable — every layer above times out far earlier.
- Fail-closed: on any failure, output file is unlinked (`:27` stale-removal, `:92` final) and exit 1 (`:94`). loop-agent then exits 1 (`loop-agent.mjs:61`) and the worker records `brainExit:1`.

### 2.3 Exit-code meanings / brainExit **[proven]**
| Code | Source | Meaning |
|---|---|---|
| brain.mjs 0 | `:82` | opencode exited 0, text extracted, no RATE match → envelope written |
| brain.mjs 1 | `:94` | failed after retries — **quota, rate, timeout, auth, anything** (one code for all) |
| brain.mjs 2 | `:19` | usage error (missing -p/-o) |
| loop-agent 1 | `:61,64,68,71,80,85` | brain failure **or** unreadable response **or** unparseable JSON **or** no `{files:…}` map **or** refused writes (task-input/unsafe path) |
| loop-agent 2 | `:21` | STEROIDS_PROMPT_FILE missing |
| worker `brainExit:null` | `steroids-worker.mjs:212` + spawnSync semantics | loop-agent hit the 30-min `WORK_LOOP_TIMEOUT_MS` |

`brainExit` in the worker journal (`steroids-worker.mjs:212,314`) is **loop-agent's** exit status, not brain.mjs's. `brainExit:1` is a single bucket covering brain-infra failure, model-quality failure (non-JSON reply), and policy refusal.

### 2.4 Is QuotaExceeded distinguishable? **[proven]**
- **In brain.mjs:** yes, sort of — `quota|exceeded` matches RATE, so a quota error is *classified* as rate-like and gets 3 retries with 1s/2s backoff, then exit 1 — **identical exit code and identical worker-visible signal** as any other failure. No distinct code.
- **In the worker journal:** **no.** `workClaimedItem` (`steroids-worker.mjs:203-215`) captures loop-agent's stdout/stderr via spawnSync pipe and keeps only `.status`. loop-agent's error line (which *does* embed brain.mjs's stderr excerpt incl. "QuotaExceeded", `loop-agent.mjs:61`) is **captured and discarded**. The journal shows only `{"brainExit":1,"score":0,...}` — exactly the shape observed during the old quota outage. Diagnosis requires digging into `~/.local/share/opencode/log/opencode.log`.
- **In opencode.log:** yes — `AI.Error: Free usage limit reached...` text (450 current matches, Dec 15→Dec 17; PLAN's "1164" was an earlier count over a larger window). Note this file also shows **the free-tier wall still firing today**: errors at 22:58:38Z and 23:03:39Z on 2026-12-17 from `agents.compaction.model=opencode/muse-ember-1.1-free` (`~/.config/opencode/opencode.json` — OpenCode auto-compaction is still pinned to the exhausted free model; it doesn't touch the worker's nvidia path, but any session that compaction-fails logs this).
- **False-positive hazard [proven, high relevance]:** RATE is tested against the model's *successful* output too. A correct reply to a task about rate limits/quota/429s **contains those words and is discarded as a rate failure** → 3 retries → exit 1. day4-7's goal *requires* the reply/file content to contain "429" (`grep -qi 429` check). Tasks in this repo's mix (queue, rate-limiting, cost-budget, "document the 429 backoff") are structurally guaranteed to fail brain.mjs regardless of model quality. This is a plausible contributing cause of the uniform `brainExit:1` pattern (§6) — though §6.4 shows the observed runs also died silently, so both failure modes are present.

## 3. NIM proxy (:4000)

### 3.1 Unit/config **[proven]**
- `claude-nim-proxy.service` — **enabled + active**, `ExecStart=/usr/bin/python3 ~/.config/claude-nim/nim_proxy.py`, `Restart=always`, logs append to `~/.config/claude-nim/litellm.log`.
- Governor env (pinned in unit): `NIM_PROXY_RPM=35` (paced slot ~1.71s gap), `NIM_MAX_WAIT=259200` (72h total wait budget per request, pace waits + 429 waits), `OC_CLI_FALLBACK=0` (OpenCode-model requests never silently fall back to paced NIM).
- `laya-serve.service` also enabled+active (Vega System-1 router, :8766) — separate from the brain path. Standalone `steroids-feeder.service` is disabled by design (worker-native feed is the single authority); `steroids-queue.service` and `steroids-worker.service` enabled+active.
- `claude-nim-logrotate.timer` active, but its last run (2026-12-17T22:36Z) **errored** (`[: /usr/bin/bash: integer expected`) before completing a clean rotation — the current log file's age window is therefore undetermined.

### 3.2 Model selection & quota surface **[proven]**
- `MODELS` alias table (`nim_proxy.py:96-105`): `nim` → `stepfun-ai/step-5-preview` (the brain's model), plus `nim-fast` (GLM-5.3 Flash), `nim-kimi`, `nim-mistral`, `nim-mini`, and `nv-*`/`oc-*` passthrough families. Unknown `/`-containing ids pass through unchanged (`:185-193`) — that is how `nvidia/stepfun-ai/step-5-preview` reaches `integrate.api.nvidia.com/v1` with the proxy's key (`read_key()`, `:145`).
- **The proxy has no per-model quota tracking and no documented quota for step-5-preview.** Its only rate surfaces are the local 35/min pace and 429-retry-with-backoff toward upstream. The real quota surface is the **NVIDIA API key's upstream limits, which are external and invisible to this config**.
- Upstream 429s are real and frequent: current `litellm.log` contains 40,401 lines matching `429` (19,529 of them `pace: 429 window wait` lines), by model: **inkling-2-mini 17,286 · step-5-preview 1,435 · minimax-m3.1-flash 1,268 · muse-ember 187 · kimi-k3.1-pro 19**. These lines carry no timestamps and the rotation is broken, so they cannot be dated precisely; the most recent upstream-429 lines are kimi. **[proven]** step-5-preview has accumulated ≥1,435 upstream 429s in the current log file; **[inferred]** the brain model is subject to real upstream throttling, and the proxy's 60s+ wait-and-retry behavior manifests to the brain as a *hang* (see §6.4), not an error.

### 3.3 Live GET probes (cheap, read-only) **[proven]**
- `GET /health/readiness` → `{"status":"ok","proxy":"claude-nim","nim_rpm":35.0,"nim_max_wait_s":259200.0,"next_slot_in_s":0.0,"queued":0,...}` — proxy healthy, no queue backlog at probe time.
- `GET /v1/models` → 200, 29 ids (5 `nim*` aliases + `nv-*` + `oc-*`).
- `GET /health` → 200.
- No chat/completions probe was made (would be an LLM call — out of scope).

## 4. Attempt-burn protection — mechanism, detectability, repin gap

### 4.1 Exact increment site **[proven]** — `bin/steroids-worker.mjs`
```
258  const attempts = state.goalAttempts?.[d.run] || 0;
259  if (attempts >= MAX_GOAL_ATTEMPTS) {
260    rec.capped = "goal-attempts"; return rec;
261  }
262  state.goalAttempts = { ...(state.goalAttempts || {}), [d.run]: attempts + 1 };   ← INCREMENT
263  if (MAX_CALLS && state.calls >= MAX_CALLS) { rec.capped = "calls"; return rec; }
264  if (MAX_COST_USD && state.costUsd >= MAX_COST_USD) { rec.capped = "cost"; return rec; }
265  state.calls = (state.calls || 0) + 1;
...
267  const result = await workClaimedItem(d.run, d.sessionID, d.fingerprint);        ← BRAIN RUNS HERE
```
The attempt is committed at **:262, before the brain is spawned at :267**, unconditionally per adopting/resuming tick. **A quota wall, a dead proxy, a timeout, or a model that replies with prose burns an attempt exactly like a genuine task failure.** `workClaimedItem` returns `brainExit` (`:212`) and the tick event logs it (`:314`), but **no code path anywhere reads `brainExit` for accounting, skip, or alarm**. In-window observed: 28/28 attempts `brainExit:1`, all counted, none distinguished. Max single-goal burn this window: 14 (day4-2); the 40 cap has never been hit post-fix (0 `capped` events in the journal) — the old 40-burns happened pre-fix.

### 4.2 Could a brain-infra failure be detected instead of counted? **[proven — signal exists, unused]**
The data is present at the decision point: `result.brainExit` (`:212`, available at `:267-269` where the worker already branches on `failures`), and loop-agent's stderr (which carries brain.mjs's `brain: failed after retries (opencode): <excerpt>` incl. QuotaExceeded text) is *captured* by the same spawnSync but dropped. Nothing branches on either. (Per instructions: mechanism reported, no fix designed.)

### 4.3 What happens at the cap — the repin gap is **NOT closed** **[proven]**
On `capped="goal-attempts"` (`:259-261`) the worker returns **without clearing `state.currentTaskId`** (set at `:253`) and **without failing/re-queuing the item**. Consequences, all code-verified:
- The 10-min heartbeat loop (`:290-292`, `HEARTBEAT_MS = LEASE_TTL_MS/3` = 10min, `:39`) keeps appending `worker-heartbeat` ledger rows for the capped item forever.
- The queue's stall detector (`steroids-queue.mjs:270-287`) marks an item `stalled` only when **no ledger row within `CLAIM_TTL_MS` (30min, `:57`)**; fresh heartbeats prevent that. Auto-repin (`:299-303`, `MAX_AUTO_REPINS=3` `:62`) fires **only on stalled**. So a capped-but-heartbeating item **never stalls, never repins, and holds the single active FIFO slot** (`:307-314`) — new items can't be claimed, and `maybeSelfFeed` is blocked both by the held `d.run` and by its own `day4Inflight` check (`steroids-feeder.mjs:222-223`).
- The only escape is the **24h window renewal** (`steroids-worker.mjs:298-308`): `Object.assign(state, freshState(), {resumeCount})` silently drops `currentTaskId`; heartbeats stop; within 30min the queue stalls→auto-repins the item; the fresh window gives it 40 new attempts — which burn again if the brain is still down.
- Same shape, milder, is happening **right now**: the worker holds `queue-day4-7` — `done` in the queue since 22:18:41Z — because `decide()` (`:163-186`) has no terminal branch for `tick.status==="not-pending"` (queue returns `not-pending` for a wantId that is neither pending nor active, `steroids-queue.mjs:315-320,334`). Observed: **9 `worker-heartbeat` rows for the completed day4-7, last at 22:58:27Z — 40 minutes after completion** (every 10min while held). Harmless to feeding (self-feed still runs on idle ticks) but it pollutes the ledger, bumps `resumeCount` on every restart, and is the same "held id never cleared" code shape as the capped deadlock.
- PLAN.md's claim (line 4) that the fanout agent "diagnosed with file:line" the no-auto-repin gap is accurate; **the 2026-12-17 fix addressed the burn *cause* (brain model), not the burn *mechanism* or the deadlock.** The gap is structurally still open.

## 5. Week-long load estimate

### 5.1 What `calls` / `costUsd` measure **[proven]**
- `calls` (`:265`): incremented **once per executed work step** — i.e., per loop-agent/brain spawn that passes the caps. Not per tick (idle ticks don't count), not per brain.mjs internal retry (3 per call), not per opencode API call. In-window: `calls=28` = 28 work ticks = the 28 `brainExit:1` lines. ✔ consistent.
- `costUsd`: **never incremented anywhere in the codebase** — grep finds only the init (`:119`) and the cap check (`:264`). It is dead state; `costUsd=0` in worker-state.json is **not** evidence of free brains, it's a measurement gap. **`MAX_COST_USD=100` is an inert cap — no cost brake exists.** Real spend sits on the NVIDIA key account, invisible to the worker.

### 5.2 Cap resets **[proven]** — `steroids-worker.mjs:298-308` + `freshState():102-122`
At the deadline the worker renews **in-process**: `Object.assign(state, freshState(), {resumeCount})` resets `calls=0`, `costUsd=0`, `goalAttempts={}`, `lastFailures={}`, new 24h `deadlineAt`. So MAX_CALLS/MAX_GOAL_ATTEMPTS are **per-24h-window** budgets. (Renewal also silently drops any held item and the `goal` — §4.3.) `loadState()`'s expired-deadline fresh-window path (`:138-141`) is the restart-time equivalent.

### 5.3 The math for ~7 days of ~85-min tasks **[proven numbers, inferred projections]**
- Pacing: `FEEDER_INTERVAL_MS=5100000` = 85min/feed, only when no day4 item in flight (`steroids-feeder.mjs:214-235`). Observed feed stamps: 06:47→08:12→09:37→11:02→12:27 (≈85min apart) ✔, then a **~9.6h gap** (worker down 13:06→22:05Z, see §6.5), then 22:05.
- Demand: 7d × 24h × 60 ÷ 85min ≈ **118.6 goals/week**. Supply: `poolSize=27`, `nextIndex=7` → **20 goals left ≈ 28.3h ≈ 1.2 days**, then `pool-exhausted` → idle worker (self-feed returns `{fed:false,reason:"pool-exhausted"}`, logged as `selfFeed` on tick). **The pool, not the brain, is the binding constraint on a week of 85-min tasks.** (Brief said "~27 left"; actual is 27 total / 20 remaining.)
- Calls: observed post-fix burn ≈ 4.0 attempts/goal mean (28/7), max 14. Even at the pathological 40/goal: ~17 feeds/day × 40 = **680 calls/day < 2000 cap**. The calls cap is unreachable under correct pacing — it only binds in a tick-storm (e.g., pacing broken: 15s ticks → 2000 calls in ~8.3h). It is a backstop, not a workload limiter.
- Cost: unmeasurable from the worker (§5.1). **[untested]** actual token spend of step-5-preview on ~600 calls/week — needs the NVIDIA account dashboard.
- Rate surfaces: 35 RPM proxy pace vs ~0.012 calls/min observed — headroom ~3000×. Even a retry storm (40 attempts × 3 brain retries × fast-fail) peaks ~2/min. **NIM pacing is not a constraint at this workload.**

## 6. What the live window actually shows (the uncomfortable part)

### 6.1 Zero in-loop brain successes **[proven]**
Journal 2026-12-17T06:47Z→23:05Z (1,558 lines): 28 work ticks, **28/28 `brainExit:1`** (day4-2×14, day4-3×5, day4-4×1, day4-5×1, day4-6×3, day4-7×4 = exactly `calls=28`). No `brainExit:0`, no `null`, no `capped`, no `window-renewed` yet (deadline 2026-12-18T06:47:11Z).

### 6.2 …yet 7/7 goals "done" **[proven]**
Queue: all `queue-day4-1..7` = done. Ledger (e.g. day4-6): brain-failed ticks at 12:27/12:31 scored 0, then the 12:35 tick shows **`brainExit:1` + `score:100` + `gate:true`** → auto-rate row 12:38:50Z score=100 complete=true → queue marked done 12:39:00Z. day4-7 identical: `brainExit:1` ×3 score 0, then `brainExit:1` + `score:100` + `gate:true`, done 22:18:41Z. **The gate passes on the checks' state of the disk, not on brain output.** `workClaimedItem` rates and gates *after* the brain step regardless of `brainExit` (`steroids-worker.mjs:208-214`), so a failed brain + pre-satisfied files = "done".

### 6.3 Why the checks were pre-satisfied **[proven + inferred]**
The pool goals are "Create docs/X.md … include brain/envelope/429/fail-closed" style, and those exact files already existed as untracked docs written by the director/owner session the same day (`docs/feeder.md`, `docs/brain-adapter.md`, `docs/cost-budget.md`, `docs/worker-triage.md` — all `??` untracked; PLAN.md line 4 lists them as owner-session artifacts). day4-7's target `docs/brain-adapter.md` has mtime 22:14Z — *during* its attempt window, but the brain runs in that window logged 1-2 lines each with no tool activity (below), and the parent session was active; attribution of that write is **[inferred: director session, not the brain]**. Consequence: **the current pool cannot distinguish a working brain from a dead one.** The 2026-12-17 "Live brain exit0 + file write verified" was a standalone brain.mjs probe (envelope write), not a loop-agent contract completion; no such completion has been observed since.

### 6.4 How the brain is failing right now **[proven]**
The five step-5 opencode runs in day4-7's window (22:05:30–22:15:05Z, `run=89292b0a/ad64698c/2eb251b0/50bdcc85/5265fc41`) each logged **1-2 lines total** ("cli starting", one `EPIPE: broken pipe` on 50bdcc85 at 22:14:48Z = killed by a parent timeout) and **zero ERROR lines**. Attempt 1 consumed ~170s then exited non-zero silently. Combined with §3.2 (1,435 step-5 429s, proxy wait-and-retry), the observed failure mode is **silent hang → timeout kill → exit 1**, not a clean quota error. Two candidate causes, both consistent, neither provable from artifacts: (a) upstream 429 pacing waits eating the 200s/240s budgets (§2.2, §3.2); (b) the RATE false-positive on required content (§2.4) — day4-7's reply *must* contain "429". **[untested]** which dominates requires a live instrumented run (out of scope).

### 6.5 Operational observations (non-brain, week-relevant) **[proven]**
- Worker was **down 13:06:27Z→22:05:13Z (~9h)**: pid 123832's last tick 13:06:27Z; next activation 22:05:13Z with `NRestarts=0` → clean/manual stop, not a crash (Restart=on-failure wouldn't reset the counter that way; cause unknown from artifacts). A week-long run needs an answer to "who keeps it alive through clean stops".
- Zombie-heartbeat-while-held (§4.3) is live: 9 heartbeats for completed day4-7, last 22:58:27Z.
- `brain.conf:5` systemd parse warning at every start (§1) — cosmetic, env verified applied.
- OpenCode compaction agent still pinned to the exhausted `opencode/muse-ember-1.1-free` (`opencode.json` agents.compaction) — live "Free usage limit reached" errors at 22:58/23:03Z today. Doesn't touch the worker brain path, but the free-tier wall is still active inside the toolchain.

## 7. What happens when the brain can't sustain — failure chain (code-verified)

1. **Quota/rate-style failure** (any `RATE` match): brain.mjs retries 3× (1s, 2s), exit 1 → loop-agent exit 1 → worker logs `brainExit:1 score:0 gate:false`, attempt already burned (`:262`), item stays active, next tick +15s retries. Fast-fail: ~10-30s/attempt → **40 attempts in ~7-20min**.
2. **Hang-style failure** (proxy down/slow, upstream 429 waits — the *currently observed* mode): 200s opencode timeout ×3 internal, but loop-agent's 240s wall caps it → ~4min/attempt → **40 attempts in ~2.7h**.
3. **At the cap**: `capped="goal-attempts"` logged every 15s tick; worker holds the item, heartbeats every 10min; queue cannot stall/repin it; FIFO single slot held; self-feed blocked (inflight). **The entire pipeline freezes on one dead goal.**
4. **At the 24h deadline**: silent in-process window renewal; held item dropped; within 30min the queue stalls→auto-repins it (≤3); fresh 40 attempts; if the brain is still down, the cycle repeats — **~1 goal cycle per 24h window, all failing, no alarm, no escalation, no skip-ahead**. The `calls`/`cost` caps never engage (cost is dead; calls stay far below 2000).
5. **Only external intervention unsticks it**: worker death (heartbeats stop → stall → repin), a human repin (`steroids-queue.mjs repin`, TTY-guarded), or the brain being fixed. There is no in-band "brain is down" detector anywhere in the chain.

## 8. Proven vs needs-live-test

**Proven by code/observation here:** the full chain wiring and env; brain.mjs retry/timeout/exit-code semantics; the `:262` increment-before-brain ordering; `brainExit` recorded-but-unused; the capped→heartbeat→no-repin deadlock path; `costUsd` dead; cap reset at window renewal; 28/28 in-window brain failures with 7/7 check-satisfied completions; pool 20-left vs ~118/week demand; proxy health/aliases/35RPM; step-5's 1,435 cumulative upstream 429s; the RATE false-positive hazard for 429/quota-themed goals; the 9h worker-down gap; zombie heartbeats.

**Needs a live test (NOT run, per scope):** whether step-5-preview actually completes a loop-agent contract end-to-end (the single most important unknown — last in-window observation is 0/28); whether current failures are 429-wait hangs vs RATE false-positives (needs an instrumented run or a proxy-side timestamped 429 log); real token cost of ~600 calls/week on the NVIDIA key; behavior under a genuine sustained quota wall (the deadlock path is code-proven but was never exercised post-fix — 0 `capped` events this window); whether the ~9h stop recurs.

**Suggested next probes for the owner (not implemented here):** one manual `brain.mjs chat` round-trip with a *neutral* prompt (no 429/quota words) to separate cause (a) from (b); timestamped 429 logging in `nim_proxy.py`; a `grep -c '"brainExit":0'` journal check after any future feed of a goal whose target file provably does not exist yet.
