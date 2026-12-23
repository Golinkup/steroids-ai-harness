# POOL-INTEGRITY — bin/steroids-feeder.mjs post-restructure validation

**Date:** 2026-12-18 ~01:55 UTC · **Mode:** strictly read-only (repo, services, live state). No edits, no commits, no restarts, no LLM calls. All scratch under `/tmp/opencode/week24/`.
**Raw output:** `/tmp/opencode/week24/validate-out.json` (validator: `/tmp/opencode/week24/validate-pool.mjs`)

## TL;DR

**Pool structure, ids, resume alignment, drop mapping, target uniqueness, and the day4Inflight guard all pass.** One real defect class found: **2 of 116 goals (`day5-10`, `day9-8`) can never pass** — every one of their checks is refused as "circular" by `harness/denylist.mjs`'s `CIRCULAR_CHECK` regex, which false-positives on the *filename tokens* `laya-rate.md` / `laya-rate.test.mjs` (not on executing laya-rate). 6 violation rows, single root cause. Plus 63 advisory threshold mismatches and 16 keyword/goal gaps. Pacing: 108 unsupplied goals span **~6.32 days** at the 85-min interval — no goal is starved by the 24h window renewal (renewal never touches feeder state), but the feeder header comment ("18 goals span ~24h, inside the 24h worker window") is now stale by design.

---

## Method (task step 1 — import safety)

- `STATE_DIR` is derived from `process.env.HOME` **at import time** (feeder line 30–34), but the import has **no side effects**: `mainFeeder()` is gated by `isMain` (line 1151–1157), and no lock acquisition, state read, or feed happens at top level. `node-bin.mjs` only spawns `node --version` when `process.execPath` is not node — under plain `node` it doesn't.
- Therefore: imported `bin/steroids-feeder.mjs` via dynamic `import()` from a validator running with `HOME=/tmp/opencode/week24/fakehome` set **before** the import. Nothing live was touched; live `feeder-state.json` / `queue.json` / `worker-state.json` were read separately, read-only.
- Cross-checked with the real `harness/denylist.mjs` (`blockedCommandReason`, `CIRCULAR_CHECK` — module documented "No I/O, no ctx: safe to load").

## Live context observed (read-only)

- `feeder-state.json`: `version:1`, `nextIndex:8`, fed `queue-day4-1..8` (2026-12-17 06:38→23:30 UTC), `lastFedAt 2026-12-17T23:30:25Z`.
- `queue.json`: 158 items; `queue-day4-1..8` all `done`; overall `done=155 waiting=2 stalled=1`; **zero items in any INFLIGHT status right now** → guard clear, `queue-day4-9` is due (lastFedAt + 85 min elapsed) and will be fed on the worker's next idle tick.
- `steroids-worker.service` running (PID 67434, started 01:45 UTC today; state loaded from disk, `resumeCount:3`, deadline `2026-12-18T06:47:11Z`). **No standalone feeder process/service** — the worker's `maybeSelfFeed()` is the single feed authority, as designed.
- Live env of the worker process: `FEEDER_INTERVAL_MS=5100000`, `WORKER_BUDGET_MS=86400000`, `WORKER_MAX_GOAL_ATTEMPTS=40`, `WORKER_MAX_CALLS=2000`, `WORKER_MAX_COST_USD=100`.
- `worker-state.json` shows `queue-day4-2` took **14 brain attempts** to finish (cap is 40) — the attempt machinery works but some goals are genuinely hard.

---

## Violations (table — NOT empty; 6 rows, 1 root cause, 2 entries)

| # | Entry | pool idx | Check (truncated) | Refusal |
|---|-------|----------|-------------------|---------|
| 1 | `day5-10` | 30 | `test $(wc -l < …/docs/laya-rate.md) -ge 40` | `circular check — gate/laya-rate resolve the task being rated` |
| 2 | `day5-10` | 30 | `grep -qi laya …/docs/laya-rate.md && …` | same |
| 3 | `day5-10` | 30 | `! grep -q /home/ …/docs/laya-rate.md` | same |
| 4 | `day9-8`  | 84 | `node --test …/evals/laya-rate.test.mjs` | same |
| 5 | `day9-8`  | 84 | `grep -qi laya …/evals/laya-rate.test.mjs` | same |
| 6 | `day9-8`  | 84 | `test $(grep -c '^test(' …/evals/laya-rate.test.mjs) -ge 3` | same |

### Root cause (confirmed by execution against the real denylist)

`harness/denylist.mjs:51`:

```js
export const CIRCULAR_CHECK = /\brun\.mjs\s+gate\b|\blaya-rate(?:\.mjs)?\b/;
```

The `\blaya-rate(?:\.mjs)?\b` alternative matches the token `laya-rate` **embedded in a filename**, because `\b` holds between `e` and `.`. Demonstrated against the real regex:

| probe | matches? |
|---|---|
| `node --test …/evals/laya-rate.test.mjs` | **true** (false positive) |
| `grep -qi laya …/docs/laya-rate.md` | **true** (false positive) |
| `grep -qi laya …/docs/laya-gateway.md` (control) | false |
| `node laya-rate.mjs --task x` (true circular) | true |
| `node run.mjs gate --session x` (true circular) | true |

### Consequence (why these can never pass even with a perfect brain-written file)

`auto-rate.mjs rateTask()` runs `refuseReason()` (= `blockedCommandReason`) on every runnable check; a refused check **counts as a failed check** (line 278–280), and when *all* checks are refused it returns `rated:false` + `waitingOnHuman` (line 282–298). For `day5-10` and `day9-8` **every check is refused**, so:

- the task is never rated → score never reaches the threshold → `run.mjs gate` stays closed → queue `tick` never marks it `done`;
- the worker burns brain attempts on an unwinnable goal (up to `WORKER_MAX_GOAL_ATTEMPTS=40` **per 24h window** — `freshState()` resets `goalAttempts` on renewal), then releases; the queue's stalled→auto-repin path cycles it (the "muse-ember 40-burn/day loop" the worker comment references);
- file content is irrelevant — the checks are refused *before execution*.

Note the irony: `day5-10`'s own goal text says *"the checks for this goal must not execute laya-rate"* — the goal author respected circularity; the regex just can't tell executing laya-rate from naming a file after it.

**Fix options (NOT applied — read-only mandate):**
1. *denylist side (preferred):* anchor the match to invocation, e.g. `/\blaya-rate(?:\.mjs)?(\s|$)/` (or require a following flag/space) so `laya-rate.md`/`laya-rate.test.mjs` stop matching while real invocations still do. `run.mjs\s+gate` alternative is already invocation-anchored.
2. *pool side:* drop both goals (extend `DROP`) or rename targets until the regex is fixed.
3. Either way, these two goals should not be fed until fixed — each wastes up to 40 LLM calls/window once reached (`day5-10` is pool[30], i.e. ~22 feeds / ~31h after `day4-9`; `day9-8` much later).

Everything else: **zero violations.** All 327 checks (21×2 POOL_RAW + 95×3 WEEK) start with `"cmd: "`; all check arrays non-empty; no check references `run.mjs`/`brain.mjs`/`loop-agent.mjs`/worker/queue; no `rm|mv|cp|ln|curl|wget|systemctl|dd|tee|chmod|chown|mkdir|touch|truncate|sed|git|kill` in any check; no LLM/agent CLI invocation in any check (the single "opencode" hit is `day6-5`'s read-only `grep -qi opencode` keyword — benign).

---

## Task-by-task verification results

### 2. Per-entry check hygiene — PASS (except the 2 circular entries above)

- **checks non-empty, all `cmd: ` prefixed:** 116/116 entries, 327/327 checks. ✓
- **No circular/LLM refs:** zero hits for `run.mjs gate`, `brain.mjs`, `loop-agent.mjs`; the only `laya-rate` hits are the false positives above. ✓
- **No writes outside the single target file:** no write/exec verbs in any check string. Doc checks are `wc`/`grep`/`test` (read-only); test checks are `node --test <file>` + greps. **Inherent caveat (not a violation):** `node --test` executes the brain-written test file, which can write anywhere — goal texts mitigate (temp-HOME instructions in `day8-4`/`day8-12`; no-network/no-server/no-port bans in `day8-7`, `day9-7/8/9/12/14`), but the guarantee is goal-discipline, not check-enforced. Same property the 8 supplied goals already have.
- **Target uniqueness:** exactly **1 target file per entry**, **116 unique targets across 116 entries**, all inside the repo. ✓
- **Targets vs disk:** all 8 supplied (`queue-day4-1..8`) targets **exist** (expected — brain wrote them); all **108 unsupplied targets are absent** (no missed drops). ✓

### 3. Id integrity — PASS

- **WEEK ids:** all 95 present and unique (`day5-1..14`, `day6-1..14`, `day7-1..14`, `day8-1..14`, `day9-1..14`, `day10-1..14`, `day11-1..11`), none extra, none colliding with `queue-day4-*`. ✓
- **POOL composition:** 116 = 21 kept POOL_RAW (27 − 6 drops) + 95 WEEK. Kept `queue-day4-1..21` contiguous; no stale `queue-day4-22..27`. ✓
- **Renumber vs fed ids:** drops are raw positions {18,21,22,23,24,25} — all ≥ 18 — so kept positions 1..17 map to `queue-day4-1..17` **unchanged**. Fed ids in live `feeder-state.json` are exactly `queue-day4-1..8` = `POOL[0..7]`, and the goal text pinned in `queue.json` for each of the 8 matches `POOL[i].goal` byte-for-byte → **no fed goal shifted**. Renumbering only moved raw positions 19,20,26,27 → `queue-day4-18..21`, which were never fed and have no queue items. ✓
- **`nextIndex=8`:** points at `POOL[8]` = **`queue-day4-9` = "Create docs/denylist.md …"** (raw position 9). Not in the DROP set {18,21,22,23,24,25} ✓; `docs/denylist.md` does **not** exist on disk ✓ → it is genuinely the first unsupplied goal. ✓
- **Drop justification:** all 6 dropped targets (`docs/feeder.md`, `evals/loop-reply.test.mjs`, `evals/brain-adapter.test.mjs`, `docs/queue-law.md`, `docs/loop-runbook.md`, `docs/learn.md`) **exist on disk** and none remains in POOL. ✓
- **No stale queue items** for any unsupplied pool id (a pre-existing item would make `feedOne` no-op and silently skip the goal). ✓

### 4. day4Inflight guard — PASS

- `INFLIGHT = {"proposed", "pending", "active"}` (feeder line 1041). The widened filter blocks on **any** item with those statuses regardless of id prefix — correct for week-24 goals (a day5+ item in flight must also block the next feed).
- Queue item-status lifecycle (from `steroids-queue.mjs`): `add`→`proposed`; `approve`→`pending`; claim→`active`; `waiting` (parked: no runnable checks, or passed-but-unacked prose — slot released); `stalled` (lease expired, auto-repin-able); `done` (terminal). (`busy`/`claimed`/`working`/`idle`/`recovered` are **tick-result** labels, never persisted item statuses.)
- `done`, `waiting`, `stalled` ∉ INFLIGHT → the guard **cannot match done/waiting items**. ✓ Live queue confirms: `waiting=2` (queue-37, queue-53) and `stalled=1` (queue-110) currently do **not** block feeding. Excluding `stalled` is also correct — a stalled item holds no slot and is recovered to `pending` by the queue itself, at which point it re-blocks via `pending`. ✓
- Live statuses all fall inside the code enum; none in INFLIGHT right now.

### 5. Pacing math

| quantity | value |
|---|---|
| `INTERVAL_MS` | 5,100,000 ms = **85 min** (live env-confirmed, = module default) |
| unsupplied goals | 116 − 8 = **108** |
| first→last feed span | 107 × 85 min = **9,095 min = 151.58 h = 6.32 days** |
| 24h window renewals during span | **≈ 6.3** |
| worker budget | `WORKER_BUDGET_MS=86400000` (24h), deadline renewed **in-process** (worker lines 310–318); current deadline `2026-12-18T06:47:11Z`, `resumeCount:3` |

**Starvation verdict: NO goal can be starved by the window renewal.**

- The renewal (`Object.assign(state, freshState(), {resumeCount})`) resets **worker-state.json only** (`deadlineAt`, `startedAt`, `goalAttempts`, `lastFailures`, `calls`, `costUsd`). It does **not** touch `feeder-state.json` — grep confirms the feeder module is the only writer of that file anywhere in the repo. Feeding cadence is `lastFedAt + 85 min`, independent of the worker window, so feeds continue across renewals at the same pace; the pool simply drains over ~6.3 days of continuous worker uptime.
- **`freshState()` (feeder) does reset `nextIndex` → 0** — but it is only reachable from `readState()` when `feeder-state.json` is missing, unparseable, `version !== 1`, or `nextIndex` non-integer. Window renewal never triggers it. Worst case on state loss: the feeder re-walks the 8 completed ids; `feedOne` no-ops each (id exists in queue, status `done` → `ok`), but each no-op still consumes an 85-min interval → **~11.3 h of dead time** before `day4-9`, plus duplicate rows in `fed[]`. A delay, not a starvation.
- The feeder header comment (line 23: *"18 goals span ~24h first-to-last feed, inside the 24h worker window"*) is **stale**: with 116 goals the span is ~6.3 days, well outside one window. Harmless while the worker is resident (it renews in-process), but the comment no longer describes reality.
- Concurrency note (theoretical): `maybeSelfFeed()` doesn't take `feeder.lock` (only the standalone service does). If a standalone feeder were ever run beside the worker, both could feed the same id — `queue add --id` dedup ("id exists", exit 0) prevents duplicate queue items; worst outcome is redundant no-op feeds, not skips. Currently moot: no standalone feeder process exists.

---

## Advisory findings (warnings, not violations)

### A. Threshold vs goal ask — 63 doc goals

All 63 WEEK **doc** goals (`day5-1..14`, `day6-1..14`, `day7-1..14`, `day8-1..3`, `day10-7..14`, `day11-1..10`) carry a `test $(wc -l < …) -ge 40` check, but **none of their goal texts asks for 40 lines** — unlike every POOL_RAW doc goal, which says "At least 40 lines". The `week24/gen-goals.mjs` generator dropped the line-count ask. A brain that writes a faithful, goal-scoped doc landing under 40 lines fails the check and burns a retry. **Worst offender: `day10-12`** — goal says *"Short but real"* while the check demands ≥ 40 lines (direct contradiction). Recommend: add "At least 40 lines" to the 63 goals (or lower the check) before these feed.

### B. Grep keywords absent from the goal's own text — 16

The brain must guess these vocabulary items from source knowledge alone; a doc written strictly from the goal's wording can miss them:

| entry | keyword(s) not in goal |
|---|---|
| day5-11 | `diff` |
| day6-2 | `verdict`, `failure` (goal says "failing"/"DONE_FAIL") |
| day6-6 | `annotation` (goal says "annotated") |
| day6-12 | `diagnose` |
| day6-14 | `threshold` |
| day7-2 | `score` |
| day7-5 | `render` |
| day7-14 | `coverage` (goal says "cover") |
| day8-3 | `calibration`, `abc` |
| day9-2 | `audit` |
| day10-14 | `episodic`, `semantic` |
| day11-1 | `recall`, `score` |

Not failures per se (the referenced modules genuinely contain these concepts), but each is a retry risk.

### C. Test-count check shape

WEEK eval goals check `grep -c '^test(' … -ge 3` — requires ≥ 3 **column-0** `test(` lines. Goals say "At least 3 top-level test() calls" — consistent, but a brain that writes `await test(…)` or indented tests fails the count. Minor style-coupling risk, same class as the 8 supplied eval goals that already passed.

---

## Bottom line

- **Structurally sound:** ids, renumbering, drop mapping, `nextIndex=8` → `docs/denylist.md` (first genuine unsupplied goal, not dropped, target absent), 116 unique targets, guard enum. The restructure is safe to keep feeding.
- **Must fix before `day5-10`/`day9-8` are reached (~31h+ away):** the `CIRCULAR_CHECK` filename false positive (or drop/rename those two goals). Each wastes up to 40 LLM calls per window once reached.
- **Should fix before the WEEK doc goals feed:** the 63 missing "At least 40 lines" asks (esp. `day10-12`), and optionally fold the 16 orphan keywords into goal text.
- **No starvation risk** from the 24h renewal; pacing drains 108 goals over ~6.3 days; update the stale "~24h / 18 goals" header comment when convenient.
