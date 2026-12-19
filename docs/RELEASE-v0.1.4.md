# Steroids AI Harness v0.1.4 — release notes

Version `0.1.4` (`VERSION` and `package.json` agree). Baseline commit `247a2c3`
plus the current uncommitted v0.1.4 dev wave; pending items are named explicitly
and are not claimed as shipped.

**One-line position:** a verification-first coding-agent harness — an agent
cannot say "done" until independent, executed checks pass (contract + verify +
gate + evidence). This release does **not** claim Steroids is "the smartest
harness" or that the same model beats other harnesses; see
[What is not claimed](#what-is-not-claimed).

## Shipped highlights

Each item exists in the tree and has a test; partial items name the missing
piece in [ROADMAP.md](../ROADMAP.md).

- **Done contracts:** contract schema 2 with in-memory migration (D7) and
  `done verify --changed-since <ref>` (D8) — `evals/contract-v014.test.mjs`;
  per-check `artifacts` on failure (D6); hook adapters for Claude Code /
  OpenCode / Codex / Gemini CLI / Aider via `done hook --cli` (D10);
  per-contract tool allowlist (S2); `init-all` monorepo contracts (X6);
  `done loop` wall-clock + declared-cost budget guards (L2 partial).
- **Evidence:** visual-diff check type `type: "visual"` with baseline and
  threshold (E5), element-tree snapshots on browser failures (E3), read-only
  `evidence pack --json` sha256 manifest (E1 partial).
- **Memory: ** durable file-backed memory and cross-project
  `~/.steroids/memory.jsonl` (`memory-recall.mjs --global` / `--record`, M3),
  budget-aware retrieval (M5 partial), gold-set scorer + `--gold` CLI
  (M6 partial), near-duplicate consolidation (M1), lesson strength/expiry (M2)
  — see [memory-tools.md](memory-tools.md).
- **Vega decisions:** Vega-only gating — every decision request sends
  `model: "vega"`, health must report `vega` loaded, classic/stand-in answers
  are rejected; dual-engine verdict shape; per-choice probabilities for all
  options (LA5), real-vs-stand-in agreement in `doctor --json` (LA4), vision
  cache keyed by content sha256 (LA7), browser decision head (LA9) — audit in
  [vega-gating-audit.md](vega-gating-audit.md).
- **Graph orchestration:** node contracts with retry/backoff/fallback
  (G1/G3), checkpoint compaction (G5), human approval node (G4 partial).
- **Eval:** score-regression fixtures with >1-point drift gate (V2), rubric
  versioning (V3), cheap-first judging (V5), red-team corpora (Z2), self-eval
  block-accuracy/delta (Z1 partial), benchmark harness + measured table in
  [BENCHMARKS.md](../BENCHMARKS.md) (P6).
- **CLI/ops:** read-only `replay <id>` (Z4), `audit` battery, `watch --once`
  (X3 partial, [watch-mode.md](watch-mode.md)), denylist indirection corpus
  tests (S5), gate-cache fingerprint binding + 15-min TTL + future-timestamp
  rejection (M4 partial).
- **Docs:** truth-checked [README](../README.md),
  [ROADMAP](../ROADMAP.md), [CHANGELOG](../CHANGELOG.md),
  [INSTALL](../INSTALL.md), [reference](reference.md),
  [guides](guides.md); new `evals/docs-coverage.test.mjs` (Z3 partial).
- **Comparison:** evidence-based 10-axis matrix vs 12 harnesses (`docs/COMPARISON-2026-12-19.md`), updated rival ledger (`COMPETITORS.md`), and executable fail-closed pins (`evals/superiority.test.mjs`, 15 tests).
- **Steroids bridge:** `steroids bridge [--json] [--include-secrets] [--root <path>]`
  is a read-only connector — derives the provider/model env map Steroids uses,
  emits a machine-checkable plan to register `steroids-mcp.mjs`, redacts secrets
  unless `--include-secrets`, writes nothing, and exits 0 only when both
  directions are ready and the server is registered — `evals/steroids-bridge.test.mjs`
  (18/18 pass); see [steroids-bridge.md](steroids-bridge.md).
- **Scout inventory:** [SCOUT-2026-12-19.md](SCOUT-2026-12-19.md) records the
  join/adapt source inventory and the live Vega verdict for the v0.1.4 wave;
  [scout-actions.json](scout-actions.json) is the machine-readable action list
  `{id,title,target,source,priority,effort,kind}`. The evidence-based
  comparison matrix is [COMPARISON-2026-12-19.md](COMPARISON-2026-12-19.md)
  (12 harnesses, 10 axes, verification status per cell) with updated
  [COMPETITORS.md](../COMPETITORS.md); claims that lack executed evidence are
  marked hypotheses, never results.

## Verification

Run from the repo root:

```bash
node --test evals/docs.test.mjs evals/docs-coverage.test.mjs
npm run test:deps
node harness/run.mjs done verify    # must print DONE_PASS
```

Numbers are quoted with skips, never as an unqualified "all green":

- Baseline v0.1.4 full suite (`node --test evals/*.test.mjs` at commit
  `247a2c3`): **695 tests, 689 pass, 0 fail, 6 skipped** (browser/Playwright,
  CLM venv, z-ai SDK, live ensemble arm skip when their optional dependency is
  absent — they never fake a pass).
- Current working tree adds new-wave test files; targeted run
  (`evals/contract-v014.test.mjs evals/memory-tools.test.mjs
  evals/steroids-bridge.test.mjs evals/vega-only.test.mjs`): **47 tests,
  47 pass, 0 fail** (includes `evals/steroids-bridge.test.mjs` 18/18).
  `node harness/run.mjs steroids bridge` is read-only/redacted and reports
  exit 1 when `~/.steroids/cli/config.json` is absent — an honest missing-config
  result, not a crash.
- This docs wave: `node --test evals/docs.test.mjs evals/docs-coverage.test.mjs`
  → **9 tests, 9 pass, 0 fail** (4 existing link/command guards + 5 coverage
  guards); `npm run test:deps` → **8 tests, 8 pass, 0 fail**;
  `node harness/run.mjs done verify` → `DONE_PASS`.

## What is not claimed

- **No "smartest harness" claim.** No head-to-head benchmark against other
  harnesses is run, and none is asserted here.
- **No controlled same-model A/B.** The published pilot
  ([pilot-results-2026-12-14.md](pilot-results-2026-12-14.md)) shows the
  completion loop makes a *scripted weak executor* go from 0/6 to 6/6 with 0
  false-done. The one real-model arm run
  ([pilot-results-2026-12-15-real-model-arm.md](pilot-results-2026-12-15-real-model-arm.md))
  was **invalid as a capability measurement**: every model call hit the 240 s
  client timeout under upstream 429s. Real-LLM uplift, and "beats a smart
  model alone", remain unmeasured.
- **No full-coverage claim for ROADMAP.** `[x]` = feature exists and has a
  test; `[~]` = partial with the missing piece named; `[ ]` = open.

## Honest comparison — where Steroids is not the answer

Adapted from [COMPETITORS.md](../COMPETITORS.md) (live landscape study) and
the reference docs read for this release:

- **Interactive agent breadth:** Claude Code, Codex, OpenCode, Cline and Aider
  are full interactive coding agents with rich UIs, multi-provider support,
  editor integration and large plugin ecosystems. Steroids is not an editor or
  chat UI and does not try to replace them — it wraps any agent (including
  those) with a done-contract, Stop hook or `done loop`.
- **Hook richness:** Claude Code's hook protocol already covers subagent and
  MCP tool boundaries. Steroids' contribution is the *outcome* gate (executed
  checks + evidence + tamper-proof lock), not a claim to have invented hooks;
  hook adapters exist so the same outcome gate follows other CLIs.
- **Offline eval platforms:** LangSmith/Braintrust-style platforms score
  trajectories offline; Steroids blocks finishing *in-loop*. If you only need
  offline experiment tracking, those platforms are the better fit.
- **Graph/memory/tooling building blocks:** the graph engine, 4-layer memory
  and progressive tool discovery follow patterns from LangGraph, Mem0/A-MEM,
  MCP and DeepEval; for production multi-agent orchestration those ecosystems
  are deeper.
- **Where Steroids fits:** a project already has a coding agent and wants
  "done" to mean independently executed checks (including real browser/HTTP/
  JSON/visual evidence), enforced before the agent stops.

## Clone / adapt attribution

Docs structure and positioning were adapted from existing OSS harness docs
(shallow sparse clones under the owner's `~/Projects/scout/`, read-only, no
code vendored, zero new dependencies; no text or competitor claims copied).
The wider join/adapt inventory and Vega verdict are in
[SCOUT-2026-12-19.md](SCOUT-2026-12-19.md) and
[scout-actions.json](scout-actions.json):

| Repository | Commit | License | Adapted |
|---|---|---|---|
| [sst/opencode](https://github.com/sst/opencode) | `7c5fb0e` | MIT | README layout: one-line value prop, install, command map, docs pointers |
| [cline/cline](https://github.com/cline/cline) | `9989d14` | Apache-2.0 | README structure: feature highlights + honest limits/extensibility |
| [Aider-AI/aider](https://github.com/Aider-AI/aider) | `5dc9490` | Apache-2.0 | Separate measured numbers from unreleased/planned claims |
| [letta-ai/letta](https://github.com/letta-ai/letta) | `8816d3a` | Apache-2.0 | Positioning: name the category and what the agent persists (also `letta-code` `c6a522a6e` from CHANGELOG) |
| [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph) | `a17c5dc` | MIT | Docs split (concept vs reference) and "what this is not" honesty section |

Patterns already cited elsewhere in this repo (Mem0/A-MEM memory, MCP tools,
DeepEval/ABC evaluation, LangGraph graph engine) remain credited in
[README.md](../README.md#the-full-harness-v002-layer--still-shipped).

## Workflow grill gate

Release claims pass a live decision-engine review first: POST questions to
`http://127.0.0.1:8766/v1/systemone` with `"model": "vega"` (same shape as
`askChoice`: `state.new_message.text` + `questions.<id>`
`{type:"choice", instructions, criteria:{A..D}}`), record every question,
Vega's choice/probabilities/confidence/route/abstain/prediction_set and the
human response, and keep only edits that survive the grill.

For v0.1.4 (`~/Work/grill/8-release-docs.md`, live Vega on 2026-12-19):

- Q1 positioning → **B** (P=0.656, auto): claim only measured lift (completion
  loop evidence), label the rest goals.
- Q2 dishonest claim → **C** (P=0.552, **abstain**, set `{C,D}`): recorded as
  abstention; response quotes exact counts **with** the 6 skips and avoids any
  uncontrolled same-model-uplift claim.
- Q3 missing sections → **A** (P=0.992): clone/adapt attribution table, honest
  comparison, workflow grill gate (this document).
- Q4 clone sources → **A** (P=0.386, **abstain/unbound**, set `{A}`): read and
  cited OpenCode, Cline, Aider, Letta, LangGraph structure.
- Q5 rejection risk → **A** (P=0.982): any claim not backed by a test/run log,
  ROADMAP flips without code+tests, promised-but-missing features, absolute
  local paths in published docs — all pinned by the docs checks.
