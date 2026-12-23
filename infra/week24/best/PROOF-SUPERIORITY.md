# PROOF OF SUPERIORITY — steroids-ai-harness
Agent 8/8, BEST initiative. READ-ONLY session; all numbers below computed from
existing artifacts on 2026-12-18. Companion machine-readable baseline: `baseline.json`.

Data sources (all cited inline):
- **LEDGER** `~/.harness-completion.jsonl` — 32,261 rows, 2026-12-10T15:48Z → 2026-12-18T01:27Z
- **GOAL-LEDGER** `~/.steroids/ledger.jsonl` — 504 rows (verify/stop verdicts)
- **PILOT** `evals/pilot-results.json` (generated 2026-12-14) + `evals/pilot-run.mjs`, `evals/pilot-tasks.mjs`
- **JOURNAL** `journalctl --user -u steroids-worker.service` (8 boots since Dec 10: `journalctl --list-boots`)
- **COMPETITORS.md** (repo root) — landscape study 2026-12-09

---

## 1. Claims, measurement commands, comparison arms

| # | Claim | Metric source / exact command | Comparison arm |
|---|-------|-------------------------------|----------------|
| C1 | **False-done rate = 0 under loop vs 100% bare** | `node evals/pilot-run.mjs` → `pilot-results.json.summary` (`aloneFalseDone`, `loopFalseDone`, `delta`); per-task `results[].alone.falseDone` | Bare model, same weak executor, same sealed task set (`alone` arm; steroids loop disabled) |
| C2 | **Unattended uptime per incident** | `journalctl --user -u steroids-worker.service \| grep -oE 'over [0-9hmin. ]+wall'` → max wall-clock run; heartbeats: count `source=worker-heartbeat` rows in LEDGER, span first→last ts | Bare model has no daemon; nearest published analog: none citable (see §4) |
| C3 | **Self-heal count (recoveries w/o human)** | `journalctl --user -u steroids-worker.service \| grep -cE 'Scheduled restart'` (restarts); `grep -c 'status=9/KILL'` (hard kills survived); `grep -oE '"deadlineAt":"[^"]+"' \| sort -u \| wc -l` (window renewals); `grep -c '"event":"budget-exhausted"'` (auto-recoveries) | n/a — property of steroids only; proof = recovery events with no human intervention in journal |
| C4 | **Evidence density (checks per claim)** | LEDGER `source=auto-rate`: `sum(checkCount)/count`; `source=suite-file` rows are per-check executions | Bare model claims done with 0 executed checks (pilot `alone` arm: `claimedDone:true, passed:false`) |
| C5 | **Done reliability (verdict quality)** | GOAL-LEDGER verdict counts (`DONE_PASS`/`DONE_FAIL`); LEDGER auto-rate `complete==true ∧ score==100` count | Bare model: pilot alone arm pass rate 0/6 |
| C6 | **Time-to-done per goal class** | LEDGER auto-rate: per `taskFingerprint`, ts(complete=true) − ts(first rating); median/mean/p90 | Bare model: never reaches done (0/6), so TTD = ∞ |
| C7 | **Cost per completed goal** | NOT YET MEASURABLE — no token/cost field in LEDGER (see §4 honesty) | — |
| C8 | **Gate/lessons feedback loop closes** | `harness/gate-cache.mjs` (cache at `$HARNESS_GATE_CACHE` or `~/vm-loop-status.json`); `harness/lessons.mjs` mines `~/.steroids/harness/state/gate-fails.jsonl` (MAX_LESSONS=3); `evals/gate-cache.test.mjs`, `evals/queue-repin.test.mjs` | n/a — mechanism proof via tests + ledger traceability |

Pre-registered pass criteria for the benchmark runner (§3) are fixed **before** any run,
mirroring the pilot's own discipline (thresholds frozen 2026-12-14 in
`docs/plans/2026-12-14-dumb-executor-steroids-pilot.md`).

## 2. Baseline computed today (with citations)

**C1 — False-done (PILOT, 6 sealed tasks, pre-registered thresholds `minLoopPass:5, minDelta:3, maxLoopFalseDone:0`):**
- Bare (`alone`): **0/6 passed, 6/6 false-done** (every task: `claimedDone:true, verdict:DONE_FAIL`).
- Loop: **6/6 passed, 0 false-done**, 2 attempts each (~430 ms/task).
- Delta = **+6**. Source: `pilot-results.json` summary block; rows per task `add, clamp, sum-array, is-palindrome, factorial, count-words`.

**C2 — Uptime:**
- Longest single unattended worker run: **18 h 28 min 8 s wall clock** (journal, Dec 17 07:04,
  `steroids-worker.service: Consumed 11min 26.569s CPU time over 18h 28min 8.226s wall clock`).
- Heartbeats in LEDGER: **286** rows spanning 2026-12-16T05:02Z → 2026-12-18T01:27Z (~44.4 h window, `pid` field present on each).

**C3 — Self-heal:**
- **8 boots** since Dec 10 survived (`journalctl --list-boots` entries −7…0); worker unit auto-restarted across them.
- **49** `Scheduled restart` events; **1** hard kill (`status=9/KILL`, Dec 16 07:38) — resumed automatically
  (corroborated by `kill-resume-proof.txt`: `RESUMED-AFTER-KILL`).
- **4** distinct `deadlineAt` values in worker ticks = **4 lease-window renewals** without human.
- **50** `budget-exhausted` events auto-recovered; **7,631** tick events total.

**C4 — Evidence density:**
- auto-rate rows: **7,605**, carrying **24,061** executed checks (`checkCount` sum) = **3.16 checks/rating**.
- suite-file rows: **24,110** per-check executions (20,598 pass / 3,511 fail = 85.4% pass).
- Total executed-check evidence in ledger: **~48,171** check executions vs 5,265 `stop` decisions.

**C5 — Done reliability:**
- GOAL-LEDGER: **494 DONE_PASS / 10 DONE_FAIL = 98.0%** (504 rows, Dec 10–17).
- LEDGER auto-rate: **5,262 completions, all at score=100** (threshold-gated; `decision:"stop"` 5,265 total);
  2,343 rejections (`fix failing checks and rerun` 90, `capture screenshot evidence` 2,511).
- Mean auto-rate score 69.19, min 0 — the gate genuinely rejects (not a rubber stamp).

**C6 — Time-to-done:**
- **203** task fingerprints reached completion; median TTD **< 1 min** (0.00 h), mean 0.03 h, p90 0.06 h, max 1.41 h.
- Median ratings-to-done = **1** (most goals pass first rating); worst fingerprint needed 1,564 ratings
  (recurring/polling task — flag as outlier class, not goal class).

**C7 — Cost per goal:** no cost fields exist in either ledger. **Honest gap — see §4.**

**C8 — Feedback loop:** gate-cache + lessons modules exist with regression tests
(`evals/gate-cache.test.mjs`, `evals/queue-repin.test.mjs`, `evals/scoring-regression.test.mjs`);
lessons are mined from real ledger data (`buildLessons({ratings, ledger, probes, gateFails})`).

## 3. Benchmark runner design (`evals/benchmark.mjs`)

Repeatable, ledger-backed, pre-registered. Reuses `pilot-run.mjs` machinery (sandbox, contract,
`verifyContract` judge, test-hash anti-tamper) — do not reinvent the judge.

```
evals/benchmark.mjs [--runs N] [--tasks evals/pilot-tasks.mjs] [--out evals/benchmark-results-<ts>.json]
```

**Arms (identical task set, identical executor, identical judge):**
- **A `steroids`**: real `done loop` — contract enforced, exact failure fed back, attempts ≤ `maxAttempts`.
- **B `bare`**: same weak executor, one attempt, claims done, judge scores it (steroids loop off;
  `STEROIDS_HOME` pointed at empty dir so no lock/ledger contamination).

**Per-run output (append-only JSONL, ledger-backed):** for each task×arm×run:
`{ts, runId, task, arm, attempts, passed, verdict, claimedDone, falseDone, ms, checksExecuted, judgeSource:"verifyContract", executorSha, tasksSha}`.
`tasksSha`/`executorSha` = sha256 of `pilot-tasks.mjs` + `weak-agent.mjs` → seals the task set;
any drift invalidates comparability (same discipline as the existing test.mjs hash check).

**Pre-registered PASS criteria (frozen before first run — never tune after):**
1. `loopPass ≥ 5/6` AND `barePass ≤ 1/6` AND `delta ≥ 3` (pilot thresholds, inherited verbatim).
2. `loopFalseDone == 0` AND `bareFalseDone ≥ 4/6` (bare must exhibit the failure mode or the arm is broken).
3. `checksExecuted(loop) ≥ 2× checksExecuted(bare)` (evidence-density floor).
4. Reproducibility: 3 runs; per-task verdict identical across runs (flaky tasks are quarantined, reported, never dropped silently).
5. Anti-tamper: any `test-tampered` verdict fails the whole run (existing judge rule).
6. Ledger write: every run appends to `~/.harness-completion.jsonl` with `source:"benchmark"` so results are
   independently re-countable from the ledger, not from the runner's own claims.

Failure of ANY criterion = benchmark FAIL. Threshold changes require a new dated pre-registration doc,
exactly as the pilot did (2026-12-14 plan doc).

## 4. Honesty — what steroids cannot yet prove

1. **Cost per completed goal (C7):** no token/$ fields in ledger. *Would prove it:* add `tokensIn/out`,
   `costUsd`, `modelId` to auto-rate rows; then cost/goal = Σcost ÷ completions, vs bare arm same way.
2. **Competitor numbers are marketing-only or absent.** COMPETITORS.md's own 2026-12-09 study found
   **no published false-done rates** for Claude Code hooks, Pi/OpenCode/Hermes/OpenClaw, or
   SWE-agent/OpenHands (their evals are offline, not in-loop). Any "beats X" claim about *named*
   products is currently uncitable. *Would prove it:* run the identical sealed task set through each
   competitor's non-interactive mode with the same judge; publish raw JSON. Until then the only
   legitimate comparator is **same-model-steroids-off** (the pilot's `alone` arm).
3. **Real-world (non-scripted) task generalization:** pilot tasks are scripted 3-stage fixtures
   (buggy→naive→fix). Ledger shows 217 unique fingerprints in production use, but no sealed
   held-out set exists. *Would prove it:* extend `pilot-tasks.mjs` with 10+ tasks authored and
   hashed **before** seeing loop results, re-run benchmark.
4. **Uptime claims rest on one machine, 8 days, one kill event.** 18h28m max run is real but n=1
   for that duration; 49 restarts include a fast-restart storm (Dec 17 07:08, counter 47→49 in 16 s)
   that suggests a crash-loop episode worth root-causing before advertising "self-heal".
5. **Median TTD < 1 min is partly an artifact** of same-minute first-rating completion; report
   p90/max (0.06 h / 1.41 h) alongside, never the median alone.
6. **Judge independence:** `verifyContract` is executed-checks-only (good), but the *task fixtures*
   are repo-authored; a third party re-running `pilot-run.mjs` gets identical results only if
   `executorSha`/`tasksSha` match — hence criterion in §3.

**Bottom line, defensible today:** on an identical sealed task set with an identical weak executor
and an executed-checks-only judge, steroids loop went **6/6 with zero false-done claims** where the
bare model went **0/6 with six false "done" claims** (delta +6, thresholds pre-registered), while
production operation shows **5,262 score-100 gated completions, 494/504 clean verdicts, ~48k executed
checks, an 18.5-hour unattended run, and 8 boots + 1 hard kill + 4 lease renewals recovered without
a human**. Everything beyond that is §4.
