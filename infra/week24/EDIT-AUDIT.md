# EDIT-AUDIT — adversarial review of the 4 edits landed 2026-12-18 ~01:14–01:15 SAST

Repo: `/home/twigrapper/Projects/steroids-ai-harness` (read-only audit; nothing edited, committed, or restarted).
Backups diffed: `*.bak-20261218-0114` (3 repo files + `~/.config/opencode/opencode.json`).
Method: full-file reads of `scripts/brain.mjs`, `scripts/loop-agent.mjs`, `bin/steroids-worker.mjs`,
`bin/steroids-queue.mjs`, `bin/steroids-feeder.mjs`, `scripts/work-loop.mjs`; live state
(`worker-state.json`, `queue.json`, ledger); live journals (`journalctl --user -u steroids-worker/-queue`);
`~/.local/share/opencode/log/opencode.log` (29 MB) + `opencode.db-wal`; proxy source
`~/.config/claude-nim/nim_proxy.py`; systemd unit env; test-suite run.

**Test run (hermetic, fake brains / temp dirs only — no LLM calls):**
`node --test evals/brain-adapter.test.mjs evals/loop-agent.test.mjs evals/loop-agent-brain.test.mjs
evals/loop-reply.test.mjs evals/worker-modes.test.mjs evals/worker-self-feed.test.mjs
evals/queue-runner.test.mjs evals/queue-tick-identity.test.mjs evals/queue-state.test.mjs`
→ **49/49 pass**. Coverage gap found: worker tests only exercise `--dry-run`/`--status` and feeder pool
size; **zero tests touch `decide()`, the cap branches, `release()`, or the new not-pending branch**
(`evals/worker-modes.test.mjs:26-50`, `evals/worker-self-feed.test.mjs:25-62`). The 429 test in
`evals/brain-adapter.test.mjs:65-77` uses exit-1 (still valid post-edit); no test covers the changed
case (exit 0 + text + RATE words).

**Live state at audit time:** worker idle (`tick:"idle"`, `currentTaskId:null`, resumeCount 3); queue has
no active item; `queue-110` is `stalled` with `autoRepins:3` (the dead-item shape edit 4 targets);
`queue-37`/`queue-53` `waiting`. No `capped` events in the current window's journal (grep = 0).
Prod unit env: `WORKER_MAX_GOAL_ATTEMPTS=40`, `WORKER_MAX_CALLS=2000`, `WORKER_MAX_COST_USD=100`,
`BRAIN_MODEL=nvidia/stepfun-ai/step-5-preview`, `LOOP_AGENT_BRAIN=.../scripts/brain.mjs`;
**no** `LOOP_AGENT_TIMEOUT_MS`, `BRAIN_TIMEOUT_MS`, or `WORK_LOOP_TIMEOUT_MS` overrides.

---

## Edit 1 — `scripts/brain.mjs:79-87`: success gate drops `!RATE.test(combined)`

**Diff:** `if ((r.status===0||r.status===null) && text && !RATE.test(combined))` → `... && text)`.
RATE still drives retries for FAILED runs (`brain.mjs:89`, unchanged).

**The bug being fixed is real and verified.** The feeder pool goal at `bin/steroids-feeder.mjs:69-70`
requires the reply for `docs/brain-adapter.md` to contain the word `429` (check greps it). Under the old
gate, any *successful* reply mentioning 429/quota/exceeded failed by construction → 3 retries → exit 1 →
the goal could never pass via the brain. `docs/brain-adapter.md:61-66` now documents the new semantics
("A clean exit with non-empty text succeeds regardless of these words appearing in the model's own
output"), so docs match code.

**Regression hunt — can a real quota/rate failure arrive as exit 0 + non-empty text on this stack?**
No known case exists, on three independent layers:

1. **The proxy never turns errors into 200 content.** brain's path is `nvidia/*` provider → `:4000`
   (`~/.config/opencode/opencode.json:76-83` → `nim_proxy.py`). Upstream 429s are *absorbed*: the proxy
   waits/retries in-process (`nim_proxy.py:794-812`, budget `NIM_MAX_WAIT` default 72h,
   `nim_proxy.py:36-37`); budget exhaustion drops with **502** (`nim_proxy.py:786,805,812`); any other
   upstream HTTP error passes through as the **same non-200 code** (`nim_proxy.py:813-815`). There is no
   code path returning error text as a 200 chat completion.
2. **opencode v2.5.1 exits non-zero on provider errors.** Era evidence: `opencode.log` (2026-12-15,
   muse-ember quota era) shows `level=ERROR ... "Failed to drain Session" cause="AI.Error: Free usage
   limit reached..."` — a thrown AI.Error, not text output; the binary carries `process.exitCode=1`
   paths; the worker journal from the quota era (2026-12-16) shows `brainExit:1` on every failed
   provider run, never exit-0-with-error-text. Zen's quota message ("Free usage limit reached") didn't
   even match the old RATE regex — **exit code was always the real defense**, RATE was a secondary net.
3. **extractText only accepts `part.type==="text"` rows** (`brain.mjs:62-71`); error parts/rows are
   ignored → empty text → fail-closed even if exit were 0.

**Blast radius if a bogus envelope ever were written:** downstream stays fail-closed — `loop-agent`
requires a `{files:{...}}` map (`scripts/loop-agent.mjs:70-74`) → exit 1; the queue only finishes an
item on a passing harness gate (`bin/steroids-queue.mjs:385-407`). Worst case = one wasted goal attempt
with a loud parse failure, never a false DONE.

**Verdict: SAFE-WITH-NOTE** (`scripts/brain.mjs:83`)

Notes:
- (a) Timeout path unchanged and now net-less: `r.status===null` (spawnSync kill at `brain.mjs:49-50`)
  + partial pre-kill text = success. Pre-edit, RATE could catch a partial reply containing rate words;
  now it can't. Low probability (opencode buffers JSONL per event; partial text at kill is rare) but it
  is the one hole the edit widens.
- (b) Test gap: add a case "exit 0 + text containing 429 ⇒ success" (pins the new contract) and
  optionally "exit 0 + error-typed JSONL row ⇒ failure".
- (c) Optional smallest hardening (not required by any observed case): in the success branch, also
  reject when any parsed JSONL row carries an error marker (`row.type==="error" || row.part?.type==="error"
  || row.error`) — ~3 lines at `brain.mjs:78-83`. Equivalent alternative per the task brief: RATE-test
  only the non-text rows (stderr + non-`text` parts) instead of the model's own content.

---

## Edit 2 — `scripts/loop-agent.mjs:58-63`: wall 240s → `LOOP_AGENT_TIMEOUT_MS||660s`

**Bounding checks (all pass):**
- Worker's `WORK_LOOP_TIMEOUT_MS` (30 min, `bin/steroids-worker.mjs:37`) still bounds the loop-agent
  spawn (`bin/steroids-worker.mjs:206-210`). 660s « 1800s, so the outer bound is unchanged in practice.
- The new wall covers brain's retry budget exactly as the comment claims: 3 × `BRAIN_TIMEOUT_MS`(200s)
  + backoff 1s+2s = 603s (`brain.mjs:41,75,90-94`) ≤ 660s. Prod sets neither override → defaults coherent.
- The old 240s wall really did truncate healthy runs: attempt 1 timing out at 200s + a succeeding
  attempt 2 needs up to 401s. Fix is genuine for the 24h-worker path.

**Lease question — can a hung brain hold the queue lease past the 30m claim TTL?** No, for the brain
step. Heartbeat cadence is `HEARTBEAT_MS = LEASE_TTL_MS/3` = 10 min
(`bin/steroids-worker.mjs:39`), interval-driven (`:301-303`) — but the interval is **starved while
`spawnSync` blocks the event loop**, so during a work step the only heartbeats are the claim-time one
(`:260`) and post-work ticks. Worst-case work step with the new wall ≈ 660s brain + `rateTask` + 60s
gate (`:211-214`) ≈ 12 min < 30 min TTL (`bin/steroids-queue.mjs:57`). A hung brain is killed at 660s
by the inner wall; it cannot reach the TTL.

**Docs/tests assuming 240s:** none. Repo-wide grep finds no 240s/4-min assumption in docs
(`LOOPING.md`, `docs/loop-runbook.md`, `docs/24h-worker-runbook.md`, `docs/brain-adapter.md` — the last
documents per-attempt timeouts consistent with 660s at `docs/brain-adapter.md:43-49`). Tests use fake
brains that return instantly (`evals/loop-agent.test.mjs:33-36`, timeout 30s on the spawn) — pass.

**Verdict: SAFE-WITH-NOTE** (`scripts/loop-agent.mjs:60`)

Notes:
- (a) **Incomplete across runners:** `scripts/work-loop.mjs:428` still hardcodes `timeout: 240000` for
  the LOOP_AGENT spawn — the `steroids done loop` path still truncates at 240s and the inner 660s wall
  never engages there. Not a regression (that path's behavior is byte-identical to before), but the fix
  only helps the 24h-worker path. Smallest follow-up: make work-loop's wall `Number(process.env.LOOP_AGENT_TIMEOUT_MS)||660000` too.
- (b) The wall is a fixed 660s, **not derived from `BRAIN_TIMEOUT_MS`**. If an operator raises
  `BRAIN_TIMEOUT_MS` above ~219s, the budget (3T+3s) exceeds the wall and loop-agent kills a healthy
  mid-retry brain (status null → exit 1 at `loop-agent.mjs:64`). Smallest follow-up: derive the default
  wall as `3*BRAIN_TIMEOUT_MS+5000` when both are defaults, or document the ≤219s invariant.
- (c) Pre-existing, adjacent: `rateTask` (`bin/steroids-worker.mjs:211-212`) has **no timeout** — a
  hanging `cmd:` check can exceed the 30m lease mid-work even though the brain step is now bounded.
  Not introduced by this edit; flagged because it's the remaining lease-lapse vector.

---

## Edit 3 — `bin/steroids-worker.mjs:262-275`: cap branches now call `release()`

**What release() actually does:** clears `currentTaskId/currentSessionID/currentFingerprint`,
`resumePending=false`, saves state (`bin/steroids-worker.mjs:266-269`). It touches **worker-local state
only**. `bin/steroids-queue.mjs` has no release/unclaim command (surface: add/approve/repin/ack/list/
tick/serve, `:591`), and the worker never calls anything that changes the item's queue status.

**Tick-by-tick trace of a capped item X (production caps: 40 attempts / 2000 calls / $100):**

| t | step | evidence |
|---|------|----------|
| t0 | adopt X → `currentTaskId=X`, saveState, `appendHeartbeat(X)` (lease fresh) | `steroids-worker.mjs:256-260` |
| t0 | attempts ≥ cap → `release()` → `currentTaskId=null` → `rec.capped` returned. **X is still `active` in queue.json** | `:270-275`; `steroids-queue.mjs:307` |
| t0+15s | `queueTick(null)` → tick(): active X found, `wantId=null` → rating path → score<100 → `{status:"working", id:X}` | `steroids-worker.mjs:238,153-156`; `steroids-queue.mjs:311-313,409` |
| t0+15s | `decide()`: `held=null ≠ X` → **"adopted"**, run X | `steroids-worker.mjs:178-184` |
| t0+15s | re-adopt → `appendHeartbeat(X)` again (**lease re-freshened**) → attempts ≥ cap → `release()` again | `:256-275` |
| … | repeats every `POLL_MS`=15s **for the rest of the 24h window** | `:33,331` |

**Consequences (the audit answers):**
1. **Item stays `active` with a fresh lease — yes, permanently.** The re-adoption heartbeat at `:260`
   every 15s keeps the lease fresh forever, so the queue's stall→repin recovery
   (`steroids-queue.mjs:280-304`) **never fires** — the exact path the edit comment
   (`steroids-worker.mjs:262-265`) claims release() unblocks. The comment's stated goal ("Release hands
   the item back to the queue") is **not achieved by the code**: nothing hands it back.
2. **15s spin loop per capped item:** each cycle spawns a `node steroids-queue.mjs tick` process
   (imports auto-rate, reads ledger), appends a heartbeat ledger row (~5,760 rows/day/item ≈ 0.8 MB/day),
   writes `worker-state.json` twice, emits a journal line. No LLM calls (work is capped before
   `:278`), so no token burn — but unbounded process/IO/journal churn for 24h, and identical
   `capped` records flooding the log.
3. **Self-feed cannot produce two active items:** `maybeSelfFeed` runs only when `d.run` is null
   (`steroids-worker.mjs:243-255`), which never happens while X is active (tick always returns
   working/claimed for it); and even if reached, the feeder's `INFLIGHT={proposed,pending,active}` guard
   (`steroids-feeder.mjs:1041,1089-1090`) refuses to feed while X is active. So: no double-active, but
   **self-feed is starved** and the **FIFO is blocked** (single active slot, `steroids-queue.mjs:307-314`)
   for every other item — same as before the edit.
4. **Attempt-burn side effect:** `goalAttempts[X]++` (`:273`) runs *before* the calls/cost cap checks
   (`:274-275`). Once the window-global calls/cost cap trips, every 15s cycle burns one goal attempt on
   X until `goalAttempts[X]` reaches 40 (~10 min of spinning), after which the goal-attempts cap holds.
5. **Cross-window, the named bug survives:** window renewal does `Object.assign(state, freshState(), …)`
   (`:316`), resetting `goalAttempts` — a capped item is re-worked up to 40 more attempts next window.
   The "muse-ember 40-burn/day loop" in the comment is **not fixed** by this edit.

**Mitigation:** the spin itself is **pre-existing** — the `.bak` code spun identically (held X →
`tick --id X` → `resumed` → heartbeat `:260` → cap → return, same 15s cadence, same lease effect).
`release()` adds state churn (and stops `resumeCount` inflation on restart, a small plus) but introduces
no new failure mode. No capped event has occurred in the current window (journal grep = 0), so this is
latent.

**Verdict: NEEDS-FIX** — not because release() regresses anything, but because the edit's stated goal is
unmet, its comment asserts behavior the code does not produce, and the pathology it names (lease-kept
capped item blocking stall→repin, self-feed, and FIFO; cross-window re-burn) continues unchanged.

**Smallest fix (described, NOT applied):**
1. In the cap branch, remember the id: `state.cappedIds = [...new Set([...(state.cappedIds||[]), d.run])]`
   (persist via the existing `saveState`; add `cappedIds: []` to `freshState()` `:102-122` so it resets
   per window like `goalAttempts`).
2. In `decide()`, before the working branch (`bin/steroids-worker.mjs:178`):
   `if (tick.id && (state.cappedIds||[]).includes(tick.id)) return { action: "none", run: null, taskId: null };`
   The worker then stops adopting/heartbeating X; after `CLAIM_TTL_MS` the queue stalls X and auto-repins
   it ≤3 times (`steroids-queue.mjs:280-304`, `MAX_AUTO_REPINS=3` at `:62`); at the repin cap X parks
   `stalled` **persistently in queue.json** (live `queue-110` is exactly this shape), the active slot
   frees, and FIFO + self-feed resume. That is the queue's designed recovery, now actually reachable.
3. Move `state.goalAttempts[...] = attempts+1` (`:273`) to *after* the calls/cost checks (`:274-275`) so
   capped spins can't burn attempts.
   (Bigger alternative — a queue-side `release <id>` command demoting active→pending/stalled — touches
   queue law and is not the smallest change.)

---

## Edit 4 — `bin/steroids-worker.mjs:166-168`: `held && tick.status==="not-pending"` → cleared

**What the queue returns, with file:line evidence (`bin/steroids-queue.mjs`):**
- `not-pending` (`:334`, from `{missing:true}` at `:320`) requires **all** of: `tick --id H` called
  (wantId set), **no** item `active` (`:307`), and H **not** `pending` (`:315-317`).
- An item mid-flight is `active` **in queue.json on disk** — the claim is persisted at claim time
  (`:322-326 writeQueue`), and `serve` is stateless per tick (`:584-589`). **A queue-service restart
  cannot lose a claim**; there is no in-memory claim state.
- For an active item H, tick returns: `busy` only when wantId ≠ activeId (`:311-312`); otherwise the
  rating path → `done` (`:396-407`), `waiting-human` (`:357,383`), or `working` (`:391,409`).
  **Never `not-pending`.**
- **Item claimed by a dead process:** tick keeps returning `working` (`:409`) — re-adoptable — until the
  lease expires (`CLAIM_TTL_MS` 30 min, `:57`): lease recovery marks it `stalled` (`:280-286`), then
  auto-repin makes it `pending` again (`:299-304`, fingerprint recomputed from identical inputs → same
  hash, `:234-236`). Only when `autoRepins` hits `MAX_AUTO_REPINS=3` (`:62,299`) does it stay `stalled`
  — and then `tick --id H` → `not-pending` → the new branch clears the hold. **That is correct:** the
  item needs a human repin; the old code fell through to `:188` and idled the worker on the dead id
  forever (and `resumePending` made every restart re-adopt the ghost).
- Boot race (`resumePending=true`, `steroids-worker.mjs:299`): held H + `not-pending` ⇒ H is `done`
  (finished via gate elsewhere — clearing right), `waiting` (parked for human; clearing right — a later
  `ack` returns it to `pending`, `steroids-queue.mjs:565-567`), `stalled`-exhausted (clearing right),
  or **absent from queue.json** (reset/loss — the hold is a ghost; clearing right). A worker mid-`work`
  cannot even call `decide()` (single-threaded, sequential `executeTick`). **No path yields
  not-pending for a legitimately live item.**

**Verdict: SAFE** (`bin/steroids-worker.mjs:168`)

Notes:
- (a) `decide()` has no branches for `waiting-human`/`recovered`/`idle` — they fall through to `:188`
  (none, keep held). For a *held* item that later parks `waiting`, the hold persists until `ack` —
  pre-existing, unchanged by this edit; the new branch only fires for not-pending.
- (b) Pre-existing, orthogonal: `WORKER_STATE_DIR` relocates the worker's state dir
  (`steroids-worker.mjs:28-31`) but the spawned queue CLI hardcodes `~/.local/state/steroids-247`
  (`steroids-queue.mjs:45`), and `workClaimedItem`'s fallback queue read uses the worker's STATE_DIR
  (`:197`). If an operator ever sets `WORKER_STATE_DIR`, worker and queue disagree. Not introduced here.
- (c) No test covers the branch (see coverage gap in header). The behavior is, however, exactly what
  live `queue-110` (stalled, repins=3) would need.

---

## Edit 5 — `~/.config/opencode/opencode.json:34`: compaction repin → `nvidia/qwen/qwen4-35b-a3b`

**Model id validity — confirmed empirically, not just syntactically:**
- `~/.local/share/opencode/opencode.db-wal` contains hundreds of **completed message records** of the
  form `"model":{"id":"qwen/qwen4-35b-a3b","providerID":"nvid…"` with `firstToken`/`completed`
  timestamps (agents `general`/`build`) — i.e. opencode v2.5.1 resolves provider `nvidia` + model
  `qwen/qwen4-35b-a3b` and real generations run on it in this install. This audit's own host session
  runs on the same pair.
- Zero `model not found`/`unknown model`/`ModelNotFound` errors in the entire 29 MB `opencode.log`.
- Routing is consistent: the `nvidia` provider block (`opencode.json:76-83`) points at the local `:4000`
  proxy; the proxy passes any slash-containing model id through to NVIDIA upstream verbatim
  (`nim_proxy.py:185-192 map_model`) — the same pattern as the proven `BRAIN_MODEL=nvidia/stepfun-ai/step-5-preview`
  (`brain.mjs:34`, unit env). Config syntax `agents.<name>.model = "provider/model"` matches.
- The compaction agent has never logged an error (0 compaction entries in opencode.log; `compaction.auto`
  with keep-8000 is set at `opencode.json:26-31`).

**Other configs referencing muse-ember:**
- Clean: current `opencode.json`, `cli.json`, `~/.config/opencode/agents/steroids.md`, repo
  `agents/steroids.md`. The `.bak-*` copies contain it, as backups should.
- **One live config still references it:** `~/.claude/settings.json` (mtime 2026-12-16 — untouched by
  this wave): allowed-models entry `"oc-muse-ember"` (line 35) and a modelPicker option
  `"oc-muse-ember"` / "opencode/muse-ember-1.1-free via Zen" (lines 189-193). The proxy still maps
  `oc-muse-ember` → opencode-zen (`nim_proxy.py` OC_MODELS), but the Zen free quota is exhausted
  (`brain.mjs:29-33`), so selecting that picker entry in Claude Code fails with QuotaExceeded.
  Out of repo scope — flag to owner (remove or repin the picker entry).

**Verdict: SAFE-WITH-NOTE** (`~/.config/opencode/opencode.json:34`)

Notes:
- (a) `~/.claude/settings.json:35,189-193` still offers the dead `oc-muse-ember` model (above).
- (b) Compaction now depends on `:4000` + NVIDIA upstream. The proxy absorbs rate limits by waiting up
  to 72h (`NIM_MAX_WAIT`, `nim_proxy.py:36-37`) rather than failing fast — a compaction request can
  block a session for a very long time under sustained upstream 429 instead of erroring out. Inherent
  to the repin target, not a config error; worth knowing when diagnosing "session hang".
- (c) Repo code comments still mention muse-ember historically (`brain.mjs:29`,
  `docs/brain-adapter.md:37`, `docs/plans/…`, pilot-results doc) — documentation of the 2026-12-15
  incident, correct as history; no action.

---

## Verdict summary

| # | Edit | File:line | Verdict |
|---|------|-----------|---------|
| 1 | brain success gate drops RATE | `scripts/brain.mjs:83` | **SAFE-WITH-NOTE** — no exit-0+error-text path exists on this stack (proxy 502s/errors non-200; opencode exits 1 on AI.Error; extractText ignores error parts); downstream fail-closed. Note: timeout+partial-text hole widened; add exit-0+429-word test. |
| 2 | loop-agent wall 240s→660s | `scripts/loop-agent.mjs:60` | **SAFE-WITH-NOTE** — 30m worker bound intact; brain step ≤ ~12min « 30m lease TTL; no doc/test assumes 240s. Note: `work-loop.mjs:428` still 240s (done-loop path unfixed); wall not derived from `BRAIN_TIMEOUT_MS` (>219s breaks invariant); `rateTask` unbounded (pre-existing). |
| 3 | cap branches call `release()` | `bin/steroids-worker.mjs:266-275` | **NEEDS-FIX** — release() clears worker state only; item stays `active` in queue.json; worker re-adopts every 15s (heartbeat keeps lease fresh → stall→repin, self-feed, and FIFO stay blocked; spin churn unbounded within window); `goalAttempts` burned per spin (`:273` before `:274-275`); cross-window re-burn (the named muse-ember loop) unchanged. Pre-existing spin, but the edit's goal is unmet and its comment is wrong. Minimal fix: `cappedIds` + refuse re-adoption in `decide()` (`:178`) + move `:273` after the calls/cost checks. |
| 4 | not-pending while held → cleared | `bin/steroids-worker.mjs:168` | **SAFE** — not-pending (`steroids-queue.mjs:334`) impossible for a live item: claims persist on disk (`:322-326`), serve restart loses nothing; dead-claimed items return `working` (`:409`) until stall→repin (`:280-304`), and the only terminal not-pending shapes (done/waiting/stalled-exhausted/lost) all deserve clearing. |
| 5 | compaction repin nvidia/qwen4-35b-a3b | `~/.config/opencode/opencode.json:34` | **SAFE-WITH-NOTE** — id proven live (completed messages in `opencode.db-wal`; zero model-not-found errors; proxy passthrough `nim_proxy.py:185-192`). Note: `~/.claude/settings.json:35,189-193` still references dead `oc-muse-ember`; compaction can block on proxy's 72h rate-limit wait. |

**Cross-cutting:** the test suite passed 49/49 but has no coverage for `decide()`/cap/release/not-pending
(worker tests are `--dry-run`/`--status` only) and none for the changed brain success case — the two
verdicts that rely on code tracing (edits 3, 4) are exactly the uncovered ones. Recommend hermetic tests
for: capped-item re-adoption (edit 3), held+not-pending clearing (edit 4), exit-0+RATE-word success
(edit 1).
