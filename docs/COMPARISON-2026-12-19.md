# Competitive comparison — 2026-12-19

Evidence-based comparison of `steroids-ai-harness` (v0.1.4, base commit `247a2c3` plus the
in-scope changes from this pass) against major coding-agent harnesses. This document is an
audit of shipped mechanisms and public documentation on 2026-12-19, **not** a benchmark of
model task performance.

## Verdict up front

1. **Defensible claim today:** Steroids ships an integrated, fail-closed **executed
   done-contract** (a failing check blocks the agent's stop), an **evidence trail** (scores
   capped without parsed proof and real-image validation), **Vega-only gating** (withheld or
   route-less answers never steer; deterministic fallback), read-only **replay**, bounded
   **worker** loops, and a frozen **benchmark seal**. Rivals have hooks, plugins, memory or
   eval tooling, but in the sources inspected none ships that integrated stack.
2. **Not proven — hypothesis only:** "the same model performs better inside Steroids." No
   executed same-model A/B result exists yet. The hypothesis and its measurement protocol are
   below; until measured, no performance advantage is claimed.
3. **Grill verdict:** live Vega (model `vega`, `http://127.0.0.1:8766/v1/systemone`) withheld
   on all four plan questions (`route:"review"`, `abstain:true`). Full record:
   `grill/6-comparison.md` and `grill/6-vega-raw.json`. Leanings (C/B/A/C) changed this
   document as listed under "What the grill changed".

## Method and honesty limits

- **Our row** is scored from code in this repo and executed tests, including
  `evals/superiority.test.mjs` (15 pass / 0 fail on 2026-12-19).
- **Rival rows** are scored from public docs fetched on 2026-12-19 and shallow clones in
  `~/Projects/scout/`. Where an axis was not inspected, the cell is `?` and excluded from
  totals. A `0` means "not found in the sources inspected", not "impossible".
- **Asymmetry is real:** our row is verified by execution; rivals are verified by reading
  docs/code. Totals are therefore *not* a leaderboard. Numbers below are an audit ledger.
- **Score legend:** `2` = shipped and confirmed in cloned code / fetched docs / executed
  tests; `1` = partial or adjacent mechanism (user-built glue, narrow scope); `0` = not found
  in inspected sources; `?` = not inspected. Totals show `sum / max over scored axes`.

## Scored matrix (10 axes)

Axes: **DC** done-contract enforcement · **EV** evidence/visual proof · **DE** decision
engine / abstention gating · **ME** memory · **GO** graph/orchestration · **PH** portability
/hooks · **EA** evaluation harness · **AW** autonomous worker · **OL** offline/local ·
**EX** extensibility.

| Harness | DC | EV | DE | ME | GO | PH | EA | AW | OL | EX | Total (scored axes) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Steroids** (this repo) | 2 | 2 | 2 | 2 | 2 | 2 | 2 | 2 | 2 | 2 | 20/20 (10) |
| Claude Code | 1 | 0 | 0 | ? | 1 | 2 | ? | 1 | 0 | 2 | 7/16 (8) |
| Codex CLI | 0 | 0 | 0 | ? | ? | 2 | ? | 1 | 0 | 2 | 5/14 (7) |
| OpenCode | 1 | ? | 0 | ? | ? | 2 | ? | 1 | ? | 2 | 6/10 (5) |
| Cline | 1 | ? | 0 | ? | ? | 2 | ? | 1 | ? | 2 | 6/10 (5) |
| Aider | 1 | 0 | 0 | ? | ? | 0 | ? | 1 | ? | ? | 2/10 (5) |
| Gemini CLI | 1 | 0 | 0 | ? | ? | 2 | ? | 1 | 0 | ? | 4/12 (6) |
| Letta Code | 1 | 0 | 0 | 2 | ? | 2 | ? | 1 | ? | 2 | 8/14 (7) |
| Goose | 0 | ? | 0 | ? | 2 | ? | ? | ? | ? | 2 | 4/8 (4) |
| OpenHands (Agent Canvas) | 0 | ? | 0 | ? | 2 | 2 | ? | 1 | 1 | 2 | 8/14 (7) |
| Roo Code | — | — | — | — | — | — | — | — | — | — | shut down per README; not scored |
| Continue | — | — | — | — | — | — | — | — | — | — | read-only/unmaintained per README; not scored |
| SWE-agent | ? | ? | ? | ? | ? | ? | ? | ? | ? | ? | not inspected this session |

### Why our row is 2, and what each pin executes

| Axis | Files | Executed evidence |
| --- | --- | --- |
| DC | `harness/done/hook.mjs`, `verify.mjs`, `contract.mjs`, `cli.mjs` | `evals/superiority.test.mjs`: failing check → `block`/`DONE_FAIL`; passing → `DONE_PASS`; locked-contract tamper or deletion → `block`/`DONE_TAMPERED`; deleting `.steroids/state` cannot reset the block count (ledger floor → `ESCALATED`). Also `evals/done-contract.test.mjs`. |
| EV | `harness/evidence.mjs` | `evidenceStatus` rejects fake images (injected validator), stale timestamps, wrong task ids, altered screenshot sizes; `scoreEvidence` caps unproven checks at 80 and missing skills at 85 (below the 90 gate); DeepEval-style metrics take the minimum. Also `evals/evidence-pack-verify.test.mjs`. |
| DE | `harness/core/orchestrator-core.mjs`, `harness/core/laya-core.mjs` | `acceptVegaChoice` rejects route-less, abstained, unbound, review-routed, low-confidence and non-singleton prediction-set answers; `decideNextAction` falls back deterministically on withheld/transport-error answers and never calls Vega for human-needed or budget cases. Also `evals/vega-only.test.mjs`. |
| ME | `harness/core/memory.mjs`, `retrieval.mjs` | `appendGlobalMemory`/`readGlobalMemoryRows` round-trip with project namespace and tags; empty content throws. Also `evals/memory-core.test.mjs`. |
| GO | `harness/core/orchestrator-core.mjs`, `graph-checkpoint` modules, `scripts/work-loop.mjs` | structured evidence packet (numbers/check names only, secrets scrubbed); deterministic action on repeated failure (`change-strategy`) and budget (`escalate-human`); worker caps pinned (`WORK_LOOP_MAX` default 10, `WORK_LOOP_ATTEMPTS` default 3, `verifier_park`). |
| PH | `harness/done/adapters.mjs`, `plugins/opencode/`, `harness/plugins/` | `evals/hook-adapters.test.mjs`, `evals/portability.test.mjs`. |
| EA | `evals/benchmark.mjs`, `benchmark-criteria.json`, `harness-score.mjs` | frozen seal matches and drift aborts (`seal mismatch`); criteria hash pin lives in `evals/benchmark.test.mjs`; `taskFingerprint` binds workdir, policy fields and check timeouts. |
| AW | `scripts/work-loop.mjs`, `scripts/loop-agent*` | `evals/loop-budget.test.mjs`; superiority test pins run budget/attempt defaults and park-on-verification-failure wiring. |
| OL | Node builtins only; local Vega on CPU | all superiority pins run offline with temp homes; `npm run test:deps`; benchmark is scripted by default (`BENCHMARK_LIVE` required for live arms). |
| EX | `harness/plugins/`, `plugins/`, MCP (`steroids-mcp.mjs`), skills | `evals/mcp-core.test.mjs`, `evals/hook-adapters.test.mjs`, `evals/skill-discovery.test.mjs`. |

## Rival evidence notes (fetched 2026-12-19)

- **Claude Code** — hooks reference (`https://code.claude.com/docs/en/hooks.md`) and headless
  docs (`https://code.claude.com/docs/en/headless.md`): rich lifecycle hooks including Stop
  (`stop_hook_active`, `last_assistant_message`, exit 2 blocks), SubagentStop, PreToolUse
  inside subagents, and `mcp__` matchers/handlers for MCP tools. Non-bare `claude -p` runs
  project hooks; only `--bare` skips them. Stop hook can run a user-supplied command and
  block, so DC is `1` (no built-in contract/verifier); PH/EX are `2`; headless Agent SDK
  gives AW `1`; model access is cloud → OL `0`; no abstention/conformal gating found → DE
  `0`; no evidence pack found → EV `0`. Subagent lifecycle → GO `1`.
- **Codex CLI** — README and config docs
  (`https://raw.githubusercontent.com/openai/codex/main/docs/config.md`,
  `https://developers.openai.com/codex/hooks`): full lifecycle hooks plus managed hooks /
  trust review, but docs describe tool hooks as "a useful guardrail, not a complete
  enforcement boundary" → DC `0`, PH `2`, EX `2`; headless mode → AW `1`; cloud models → OL
  `0`; no abstention gating → DE `0`; no evidence pack → EV `0`.
- **OpenCode** — README (`https://raw.githubusercontent.com/sst/opencode/dev/README.md`) and
  plugin docs (`https://opencode.ai/docs/plugins/`): plugin system loaded from config and
  `.opencode/plugins/`, with agent lifecycle events (e.g. `session.idle`, used by our
  OpenCode adapter) → PH `2`, EX `2`; plugin can gate completion but no built-in contract →
  DC `1`; headless/server use → AW `1`; no abstention gating found → DE `0`. Clone:
  `sst/opencode` @ `7c5fb0e` (MIT) in `~/Projects/scout/opencode`.
- **Cline** — README (`https://raw.githubusercontent.com/cline/cline/main/README.md`), hooks
  page (`https://docs.cline.bot/features/hooks` → SDK Plugins), and cloned
  `.clinerules/hooks/README.md` (global `~/Documents/Cline/Hooks/` and workspace
  `.clinerules/hooks/`, e.g. `TaskStart`; hooks must be executable) → PH `2`, EX `2`, DC `1`;
  README advertises CLI interactive/headless for CI/CD → AW `1`; no abstention gating found
  → DE `0`. Clone: `cline/cline` @ `9989d14` (Apache-2.0) in `~/Projects/scout/cline`.
- **Aider** — README (`https://raw.githubusercontent.com/Aider-AI/aider/main/README.md`):
  terminal pair programmer, auto lint/test and git commits; no stop-hook/contract mechanism
  found → DC `1` (adjacent auto-fix loop), PH `0`, DE `0`, EV `0`; CLI scripting → AW `1`.
  Clone: `Aider-AI/aider` @ `5dc9490` (Apache-2.0) in `~/Projects/scout/aider`.
- **Gemini CLI** — README and hooks docs
  (`https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/hooks/index.md`):
  hooks run synchronously in the agent loop (BeforeAgent/AfterAgent, exit 2 blocks) → PH
  `2`, DC `1`; README states enterprise Code Assist licensing only with no free tier/Google
  AI plans → OL `0`; CLI agent loop → AW `1`; no abstention gating → DE `0`, no evidence
  pack → EV `0`.
- **Letta Code** — hooks docs (`https://docs.letta.com/letta-code/hooks`): hooks deprecated
  in favor of Mods, legacy Stop exit-2 block still documented → PH `2`, DC `1`; stateful
  agents / MemFS / shared memory → ME `2`; skills/Mods/tools → EX `2`; headless mode → AW
  `1`; no abstention gating found → DE `0`; no evidence pack found → EV `0`.
- **Goose** — README (`https://raw.githubusercontent.com/block/goose/main/README.md`): now
  oi-kit + goose, state machines/recipes, ACP, 85+ providers → GO `2`, EX `2`; no done
  contract or abstention gating found → DC `0`, DE `0`. The retry clone into
  `~/Projects/scout/goose` did not check out cleanly, so no code-level claims are made.
- **Roo Code** — README (`https://raw.githubusercontent.com/RooCodeInc/Roo-Code/main/README.md`)
  announces the extension's shutdown; not scored as an active rival.
- **Continue** — README (`https://raw.githubusercontent.com/continuedev/continue/main/README.md`):
  repository is read-only and no longer actively maintained; final 2.0.0 release; not scored.
- **OpenHands (Agent Canvas)** — README
  (`https://raw.githubusercontent.com/All-Hands-AI/OpenHands/main/README.md`): self-hosted
  developer control center running OpenHands, Claude Code, Codex, Gemini, Pi, OpenCode or
  any ACP-compatible agent across backends → GO `2`, PH `2`, EX `2`, AW `1`, OL `1`; the
  platform itself does not ship a done-contract or abstention gate that was found → DC `0`,
  DE `0`.
- **SWE-agent** — listed for completeness; its repo was not inspected in this pass, so every
  cell is `?`.

## What we can prove today (executed)

- `node --test evals/superiority.test.mjs` → **15 pass / 0 fail** (offline, temp dirs only).
- The pins show: false "done" refused under failing checks, tamper and deletion; state
  deletion cannot reset the block count; weak checks are flagged; evidence scores below the
  90 gate without proof; locked policy fields are part of the task fingerprint; Vega-only
  gating rejects withheld/route-less answers; deterministic fallback never reports "done";
  evidence packets scrub secrets; screenshot proof requires a decodable image; memory
  round-trips and rejects empty content; replay is ordered and read-only; worker defaults
  are bounded with park-on-failure; the benchmark seal aborts on drift.

## What the grill changed (Vega withheld on all four)

Recorded in `grill/6-comparison.md` (full fields in `grill/6-vega-raw.json`):

| Question | Vega leaning | confidence (answer / internal) | route | abstain | prediction_set | What changed |
| --- | --- | --- | --- | --- | --- | --- |
| Strongest proof | C | 0.580794 / 0.1881 | review | true | ["C"] | Lead with evidence pack + replay; performance claim demoted to hypothesis. |
| Dishonest/missing claim | B | 0.335088 / 0.0325 | review | true | ["B","C"] | Same-model gain marked unproven; "Vega-only" limited to the gated path and its fallbacks named. |
| Clone/adapt first | A | 0.427561 / 0.1433 | review | true | ["A","D"] | Small clone set (OpenCode/Cline/Aider), docs-only for closed products. |
| When Vega rejects | C | 0.387303 / 0.0375 | review | true | ["C"] | Fail-closed pins prioritized (tamper, missing state, transport error, low confidence). |

Vega certified none of the plan: all four calls routed to review and abstained, so the
leanings are review notes, not decisions.

## Hypothesis to measure (not a claim)

**Hypothesis:** for the same model snapshot, task set and machine, the Steroids loop
produces a higher executed task-pass rate and a lower false-done rate than a bare
single-agent baseline.

**Protocol (to pre-register before any claim):**

1. Fix a model snapshot and decoding settings; record them in the run manifest (the
   benchmark seal currently freezes tasks/executor only).
2. Use the frozen task set from `evals/benchmark-criteria.json` (or a new dated
   pre-registration); abort on seal drift.
3. Two arms, same model, same tasks, same run budget: **bare** (no Stop hook, no loop) vs
   **steroids** (`done loop` with the same contract).
4. Record per task: executed-check pass, false-done (claimed done but checks failed),
   attempts, checks executed, wall time/tokens, escalations to human. n ≥ 3 repeats.
5. Compare with a pre-registered statistic; publish raw rows in the ledger. Until then the
   only claim is the deterministic mechanism list above.

External grounding to consider later: SWE-bench / terminal-bench style task sets (not
cloned or claimed in this pass).

## Ranked gaps

1. **No same-model A/B measurement yet.** This is the top gap and the reason the
   performance claim is only a hypothesis. Build the sealed two-arm harness and pre-register
   thresholds; Vega's Q2/Q4 leanings both point here.
2. **Most rival cells are `?`.** Score only what was inspected. Next pass should pin
   commit hashes and verify axes in the three cloned repos (OpenCode, Cline, Aider) and
   fetch the remaining docs for axes marked `?`.
3. **Reproducibility pins don't cover model, decoding, OS or Node version.** Benchmark seal
   covers tasks and executor only; add a run manifest before comparing runs across time.
4. **Adapter portability is only tested for current adapters.** Verify Codex/Gemini/Letta
   Mods hook surfaces against real code/docs before claiming portability beyond the tested
   adapters.
5. **Visual evidence needs Python + Pillow for real image decoding** (`imageProofOf`); tests
   inject a validator to stay hermetic. Document the dependency and the fail-closed
   behavior when it is missing.

## Clone / adapt list

Reference clones are read-only evidence; no code was copied into the harness. Attribution
and licenses follow the upstream repos.

| Repo | Local path | Commit | License | Use |
| --- | --- | --- | --- | --- |
| `sst/opencode` | `~/Projects/scout/opencode` | `7c5fb0e` | MIT | Plugin/event surface we adapt to; verify PH/EX claims |
| `cline/cline` | `~/Projects/scout/cline` | `9989d14` | Apache-2.0 | `.clinerules/hooks` and SDK plugin surface |
| `Aider-AI/aider` | `~/Projects/scout/aider` | `5dc9490` | Apache-2.0 | Auto lint/test/commit loop as adjacent baseline |
| `aaif-goose/goose` | `~/Projects/scout/goose` | — (clone did not check out; retry) | Apache-2.0 (per upstream) | State machine/ACP facts; docs-only for now |

Also present locally from earlier scouting but not re-verified in this pass:
`~/Projects/scout/letta`, `~/Projects/scout/langgraph`.

## Sources (fetched 2026-12-19)

- Claude Code hooks: https://code.claude.com/docs/en/hooks.md
- Claude Code headless: https://code.claude.com/docs/en/headless.md
- Codex README: https://raw.githubusercontent.com/openai/codex/main/README.md
- Codex config: https://raw.githubusercontent.com/openai/codex/main/docs/config.md
- Codex hooks: https://developers.openai.com/codex/hooks
- OpenCode README: https://raw.githubusercontent.com/sst/opencode/dev/README.md
- OpenCode plugins: https://opencode.ai/docs/plugins/
- Cline README: https://raw.githubusercontent.com/cline/cline/main/README.md
- Cline hooks page: https://docs.cline.bot/features/hooks
- Aider README: https://raw.githubusercontent.com/Aider-AI/aider/main/README.md
- Gemini CLI hooks: https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/hooks/index.md
- Letta Code hooks: https://docs.letta.com/letta-code/hooks
- Goose README: https://raw.githubusercontent.com/block/goose/main/README.md
- Roo Code README: https://raw.githubusercontent.com/RooCodeInc/Roo-Code/main/README.md
- Continue README: https://raw.githubusercontent.com/continuedev/continue/main/README.md
- OpenHands README: https://raw.githubusercontent.com/All-Hands-AI/OpenHands/main/README.md

## Files changed in this pass

- `COMPETITORS.md` — corrected three stale Claude Code hook claims (hooks fire in
  subagents, `mcp__` matchers can block MCP tools, non-bare `-p` runs project hooks) and
  fixed the ledger/lock location wording; added a dated audit note.
- `docs/COMPARISON-2026-12-19.md` — this document.
- `evals/superiority.test.mjs` — new hermetic superiority pins (15 tests).
- `grill/6-comparison.md`, `grill/6-vega-raw.json`, `grill/ask-vega.mjs` — live Vega grill
  record (outside the repo working tree, in `~/Work/grill/`).
