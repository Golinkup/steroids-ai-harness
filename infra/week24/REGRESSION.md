# REGRESSION — steroids-ai-harness tree state, 2026-12-18 (wave check)

Repo: `/home/twigrapper/Projects/steroids-ai-harness` (branch `main`, HEAD `6d44742`)
Mode: read-only inspection; tests executed in place; all logs under `/tmp/opencode/week24/`.

## Verdict

**Not fully green — but nearly.** `npm test`: **323 tests, 318 pass, 2 fail, 3 skipped, exit 1** (38.3 s).
Both failures are the *same stale hardcoded constant* (`poolSize 27`, actual `116`) in one
worker-written test file, broken by today's feeder pool growth — **not** by any of the 4 named
live code edits. All suites covering today's edits pass. Smallest fix: 2 numbers + 1 comment
(see §3). Everything else (docs suite, eval suite, all new evals) is green.

## 1. Commands run (counts + exit codes)

| Command | Result | Exit | Log |
| --- | --- | --- | --- |
| `npm test` (`node --test "evals/*.test.mjs"`) | 323 tests / 318 pass / **2 fail** / 3 skipped | **1** | `npm-test.log` |
| `npm run test:eval` (13 regression files incl. brain-adapter, worker-modes, loop-agent-brain) | 87 / 87 pass / 0 fail | 0 | `test-eval.log` |
| `npm run test:docs` (`evals/docs.test.mjs`) | 4 / 4 pass / 0 fail | 0 | `test-docs.log` |
| `node --test evals/fresh-window.test.mjs` (new, worker brain) | 5 / 5 pass | 0 | `fresh-window.log` |
| `node --test evals/brain-adapter.test.mjs` | 6 / 6 pass | 0 | `brain-adapter.log` |
| `node --test evals/worker-modes.test.mjs` | 2 / 2 pass | 0 | `worker-modes.log` |
| `node --test evals/loop-agent-brain.test.mjs` | 1 / 1 pass | 0 | `loop-agent-brain.log` |
| `node --test evals/worker-self-feed.test.mjs` | 1 pass / **2 fail** | **1** | `worker-self-feed.log` |
| `node --test evals/done-contract.test.mjs` (spot, = `test:done`) | 43 / 43 pass | 0 | — |
| `node --test evals/clm-trajectory.test.mjs` / `evidence-regression.test.mjs` (spot) | 2/2, 4/4 pass | 0 | — |

The full suite ran in 38 s, so no per-file fallback was needed; the per-file runs above were
done anyway to isolate the failures and confirm the new files individually.
`npm test`'s glob covers every file the sub-suites (`test:done`, `test:graph`, `test:queue`, …)
reference, so `test:all` would add nothing beyond the rows above.

### The 3 skips (pre-existing, environment-conditional)
All 3 are in `evals/laya-gateway.test.mjs` (z-ai SDK not installed on this machine,
`laya-gateway.test.mjs:82`). Verified by running that file alone: 3 pass / 3 skip.
Unrelated to today's changes.

## 2. Today's change set (mtime ≥ 2026-12-18, read-only `find`/`git status`)

Exactly six files changed today:

| File | Change | Verified diff |
| --- | --- | --- |
| `scripts/brain.mjs` (+ `.bak-20261218-0114`) | success-gate edit | `RATE.test()` removed from the success condition (`brain.mjs:83`); RATE now only drives retries of *failed* runs (`:89`) |
| `scripts/loop-agent.mjs` (+ `.bak-…`) | wall timeout | `timeout: 240000` → `BRAIN_WALL_MS = LOOP_AGENT_TIMEOUT_MS \|\| 660000` (`loop-agent.mjs:58-63`) |
| `bin/steroids-worker.mjs` (+ `.bak-…`) | cap-release + not-pending clear | new `cleared` branch when `held && tick.status === "not-pending"` (`:166-168`); new `release()` called on all three cap paths — goal-attempts/calls/cost (`:262-275`) |
| `bin/steroids-feeder.mjs` (untracked, **not in the 4 named edits**) | pool growth | `POOL = POOL_RAW(DROP-filtered) + WEEK` (`:978-981`); now **21 `queue-day4-*` + 95 `day5-1`…`day11-11` = 116** goals |
| `docs/brain-adapter.md` (new, 00:14) | worker-brain-written doc | no markdown links; passes docs suite |
| `evals/fresh-window.test.mjs` (new, 01:35) | worker-brain-written eval | pure inline spec of deadline semantics; 5/5 pass |

The day4 docs (`docs/24h-worker-runbook.md`, `worker-triage.md`, `vega-gating-audit.md`, etc.)
are untracked but **pre-date today** (mtimes 12-16/12-17) — they are not part of today's delta.

## 3. Failure classification

### (a) Caused by today's 4 code edits — **0 test failures**
Every suite exercising the edited paths passes:
- brain.mjs success-gate → `brain-adapter.test.mjs` 6/6 (incl. 429 fail-closed + envelope shape).
- loop-agent.mjs wall → `loop-agent-brain.test.mjs` 1/1 (end-to-end vs fake brain).
- steroids-worker.mjs cap-release/not-pending → `worker-modes.test.mjs` 2/2 (--dry-run/--status shapes).
- new deadline semantics → `fresh-window.test.mjs` 5/5.

Coverage gaps (observations, not failures):
- No test pins the new wall constant 660000 (`loop-agent.mjs:59`).
- No test exercises the worker's new `release()` / `cleared` tick paths
  (`steroids-worker.mjs:166-168`, `:262-275`) — `queue-autoapprove.test.mjs` covers the
  *queue-side* stall/cap logic only.
- No test pins the *new* brain success semantics (exit 0 + text containing rate words → success);
  only the unchanged fail-closed path is tested.

### (b) Caused by worker-written day4 docs/evals + today's feeder growth — **2 failures**
Both in `evals/worker-self-feed.test.mjs` (worker-written 12-17 13:21, untracked):

1. **`evals/worker-self-feed.test.mjs:30`** — `assert.equal(out.poolSize, 27)` → `116 !== 27`.
2. **`evals/worker-self-feed.test.mjs:60`** — `assert.match(r.stdout, /POOL 27/)` → actual
   `'POOL 116\nFEED {"fed":false,"reason":"disabled"}\n'`.

Root cause: `bin/steroids-feeder.mjs` was edited today at 01:45 (after the test was written);
its `WEEK` array adds 95 goals, so `POOL.length` is now 116 (measured by importing the guarded
module). The sibling assertion `out.next.id === 'queue-day4-1'` (line 31) is **still correct**
— WEEK goals are appended after the `queue-day4-*` block — so *only the count constants are
stale*. The test's own header comment (line 3, "expose an 18-goal pool") is doubly stale
(18 → 27 → 116). Note this is a fifth change today (the feeder), outside the 4 named edits;
it is worker-driven, and the failing expectations live in a worker-written eval.

**Smallest fix (describe only, do not apply):**
- `evals/worker-self-feed.test.mjs:30`: `27` → `116`.
- `evals/worker-self-feed.test.mjs:60`: `/POOL 27/` → `/POOL 116/`.
- `evals/worker-self-feed.test.mjs:3`: comment "18-goal pool" → "116-goal pool" (hygiene).
Durable variant (optional): import the feeder module in the test and assert
`out.poolSize === POOL.length` so pool growth can't break the test again — the hardcoded
constant will fail on the *next* pool edit otherwise.

Docs side of (b): **nothing broke.** `test:docs` 4/4 — every relative link/anchor in all new
and day4 docs resolves; `docs/brain-adapter.md` contains no links to break.

### (c) Pre-existing — nothing new
The 3 laya-gateway skips (§1) are environment-conditional and pre-date today. All tracked-file
modifications (`CHANGELOG.md`, `README.md`, `VERSION`, `harness/*`, `docs/reference.md`, …)
pass under `npm test`.

## 4. Hygiene check requested: absolute `/home/` paths in docs

The docs suite forbids only `/Users/` (`docs.test.mjs:84`), so `/home/` is not a suite failure
anywhere. Facts:
- `docs/24h-worker-runbook.md:31` — contains `/home/twigrapper/Projects/...` in an `ExecStart`
  example. Day4 doc, pre-existing (12-16). Not flagged by the suite.
- `docs/brain-adapter.md:40` — `/home/twigrapper/.local/bin/claude` as the documented
  `BRAIN_CLAUDE_BIN` default. New today; intentional env-default documentation, passes the suite.
- Amusing inconsistency: the feeder's own goals *require* `! grep -q /home/` in the docs it
  spawns workers to write (`bin/steroids-feeder.mjs:124,133,142,…`), but those checks target
  `queue-cli.md`/`browser-agent.md`/etc., not `brain-adapter.md` or `24h-worker-runbook.md`.

## 5. Doc/code drift observation (category (a), invisible to CI)

`docs/brain-adapter.md` was written at 00:14; the brain.mjs gate edit landed ~01:14 (per the
`.bak-20261218-0114` name). The doc now misdescribes the code in two places:
- `docs/brain-adapter.md:62-63` — "The adapter treats these outputs as retryable rate limiting,
  matched … against stdout+stderr": now true **only for failed attempts**.
- `docs/brain-adapter.md:80-81` — fail-closed condition "zero status *and* non-empty text *and*
  no rate-limit signal": the third clause no longer gates success. Current semantics
  (`scripts/brain.mjs:83`): exit 0/null + parsed text = success, even if the text contains
  429/quota/exceeded words; RATE only decides retries for non-successful attempts (`:89`).

The docs suite checks links/anchors only, so this drift is green-but-wrong.
**Smallest fix:** reword those two passages to scope rate-limit handling to failed attempts
(one sentence each). No code change needed.

## 6. Bottom line

- Red: 2 tests, one file (`evals/worker-self-feed.test.mjs:30,60`), one root cause (stale
  hardcoded pool size 27 vs 116 after today's feeder WEEK-goal growth). Fix = 2 constants.
- The 4 named live edits introduced **no** test failures; their suites are green.
- Worker-written docs/evals (`brain-adapter.md`, `fresh-window.test.mjs`, day4 docs) pass all
  suites; one semantic doc-drift note in `brain-adapter.md` (§5) and one stale comment (§3b).
- 3 skips are pre-existing environment conditionals (no z-ai SDK).
