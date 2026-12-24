# ROADMAP — v0.1.4 baseline and the current wave

**Baseline:** v0.1.4 (2026-12-23, commit `82fc73a`, locked contract `DONE_PASS`,
`npm test` 1017 tests / 1012 pass / 0 fail / 5 skipped, `npm run lint` clean).

The v0.1.2 backlog was carried forward without a status pass — this file is the
reconciled v0.1.4 view. Items marked `[x]` are verified present in the v0.1.4
tree (module/CLI/test evidence), `[~]` means partial or **in flight in the
current agent wave**, `[ ]` is open and queued for the next wave.

**Where this repo is now:** the done-contract, queue/worker, MCP join, memory
and RAG modules, model-format parsers, executor/tripwire/protocol modules and
the zero-dependency toolkit CLI are wired and green under the locked contract
(`node harness/run.mjs done verify`). The backlog below is what remains beyond
that baseline.

**Dogfood rule:** work ON the harness USING the harness. Changes land only when
`node harness/run.mjs done verify` prints `DONE_PASS` against the locked
contract in `steroids.contract.json` (version, zero-dep rule, toolkit CLI, full
`evals/*.test.mjs` suite).

Status legend: `[ ]` open · `[x]` shipped · `[~]` partial / in flight.

## Current wave — agents running now (v0.1.4 backlog, 8 disjoint workstreams)

| # | Workstream | ROADMAP items | Scope (files) |
|---|------------|---------------|---------------|
| 1 | Done-contract | D6, D7, D8, D9, D10, E5, E6, E7 | `harness/done/{verify,contract,hook}.mjs`, done tests (includes replacing WAVE-8 PINS-PLANNED tests with real-module tests) |
| 2 | Done loop | L1–L7 | `harness/done/cli.mjs`, `harness/probe.mjs`, loop tests |
| 3 | Evidence / browser / vision | E1–E4, E8, LA7, LA8, LA9 | `harness/evidence.mjs`, `harness/browser-agent.mjs`, `harness/core/vision-core.mjs` |
| 4 | Memory / lessons / gate | M1–M6, LA6, B8 | `harness/core/{memory,consolidation,retrieval,rules-core,gate-core}.mjs`, `harness/lessons.mjs`, `harness/gate-cache.mjs`, `memory-recall.mjs`, `plugins/laya-advisor.js` |
| 5 | Graph orchestration | G1, G3, G4, G5, B6 | `harness/core/{graph-engine,checkpoint,resume,human-in-loop}.mjs`, graph tests |
| 6 | Eval / scoring | V1–V6, G6, B7 | `evals/{harness-score,harness-eval,code-evaluators,llm-judge,agent-judge,abc-checklist}.mjs` |
| 7 | MCP / tools / doctor | S1–S5, R8, B3, B10, LA4 | `harness/core/{server-registry,mcp-client,tool-discovery,laya-ab}.mjs`, `harness/denylist.mjs`, `harness/doctor.mjs`, `harness/plugins/context-hygiene.js` |
| 8 | Vega core | LA5, LA10 | `harness/core/laya-core.mjs`, `laya-local-gateway.mjs`, `laya-rate.mjs`, `laya-server.mjs` |

Director owns integration after the wave: `harness/run.mjs` CLI wiring, shared
`package.json`, `docs/`, `CHANGELOG.md`, `ROADMAP.md` check-offs, full
`npm run lint` + `npm test` + `done verify`.

**Next wave (queued after integration):** R2, R3, R6, R9, R10; X3–X7; P1, P2,
P4, P5, P6; Z1, Z3, Z4, Z5; B1, B2, B9; remaining partials (R4, Z2 known-gap
corpus). See "Next-up" at the bottom.

---

## 1. Done-contract — enforcement layer (`harness/done/`)

- [x] D6. Per-check `artifacts` — a failing check can name files the agent must read next (plumbs into renderFailure) · M · H — shipped: `artifactsOf` + validation in `contract.mjs`, artifact plumbing in `verify.mjs`/`hook.mjs`; `evals/artifacts.test.mjs` now tests the real module
- [x] D7. Contract schema versioning (`schema: 2`) with migration on load, so old contracts keep working · M · M — shipped: `SCHEMA_VERSION=2`, `migrateContract`, future-schema rejection, lock pins raw file; `evals/done-schema.test.mjs`
- [x] D8. `done verify --changed-since <ref>` — shipped: `cli.mjs` forwards `--changed-since`; `verifyContract`/`checkInputs`/`.steroids/verify-cache.json`; `evals/done-changed-since.test.mjs`
- [x] D9. Windows path handling in `done install` + hook spawn (CONTRIBUTING good-first-issue) · M · M — shipped: `hookCommand`/`shellQuote(win32)` wired into `done install`; `evals/hook-adapters.test.mjs`
- [x] D10. Hook adapter for OpenCode's stop/finish event and Gemini CLI / Aider / Codex CLI (`hook.mjs decideStop` already CLI-agnostic; adapters make it native — wave replaces the inline-copy `hook-adapters.test.mjs`) · M · H — shipped: `detectCli`/`normalizeHookPayload` for OpenCode/Gemini/Aider/Codex/Cline/Claude; `evals/hook-adapters.test.mjs` tests real modules
- [x] D11. `done explain` — print why the last block happened, from `ledger.jsonl` (last 5 verdicts, first failure, repeats) · S · M — shipped: `harness/done/explain.mjs`, tests in `evals/done-contract.test.mjs`
- [x] D12. `done status` on ESCALATED prints still-failing checks, last-verified time, and the smallest human step (verify / reset) · S · M

## 2. `done loop` — driving hook-less agents (`harness/done/cli.mjs loop`)

- [x] L1. Parallel loop lanes: run N agent variants on the same contract, first to DONE_PASS wins (uses `probe.mjs` TAP scoring) · L · H — shipped: `harness/done/loop-lanes.mjs`, CLI `--lanes N`; first DONE_PASS aborts other lanes, else probe TAP score picks best; `evals/loop-lanes.test.mjs`
- [x] L2. Loop budget guard: max wall-clock + max cost lines parsed from agent output, not just attempt count · S · M — shipped: cost-line parsing in `loop-core.mjs` + wall/cost guards in `loop-runner.mjs`; `--max-wall-s`/`--max-cost`; `evals/loop-budget.test.mjs`
- [x] L3. Stream agent stdout live instead of buffering to the attempt log (`--verbose`) · S · M — shipped: `--verbose` tees agent stdout/stderr live in `loop-runner.mjs`; `evals/loop-runner.test.mjs`
- [x] L4. `--resume` from the last attempt after a crash (reads `.steroids/ledger.jsonl` attempt counter) · S · M — shipped: `--resume` reads `.steroids/ledger.jsonl` attempt/cost and continues at next attempt; `evals/loop-core.test.mjs` + `loop-cli.test.mjs`
- [x] L5. Failure-context injection limits: truncate huge tails, dedupe repeated failures before re-prompting · S · M — shipped: `truncateFeedback`/`dedupeFailureBlocks`/`createFeedbackLimiter`; `evals/loop-core.test.mjs`
- [x] L6. Loop checkpoints: after each attempt snapshot the worktree (git stash-style) so a bad attempt can be rolled back · M · H — shipped: per-attempt worktree snapshots under `.steroids/loop/checkpoints/`, `--rollback [n]`, `--no-checkpoints`; `evals/loop-checkpoint.test.mjs`
- [x] L7. Agent adapters: a tiny `--agent opencode` / `--agent claude -p` preset map so loop works with real CLIs out of the box · M · H — shipped: `harness/done/loop-adapters.mjs` presets `opencode` / `claude -p`; `evals/loop-adapters.test.mjs`

## 3. Vega — decision + vision layer (decision engine `vega` served by `laya-serve`; mechanics: `laya-core.mjs`, `vision-core.mjs`, `laya-local-gateway.mjs`, `laya-rate.mjs`)

- [x] LA1. Local stand-in gateway: same `/v1/chat/completions` + `/v1/systemone` wire contracts, z-ai-backed, port-takeover semantics (real model wins 8766) · S · H
- [x] LA2. Gateway evals: protocol always; real-model tests skip, never fake, without the SDK (`evals/laya-gateway.test.mjs`) · S · H
- [x] LA3. `setup-laya-upstream.sh` — clone & connect the REAL model (see §9 R1) · M · H
- [x] LA4. Real-vs-stand-in A/B: run askLaya/askChoice against both backends on a recorded session, diff choices, report agreement rate in `doctor --json` · M · H — shipped: `harness/doctor.mjs` imports `probeLayaAb` (`harness/core/laya-ab.mjs`) and emits `laya_ab`
- [x] LA5. Confidence honesty upgrade: gateway returns per-choice scores for ALL options (model ranks A–D), not just the winner's self-report · M · M — shipped: `laya-local-gateway.mjs` `parseSystemoneReply` emits all-option `scores`/`probabilities` (`scores_source: "model-ranked-all-options"`), legacy single-choice replies still parse; tests in `evals/laya-gateway.test.mjs`
- [x] LA6. `laya-advisor` plugin: record advice-vs-outcome pairs into `.laya-checkins.jsonl` and mine them into lessons (`lessons.mjs`) · M · H — shipped: `laya-advisor.js` records advice-vs-outcome pairs (`buildAdviceOutcome`/`recordAdviceOutcome`) and `lessons.mjs` mines them (`mineAdviceOutcomes`, `mineCheckinLessons`, `buildLessons({checkins})`), wired into `harness/run.mjs`; `evals/lessons-strength.test.mjs`
- [x] LA7. Vision caching across runs keyed by file content hash (sha256, not mtime) so CI reruns don't re-caption · S · M — shipped: `contentKey()` + `evals/vision-cache-key.test.mjs`
- [x] LA8. Vision provider 4: z-ai SDK direct (in-process) before Pillow fallback — shipped: vision chain `ollama → dsweb → z-ai SDK direct → Pillow` in `vision-core.mjs` (`resolveZaiSdk`, `zaiAvailability`); `evals/vision-zai.test.mjs`
- [x] LA9. Browser decision head: askChoice probabilities drive multi-candidate actions (try top-2 when confidence < 0.6) · M · H — shipped: `browser-agent.mjs` tries top-2 probability-ranked candidates when confidence < 0.6 and records fallback; `evals/browser-trace.test.mjs`
- [x] LA10. Rating authority: executed checks + gate decide done (vega-gated); `laya-rate` TAP score bands (0-59 / 60-79 / 80+) mapped to advisory text that `gate` actually prints · S · M — shipped: `SCORE_BANDS`/`scoreBand`/`scoreAdvisory`/`ratingDecision` in `laya-rate.mjs`, advisory wired into `harness/run.mjs` gate/status; `evals/laya-rating-bands.test.mjs`

## 4. Evidence & browser (`evidence.mjs`, `browser-agent.mjs`, `vision-core.mjs`)

- [x] E1. Evidence pack export: one `evidence-bundle.zip` (screenshots + JSON + sha256 manifest) per verify run · S · M — shipped: zero-dep ZIP writer + `bundleVerifyEvidence` in `harness/evidence.mjs`, wired into `done verify`; writes `.steroids/evidence/evidence-bundle.zip`; `evals/evidence-bundle.test.mjs`
- [x] E2. Video evidence: record the browser session during web checks (playwright video) for flaky-page debugging · M · M — shipped: browser video via `openWebEvidencePage` (`recordVideo`, graceful fallback, kept only on failure), wired into web checks; `evals/browser-evidence.test.mjs`
- [x] E3. Element-tree snapshot for browser checks so failures name the exact missing selector state · S · M — shipped: element-tree snapshot + `describeMissingSelector` used by failing web checks, tree file kept in evidence; `evals/browser-evidence.test.mjs`
- [x] E4. HAR capture on failing web checks (network panel in the evidence) · M · M — shipped: HAR 1.2 capture (`createHarCapture`/`startHarCapture`) kept on failing web checks, wired into `openWebEvidencePage`; `evals/browser-evidence.test.mjs`
- [x] E5. Visual-diff check type: `type: "visual", baseline: "evidence/baseline.png"` — parity score with threshold, current baseline auto-saved (`visual-compare.mjs` exists) · M · H — shipped: threshold 0–100, baseline auto-save, `visual-compare.mjs` scoring with byte-equality fallback, unverifiable without browser; `evals/done-visual.test.mjs`
- [x] E6. Multi-page crawl assert: `paths: ["/", "/checkout", "/404-page"]` in one web check · S · M — shipped: `paths`/`assert.paths` validation + per-page asserts/screenshots; `evals/done-web-checks.test.mjs`
- [x] E7. Cookie/auth support in web + http checks (`auth: { "storage_state": "..." }`) · M · M — shipped: Playwright `storageState` for web/visual, `cookieHeaderFor` for http, missing/broken state fails loudly; `evals/done-web-checks.test.mjs`
- [x] E8. `browser-agent.mjs` autonomous goal run → produce a machine-checkable trace the contract can assert on · L · H — shipped: `runBrowserGoal` emits `steroids.browser-trace.v1`, `verifyBrowserTrace`, CLI `--trace`/`--verify-trace`; `evals/browser-trace.test.mjs`

## 5. Memory, lessons, gate (`core/memory.mjs`, `lessons.mjs`, `gate-cache.mjs`, `core/retrieval.mjs`)

- [x] M1. Memory decay + dedupe: consolidate() merges near-duplicate entries instead of appending forever · M · M — shipped: near-duplicate/UPDATE/conflict merge in `core/memory.mjs` + `consolidation.mjs`, recency decay via `scoreMemoryImportance`; `evals/lessons-strength.test.mjs`
- [x] M2. Lesson strength scores: lessons that keep predicting failures get promoted; stale ones expire (3-strikes for rules too) · M · H — shipped: `scoreLessonStrength`/`isLessonExpired`/`expireLessons`, 3-strike promotion + stale expiry in `lessons.mjs`; `evals/lessons-strength.test.mjs`
- [x] M3. Cross-project recall: `memory-recall.mjs --global` reads `~/.steroids/memory.jsonl` with per-project namespacing · S · M — already shipped in v0.1.4 baseline, verified: `memory-recall.mjs --global` + `globalMemoryPath`/`readGlobalMemoryRows`/`appendGlobalMemory`; `evals/memory-tools.test.mjs`
- [x] M4. Gate cache integrity: sign `vm-loop-status.json` with HMAC so a forged "green" is detectable (`vm-lessons.mjs`) · S · M — shipped: `signGateCache`/`verifyGateCache`/`writeSignedGateCache` in `vm-lessons.mjs`, `vm-gate-status.mjs` writes signed cache, `gate-cache.mjs` fails closed on unsigned/forged; `evals/gate-cache-integrity.test.mjs`
- [x] M5. `context` command budget: `--max-tokens` packs rules+lessons+gate to a token budget (rules-core) · M · M — shipped: `estimateTokens`/`packContextBudget`/`packContext` in `core/rules-core.mjs` wired into `context --max-tokens` in `run.mjs`; `evals/context-budget.test.mjs`
- [x] M6. Retrieval eval: gold set of (query → expected memory) pairs, scored in `evals/` like the rest · M · M — already shipped in v0.1.4 baseline, verified: `scoreRetrievalGold` in `core/retrieval.mjs`, `memory-recall.mjs --gold`, gold set in `evals/memory-retrieval.test.mjs`
- [x] B8. `gate` prints the exact stale-cache age when it fails closed (15-min TTL) · S · M — shipped: `staleCacheAge`/`describeStaleCache` in `core/gate-core.mjs`; wired into `gate`/`status` fail-closed output; `evals/gate-cache-integrity.test.mjs`

## 6. Graph orchestration (`core/graph-engine.mjs`, `core/checkpoint.mjs`, `core/resume.mjs`)

- [x] G1. Graph node = mini-contract: each node carries its own checks; `graph step` refuses to advance on DONE_FAIL · M · H — shipped: `graph-checks.mjs` + `graph-engine.mjs` node-level mini-contract checks via `verifyContract`; `graph step` refuses to advance on DONE_FAIL (throws before checkpointing); `evals/graph-orchestration.test.mjs`
- [x] G2. Dag visualization: `graph plan --dot` prints Graphviz DOT for the plan · S · M — shipped; `--dot` is a valueless flag and no longer swallows the next step
- [x] G3. Retry policy per node (attempts, backoff, fallback node) instead of one global rule · M · M — shipped: per-node retry policy (`attempts`/`maxRetries`/`backoffMs`/exponential `factor`/`fallback`) in `graph-engine.mjs`; `evals/graph-orchestration.test.mjs`
- [x] G4. Human-in-loop gates as node type: `type: "human"` pauses the run and writes the question file (`core/human-in-loop.mjs`) · M · M — shipped: `type: "human"` nodes pause + checkpoint + write question file, answer file resumes/rejects (`core/human-in-loop.mjs`, `graph-engine.mjs`); `evals/graph-orchestration.test.mjs`
- [x] G5. Checkpoint compaction: keep last N checkpoints + always the last PASSING one · S · M — shipped: checkpoint compaction keeps last N plus most recent PASSING (`core/checkpoint.mjs`, `maxCheckpoints` auto-compact); `evals/graph-orchestration.test.mjs`
- [x] G6. Resumable eval harness: `eval run` uses graph checkpoints so a long eval survives a crash · M · M — shipped: `runCheckpointedEval`/`evalCheckpointStore` use `GraphEngine` + `CheckpointStore` (crash resumes, plan change fails closed)

## 7. Eval & scoring (`evals/harness-score.mjs`, `harness-eval.mjs`, `code-evaluators.mjs`, `llm-judge.mjs`, `agent-judge.mjs`, `abc-checklist.mjs`)

- [x] V1. Judge disconnection: make `llm-judge` consume the Laya gateway contracts directly (same askChoice plumbing) so judging is swappable · M · H — shipped: `evals/llm-judge.mjs` imports `askChoice` from `harness/core/laya-core.mjs` (A13, `evals/llm-judge-vega.test.mjs`)
- [x] V2. Score regression fixtures: record (session → score) pairs as JSON fixtures; CI fails if scoring drifts >1 point without a bumped snapshot · M · H — shipped: `SCORING_SNAPSHOT`/`verifyScoreFixtures` in `evals/harness-score.mjs`, fixture `evals/fixtures/score-regression.json` (9 pairs), `evals/scoring-regression.test.mjs`
- [x] V3. Rubric versioning: abc-checklist items versioned; old sessions pin the rubric they were scored with · S · M — shipped: `ABC_RUBRIC_ID`/`ABC_RUBRIC_VERSIONS` (`0.9.0`, `1.0.0`, sha256-pinned) + `pinSession` in `evals/abc-checklist.mjs`
- [x] V4. Eval matrix runner: one YAML → N scenarios × M agents → leaderboard table (`harness-eval.mjs`) · L · H — shipped: `parseEvalMatrixYaml`/`runEvalMatrix`/`renderLeaderboardTable` in `evals/harness-eval.mjs` + `eval run --matrix` wired in `harness/run.mjs`
- [x] V5. Cheap-first judging: deterministic evidence checks run before any LLM judge call; skip the judge when the checks already decide · S · H — shipped: `EvaluationHarness.cheapFirst` (`determineDeterministicOutcome`, `judgeSkipped`, `forceJudge`)
- [x] V6. Score explain: `eval code --explain` prints which evidence moved the score and by how much · M · M — shipped: `evals/score-explain.mjs`, `--explain` wired in `harness/run.mjs` (also used by `llm-judge --explain`)
- [x] B7. `eval run --filter` by id/tag for targeted regression runs · S · M — shipped: `parseEvalFilter`/`filterEvalMatrix` in `evals/harness-eval.mjs`, `--filter` (with `--matrix`) wired in `harness/run.mjs`

## 8. MCP, servers, tools (`server-registry.mjs`, `tool-discovery.mjs`, `mcp-core.test.mjs`, `paths.mjs`)

- [x] S1. `server connect` health checks with reconnect policy (exponential, capped) and `doctor` surfacing per-server state · M · M — shipped: exponential capped reconnect policy + health-check retries in `server-registry.mjs` (`describeServers`), `doctor`/`server list` surface per-server state; `evals/mcp-reconnect.test.mjs` + `doctor-features.test.mjs`
- [x] S2. Tool allowlist per contract: a contract can declare which tools the agent may call; violations recorded like failed checks · M · H — shipped: `harness/allowlist.mjs` real module, contract validation/preservation in `contract.mjs`, audit-layer enforcement in `verify.mjs`, `tools call` deny path; `evals/tool-allowlist.test.mjs` tests real module
- [x] S3. `tools call` dry-run mode that validates arguments against schema without executing · S · M — already shipped in v0.1.4 baseline, verified: `validateToolArgs`/`ToolDiscovery.dryRunCall` in `tool-discovery.mjs`, `tools call --dry-run` wired in `harness/run.mjs`; `evals/tool-discovery-dryrun.test.mjs`
- [x] S4. MCP resource snapshots: capture server resources into evidence for reproducibility · M · M — shipped: `evals/mcp-snapshots.test.mjs` against real `ServerRegistry`/`mcp-client`
- [x] S5. Denylist tests for tool-arg injection patterns (`denylist.mjs`) — shipped: adversarial tool-arg corpus `evals/denylist-tool-args.test.mjs` + denylist hardening for Windows/encoded paths and credential files

## 9. Clone & connect — the repo mesh

- [x] R1. Upstream Laya cloned & wired: `setup-laya-upstream.sh` clones `NandhaKishorM/laya` → `~/laya`, runs its `setup_laya.sh`, health-checks 8766, and `laya-server.mjs` takes over from the stand-in gateway automatically · M · H
- [ ] R2. OpenCode integration repo: clone opencode, run its plugin tests against `plugins/opencode/*` in one CI job; pin the API surface · M · H
- [ ] R3. Cline watcher e2e: `cline-watcher.mjs` against a scripted Cline session fixture; make CLINE-PLUGIN.md verifiable · M · M
- [~] R4. Harness-on-harness CI: `.github/workflows/harness.yml` already runs lint + full suite + CLI smoke + doctor on every PR and daily; remaining: run `done verify` against the locked contract and post the evidence pack as a PR comment · M · H
- [x] R5. Example target repos: `examples/targets/` with 2 tiny apps (Node + Python) that carry pre-made contracts; `examples/targets/demo.mjs` runs `done verify` in each and exits 0 only when all pass · M · M
- [ ] R6. Cross-repo contracts: `remote_checks: [{ repo: "path-or-url", run: "npm test" }]` — a contract that gates on another checkout's verify · M · H
- [x] R7. Contract marketplace shape: `done init --preset nextjs|node|python-uv|rust` — condition-gated presets in `harness/done/presets.mjs`; an inapplicable preset is an error, never an empty contract · M · H
- [x] R8. `doctor` grows a `--fix` path for what it can safely fix (missing Pillow → pip hint, no SDK → gateway hint) · S · M — shipped: `detectPillow`/`detectZaiSdk`/`doctorFixHints`, `runDoctor({fix})` + `--fix`; `evals/doctor-features.test.mjs`
- [ ] R9. npm publish pipeline: `prepublishOnly` runs `npm run ci`, then `npm publish` + GitHub release from the tag · S · M
- [ ] R10. Docker image with the harness + playwright + laya-gateway preinstalled; `compose` file mirrors upstream laya's compose pattern · M · M

## 10. CLI surface & DX (`run.mjs`, `bin/steroids-queue.mjs`, `queue-once.mjs`)

- [x] X1. `steroids --help` top-level command index with one-liners · S · M — shipped: `HELP` in `harness/run.mjs`; unknown commands exit 64 with the usage text (cli-surface test)
- [~] X2. Shell completions (bash/zsh) for `done|gate|graph|tools|memory|eval|server` subcommands — bash shipped (`completions/steroids-completion.bash`); remaining: zsh, which cannot be verified by execution in this environment · S · M
- [~] X3. `steroids watch`: re-run verify on file change, print one-line verdict (dev-loop mode) · M · M — only `watch --once` exists today; file-change loop pending
- [ ] X4. One JSON output mode everywhere: `--json` consistently machine-readable, stable key order (cli-surface test asserts it) · M · M
- [ ] X5. Queue viewer: `steroids queue` renders `steroids-queue.mjs` state with task ages and stuck-task warnings · S · M
- [ ] X6. `steroids init-all`: walk a monorepo, write per-package contracts + one root contract of contracts · M · H
- [ ] X7. Colored + plain output modes driven by `NO_COLOR`/`--plain` for CI logs · S · M

## 11. Packaging, portability, hygiene

- [ ] P1. Windows CI job (the path fixes in D9 land verified, not hoped) · M · M
- [ ] P2. Node 22 LTS + 24 matrix in CI · S · M
- [x] P3. Zero-dependency audit as a test: `evals/deps.test.mjs` walks the module specifiers imported by `harness/**` and fails on any bare specifier beyond node: builtins (8 tests, part of `npm run test:all`) · S · H
- [ ] P4. `.steroids/` gitignore guard test: a project that commits state dir gets a warning (state must stay local) · S · M
- [~] P5. CHANGELOG.md generated from conventional commits on tag; VERSION + package.json checked for agreement by CI · S · M — VERSION/package agreement is in the locked contract; CHANGELOG generation pending
- [ ] P6. Benchmarks: verify overhead per check type (target: command < 50ms overhead, http < 100ms) recorded in BENCHMARKS.md-style table in-repo · M · M

## 12. Meta — the harness improving itself

- [ ] Z1. Self-hosted eval: the harness's own lessons ledger feeds `context` into fresh sessions; measure block-accuracy delta over time · L · H
- [x] Z2. Red-team corpus: an `evals/redteam/` suite of contracts+sessions that try to cheat (edit state, fake TAP, forged evidence); all must be caught · L · H — shipped: 4-file corpus (`evals/red-team-corpus*.test.mjs`, 37 tests) covering state edits, fake TAP, forged evidence, injection and launder tricks; every KNOWN-GAP pin flipped to FIXED through wave-49
- [ ] Z3. Docs coverage test: every `harness/*.mjs` export referenced in README/INSTALL/ADVANCED must exist (and vice versa for public entrypoints) · S · M
- [ ] Z4. Session replay: `steroids replay <ledger-id>` reconstructs what the agent did from ledger + evidence · M · H
- [ ] Z5. Upgrade advisor: `steroids doctor --upgrade` diffs installed version vs npm latest and lists behavior changes · S · M

## 13. Bonus pool — quick strikes (each ≤ half a day, all real)

- [x] B1. `done init --web` grows `--selector` / `--no-console-errors` (parseArgs → web assert plumbing) · S · M — shipped: `done init --web --selector` (repeatable) and `--no-console-errors` plumb into web assert; `evals/done-contract.test.mjs`
- [ ] B2. `done status --watch` — one-line verdict re-printed on change · S · M
- [x] B3. `doctor --json` includes gateway + laya-rate reachability in one report · S · M — shipped: `probeGateway` + `probeLayaRate` wired into `runDoctor` JSON + checks; `evals/doctor-features.test.mjs`
- [x] B4. `tools catalog --markdown` export for docs · S · M
- [x] B5. `memory record --stdin` pipe mode (content off argv) · S · M
- [x] B6. `graph plan --estimate` — shipped: `graph-plan.mjs` + `GraphEngine.estimatePlan()`, CLI `graph plan --estimate` wired in `harness/run.mjs`; `evals/graph-orchestration.test.mjs`
- [x] B9. `renderFailure` chains the last 3 failures into one hypothesis line (error-chain.mjs already exists) · S · M — shipped: `combineFailureChain` in `core/error-chain.mjs`; `renderFailure` prints one `Failure chain (last 3)` line from `history`; hook + loop carry prior hypotheses; `evals/done-contract.test.mjs`
- [x] B10. `context-hygiene` plugin metrics surface in doctor · S · M — shipped: plugin audit rows + `getMetrics()` in `context-hygiene.js`, `contextHygieneMetrics` in `doctor`; `evals/doctor-features.test.mjs`
- [x] B11. `examples/early-exit/demo.mjs` gains a Scene 4: npm test is green while the API endpoint hardcodes `ok:false` — the http check catches it, then passes with evidence when fixed · S · M
- [x] B12. README "recipes": copy-paste contracts (CI, web app, API, Python, monorepo, Go, Docker, Svelte) — shipped under `examples/recipes/` with README · S · M

## Next-up (a recorded decision, not vibes)

The historical v0.1.1 `askChoice` pick (R7 contract presets) shipped. For the
v0.1.4→next cut, human-curated order after the current 8-stream wave:

1. Wave 2 — CLI/DX + packaging/meta: R2, R3, R6, R9, R10; X3–X7; P1, P2, P4–P6; Z1, Z3–Z5; B1, B2, B9.
2. R4 — finish harness-on-harness CI (contract verify + evidence pack as PR comment).
3. Z2 — close pinned KNOWN-GAP holes in the red-team corpus.
4. Re-run `node scripts/laya_triage.mjs` while the gateway is up to pick the next opener.
