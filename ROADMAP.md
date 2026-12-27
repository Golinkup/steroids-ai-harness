# ROADMAP — v0.1.4 and beyond

The point of this file: the harness is now installed and enforcing itself, so "what do we
work on next" must be a real backlog, not vibes. Every task names the module it touches,
why it matters, and an honest effort (S ≤ half-day, M ≤ 2 days, L bigger). Impact: H/M/L.

Dogfood rule for this repo: **we work ON the harness USING the harness.** The repo carries
its own locked contract (see `steroids.contract.json`); changes land only when
`steroids done verify` prints `DONE_PASS` against `npm run ci` (lint + all suites).

Status legend: `[ ]` open · `[x]` shipped (feature exists AND has a test; see CHANGELOG) · `[~]` partially shipped (missing piece named inline).

Also shipped in v0.1.4 outside the numbered items below: `steroids bridge` (read-only provider env + MCP connect plan — `docs/steroids-bridge.md`, `evals/steroids-bridge.test.mjs`), the scout source inventory + machine-readable actions (`docs/SCOUT-2026-12-19.md`, `docs/scout-actions.json`), and the evidence-based comparison matrix (`docs/COMPARISON-2026-12-19.md`, updated `COMPETITORS.md`, `evals/superiority.test.mjs`).

Shipped 2026-12-21 (scout wiring wave, scout actions A01–A18): skill import/export CLI (A12), MCP resource/prompts evidence snapshots (S4/A11), Vega-routed llm-judge + score explain (V1/V6/A13), real watch loop + zsh completions + NO_COLOR/--plain (X3/X2/X7/A17), CLM After-gate wiring (advisory), basic-memory MCP join (A03), same-LLM compare runner (A10), memory importance scoring / Letta-style blocks / temporal graph edges (A04–A06), release gates (A15) and clone policy (A18). Per-item status with test counts: `docs/scout-status-2026-12-21.md`. Caveat: the CI/Docker files (`.github/workflows/harness.yml`, `Dockerfile`, `.dockerignore`) are added locally but NOT pushed — no CI green claim yet.

## 1. Done-contract — enforcement layer (`harness/done/`)

- [x] D1. `http` check type — status / `body_contains` / `header_equals`, optional `start` server, no browser (`verify.mjs runHttp`) · S · H
- [x] D2. `json` check type — dot-path assertions (`equals/exists/contains/gt/gte/lt/lte`, `results[0].id` paths) on a command's JSON output (`verify.mjs runJson`) · S · H
- [x] D3. Validation for both, incl. the trap where a `command` check silently ignores `expect.path` (contract.mjs normalize) · S · M
- [x] D4. `--only` partials recorded as `verify-partial` ledger entries (`PARTIAL_*` verdicts); never overwrite `latest.json`, hook always re-runs the full contract · S · M
- [x] D5. `retry: 2` + `retry_delay_ms` (validated 0–5 / 0–10000): FAIL-only retries with doubling backoff, attempts recorded on the result · S · M
- [x] D6. Per-check `artifacts` — a failing check can name files the agent must read next (plumbs into renderFailure) · M · H
- [x] D7. Contract schema versioning (`schema: 2`) with migration on load, so old contracts keep working · M · M
- [x] D8. `done verify --changed-since <ref>` — only re-run checks whose inputs changed (hash check inputs; store in `.steroids/`) · M · M
- [ ] D9. Windows path handling in `done install` + hook spawn (CONTRIBUTING good-first-issue) · M · M
- [x] D10. Hook adapter for OpenCode's stop/finish event and Gemini CLI / Aider / Codex CLI (CONTRIBUTING good-first-issue; `hook.mjs decideStop` is already CLI-agnostic). Priority raised by the COMPETITORS.md study: pipe-mode agents fire no hooks at all — `done loop` already covers them, adapters make it native · M · H
- [x] D11. `done explain` — print why the last block happened, from `ledger.jsonl` (last 5 verdicts, first failure, repeats) · S · M — shipped by the queue (task 18): `harness/done/explain.mjs`, tests in `evals/done-contract.test.mjs`
- [x] D12. `done status` on ESCALATED prints still-failing checks, last-verified time, and the smallest human step (verify / reset) · S · M

## 2. `done loop` — driving hook-less agents (`harness/done/cli.mjs loop`)

- [~] L1. Parallel loop lanes: run N agent variants on the same contract, first to DONE_PASS wins (uses `probe.mjs` TAP scoring) · L · H — partial: best-of-K `scripts/ensemble.mjs` + K worker lanes (`evals/ensemble.test.mjs`, `evals/lanes-acceptance.test.mjs`); `done loop` stays serial
- [~] L2. Loop budget guard: max wall-clock + max cost lines parsed from agent output, not just attempt count · S · M — partial: `--max-wall-s` + declared `--max-cost` guard (`evals/loop-budget.test.mjs`); cost is not parsed from agent output
- [ ] L3. Stream agent stdout live instead of buffering to the attempt log (`--verbose`) · S · M
- [ ] L4. `--resume` from the last attempt after a crash (reads `.steroids/ledger.jsonl` attempt counter) · S · M
- [~] L5. Failure-context injection limits: truncate huge tails, dedupe repeated failures before re-prompting · S · M — partial: tail truncation + repeat detection + stage ladder; no dedupe of repeated failure blocks
- [ ] L6. Loop checkpoints: after each attempt, snapshot the worktree (git stash-style) so a bad attempt can be rolled back · M · H
- [ ] L7. Agent adapters: a tiny `--agent opencode` / `--agent claude -p` preset map so loop works with real CLIs out of the box · M · H

## 3. Vega — decision + vision layer (decision engine `vega` served by `laya-serve`; mechanics: `laya-core.mjs`, `vision-core.mjs`, `laya-local-gateway.mjs`, `laya-rate.mjs`)

- [x] LA1. Local stand-in gateway: same `/v1/chat/completions` + `/v1/systemone` wire contracts, z-ai-backed, port-takeover semantics (real model wins 8766) · S · H
- [x] LA2. Gateway evals: protocol always; real-model tests skip, never fake, without the SDK (`evals/laya-gateway.test.mjs`) · S · H
- [x] LA3. `setup-laya-upstream.sh` — clone & connect the REAL model (see §9 R1) · M · H
- [x] LA4. Real-vs-stand-in A/B: run askLaya/askChoice against both backends on a recorded session, diff choices, report agreement rate in `doctor --json` · M · H
- [x] LA5. Confidence honesty upgrade: gateway returns per-choice scores for ALL options (model ranks A–D), not just the winner's self-report · M · M
- [ ] LA6. `laya-advisor` plugin: record advice-vs-outcome pairs into `.laya-checkins.jsonl` and mine them into lessons (`lessons.mjs`) · M · H
- [x] LA7. Vision caching across runs keyed by file content hash (sha256, not mtime) so CI reruns don't re-caption · S · M
- [ ] LA8. Vision provider 4: z-ai SDK direct (in-process) before Pillow fallback — gateway becomes optional · S · M
- [x] LA9. Browser decision head: askChoice probabilities drive multi-candidate actions (try top-2 when confidence < 0.6) · M · H
- [ ] LA10. rating authority: executed checks + gate decide done (vega-gated); `laya-rate` TAP score bands (0-59 / 60-79 / 80+) mapped to advisory text that `gate` actually prints · S · M

## 4. Evidence & browser (`evidence.mjs`, `browser-agent.mjs`, `vision-core.mjs`)

- [~] E1. Evidence pack export: one `evidence-bundle.zip` (screenshots + JSON + sha256 manifest) per verify run · S · M — partial: read-only `evidence pack --json` sha256 manifest shipped + tested (`evals/evidence-pack-verify.test.mjs`); no zip bundle / not per-verify-run
- [ ] E2. Video evidence: record the browser session during web checks (playwright video) for flaky-page debugging · M · M
- [x] E3. Element-tree snapshot for browser checks so failures name the exact missing selector state · S · M
- [ ] E4. HAR capture on failing web checks (network panel in the evidence) · M · M
- [x] E5. Visual-diff check type: `type: "visual", baseline: "evidence/baseline.png"` — parity score with threshold, current baseline auto-saved (`visual-compare.mjs` exists) · M · H
- [ ] E6. Multi-page crawl assert: `paths: ["/", "/checkout", "/404-page"]` in one web check · S · M
- [ ] E7. Cookie/auth support in web + http checks (`auth: { "storage_state": "..." }`) · M · M
- [ ] E8. `browser-agent.mjs` autonomous goal run → produce a machine-checkable trace the contract can assert on · L · H

## 5. Memory, lessons, gate (`core/memory.mjs`, `lessons.mjs`, `gate-cache.mjs`, `core/retrieval.mjs`)

- [x] M1. Memory decay + dedupe: consolidate() merges near-duplicate entries instead of appending forever · M · M
- [x] M2. Lesson strength scores: lessons that keep predicting failures get promoted; stale ones expire (3-strikes for rules too) · M · H
- [x] M3. Cross-project recall: `memory-recall.mjs --global` reads `~/.steroids/memory.jsonl` with per-project namespacing · S · M
- [~] M4. Gate cache integrity: sign `vm-loop-status.json` with HMAC so a forged "green" is detectable (`vm-lessons.mjs`) · S · M — partial: fingerprint binding + 15-min TTL + future-timestamp rejection tested (`evals/gate-cache.test.mjs`); no HMAC signing
- [~] M5. `context` command budget: `--max-tokens` packs rules+lessons+gate to a token budget (rules-core) · M · M — partial: budget-aware memory retrieval (`packToBudget`/`retrieveBudgeted`, `evals/memory-tools.test.mjs`); `context --max-tokens` not wired
- [~] M6. Retrieval eval: gold set of (query → expected memory) pairs, scored in `evals/` like the rest · M · M — partial: `scoreRetrievalGold` + `memory-recall.mjs --gold` tested (`evals/memory-tools.test.mjs`); no checked-in gold fixture yet

## 6. Graph orchestration (`core/graph-engine.mjs`, `core/checkpoint.mjs`, `core/resume.mjs`)

- [x] G1. Graph node = mini-contract: each node carries its own checks; `graph step` refuses to advance on DONE_FAIL · M · H
- [x] G2. Dag visualization: `graph plan --dot` prints Graphviz DOT for the plan · S · M — shipped; `--dot` is a valueless flag and no longer swallows the next step
- [x] G3. Retry policy per node (attempts, backoff, fallback node) instead of one global rule · M · M
- [~] G4. Human-in-loop gates as node type: `type: "human"` pauses the run and writes the question file (`core/human-in-loop.mjs`) · M · M — partial: `humanApprovalNode` + `HumanInLoop` tested (`evals/graph-checkpoint.test.mjs`); not a generic `type:"human"` node that writes a question file
- [x] G5. Checkpoint compaction: keep last N checkpoints + always the last PASSING one · S · M
- [ ] G6. Resumable eval harness: `eval run` uses graph checkpoints so a long eval survives a crash · M · M

## 7. Eval & scoring (`evals/harness-score.mjs`, `harness-eval.mjs`, `code-evaluators.mjs`, `llm-judge.mjs`, `agent-judge.mjs`, `abc-checklist.mjs`)

- [x] V1. Judge disconnection: make `llm-judge` consume the Laya gateway contracts directly (same askChoice plumbing) so judging is swappable — shipped (A13): `evals/llm-judge.mjs` consumes `askChoice` from `harness/core/laya-core.mjs` (`model:"vega"` to the local gateway), structured rubrics, fail-closed exit 3; `evals/llm-judge-vega.test.mjs` (11); `docs/llm-judge.md` · M · H
- [x] V2. Score regression fixtures: record (session → score) pairs as JSON fixtures; CI fails if scoring drifts >1 point without a bumped snapshot · M · H
- [x] V3. Rubric versioning: abc-checklist items versioned; old sessions pin the rubric they were scored with · S · M
- [ ] V4. Eval matrix runner: one YAML → N scenarios × M agents → leaderboard table (`harness-eval.mjs`) · L · H
- [x] V5. Cheap-first judging: deterministic evidence checks run before any LLM judge call; skip the judge when the checks already decide · S · H
- [x] V6. Score explain: `eval code --explain` prints which evidence moved the score and by how much — shipped (A13): `evals/score-explain.mjs` (`explainScore` + `explainCodeEval`), wired as `eval code --explain` and `eval llm-judge --explain`; tested in `evals/llm-judge-vega.test.mjs` · M · M

## 8. MCP, servers, tools (`server-registry.mjs`, `tool-discovery.mjs`, `mcp-core.test.mjs`, `paths.mjs`)

- [ ] S1. `server connect` health checks with reconnect policy (exponential, capped) and `doctor` surfacing per-server state · M · M
- [x] S2. Tool allowlist per contract: a contract can declare which tools the agent may call; violations recorded like failed checks. Priority raised by the COMPETITORS.md study: subagent and MCP hook blocks are silently dropped by hook systems — outcome-side enforcement is the fix · M · H
- [ ] S3. `tools call` dry-run mode that validates arguments against schema without executing · S · M
- [x] S4. MCP resource snapshots: capture server resources into evidence for reproducibility — shipped (A11): `snapshotMcpServer`/`verifyMcpSnapshot`/`readMcpSnapshot` in `harness/evidence.mjs` + `mcp:join snapshot` CLI; `evals/mcp-snapshots.test.mjs` (7) · M · M
- [x] S5. Denylist tests for tool-arg injection patterns (`denylist.mjs`) — adversarial corpus in `evals/` · M · H

## 9. Clone & connect — the repo mesh

- [x] R1. Upstream Laya cloned & wired: `setup-laya-upstream.sh` clones `NandhaKishorM/laya` → `~/laya`, runs its `setup_laya.sh`, health-checks 8766, and `laya-server.mjs` takes over from the stand-in gateway automatically · M · H
- [ ] R2. OpenCode integration repo: clone opencode, run its plugin tests against `plugins/opencode/*` in one CI job; pin the API surface · M · H
- [ ] R3. Cline watcher e2e: `cline-watcher.mjs` against a scripted Cline session fixture; make CLINE-PLUGIN.md verifiable · M · M
- [~] R4. Harness-on-harness CI: `.github/workflows/harness.yml` already runs lint + full suite + CLI smoke + doctor on every PR and daily; the `done verify` piece (A14) now exists as the locked `contract` job (+ `release` gate job) in the same file — but the workflow is added locally and NOT pushed, so CI has not run; remaining: post the evidence pack as a PR comment · M · H
- [x] R5. Example target repos: `examples/targets/` with 2 tiny apps (Node + Python) that carry pre-made contracts — both targets shipped by the queue (tasks 06, 07), and `examples/targets/demo.mjs` runs `done verify` in each and exits 0 only when all pass, shipped by the queue (task 16) · M · M
- [ ] R6. Cross-repo contracts: `remote_checks: [{ repo: "path-or-url", run: "npm test" }]` — a contract that gates on another checkout's verify · M · H
- [x] R7. Contract marketplace shape: `done init --preset nextjs|node|python-uv|rust` — condition-gated presets in `harness/done/presets.mjs` (`if`/`if_any`/`unless`/`script` evaluated against the real project; an inapplicable preset is an error, never an empty contract) — **shipped in v0.1.3**, the opener `askChoice` picked
- [ ] R8. `doctor` grows a `--fix` path for what it can safely fix (missing Pillow → pip hint, no SDK → gateway hint) · S · M
- [ ] R9. npm publish pipeline: `prepublishOnly` runs `npm run ci`, then `npm publish` + GitHub release from the tag · S · M
- [~] R10. Docker image with the harness + playwright + laya-gateway preinstalled; `compose` file mirrors upstream laya's compose pattern · M · M — partial (A14): minimal runtime `Dockerfile` (node:22 + git, no npm install — zero runtime deps) + `.dockerignore` + CI `docker` build/smoke job in `.github/workflows/harness.yml`, added locally and NOT pushed; no playwright/laya-gateway preinstall, no compose file

## 10. CLI surface & DX (`run.mjs`, `bin/steroids-queue.mjs`, `queue-once.mjs`)

- [x] X1. `steroids --help` top-level command index with one-liners · S · M — shipped: `HELP` in `harness/run.mjs`; unknown commands exit 64 with the usage text (cli-surface test)
- [x] X2. Shell completions (bash/zsh) for `done|gate|graph|tools|memory|eval|server` subcommands — shipped (A17): bash (`completions/steroids-completion.bash`, queue tasks 12/15) + zsh (`completions/steroids-completion.zsh`, `#compdef` + all top-level and second-level subcommands); both checked against the real CLI surface by `evals/completions.test.mjs` (7) and `evals/cli-polish.test.mjs` — content checks, not executed under a real zsh · S · M
- [x] X3. `steroids watch`: re-run verify on file change, print one-line verdict (dev-loop mode) — shipped (A17): real debounced loop (`harness/watch.mjs`: `createDebouncer`/`watchLoop`/`parseWatchArgs`; `--once`/`--debounce`/`--interval`/`--max-runs`/`--json`), `evals/cli-polish.test.mjs` (11); `docs/watch-mode.md` · M · M
- [~] X4. One JSON output mode everywhere: `--json` consistently machine-readable, stable key order (cli-surface test asserts it) · M · M — partial (A17): `--json` shape tests across `status`/`gate`/`lessons`/`doctor`/`skill list`/`eval abc`/`watch` (`evals/cli-polish.test.mjs`); key-order stability still not asserted
- [ ] X5. Queue viewer: `steroids queue` renders `steroids-queue.mjs` state with task ages and stuck-task warnings · S · M
- [x] X6. `steroids init-all`: walk a monorepo, write per-package contracts + one root contract of contracts · M · H
- [x] X7. Colored + plain output modes driven by `NO_COLOR`/`--plain` for CI logs — shipped (A17): `harness/cli-color.mjs` (NO_COLOR/`--plain`/FORCE_COLOR/TTY), ANSI stripping asserted on real `status` output; `evals/cli-polish.test.mjs` · S · M

## 11. Packaging, portability, hygiene

- [ ] P1. Windows CI job (the path fixes in D9 land verified, not hoped) · M · M
- [~] P2. Node 22 LTS + 24 matrix in CI · S · M — partial (A14): matrix `[22, 24]` written in `.github/workflows/harness.yml`, but the workflow file is added locally and NOT pushed — CI has not run and no test parses the YAML; see `docs/scout-status-2026-12-21.md`
- [x] P3. Zero-dependency audit as a test: `evals/deps.test.mjs` walks the module specifiers imported by `harness/**` and fails on any bare specifier beyond node: builtins (8 tests, part of `npm run test:all`) · S · H
- [ ] P4. `.steroids/` gitignore guard test: a project that commits state dir gets a warning (state must stay local) · S · M
- [ ] P5. CHANGELOG.md generated from conventional commits on tag; VERSION + package.json checked for agreement by CI · S · M
- [x] P6. Benchmarks: verify overhead per check type (target: command < 50ms overhead, http < 100ms) recorded in BENCHMARKS.md-style table in-repo · M · M

## 12. Meta — the harness improving itself

- [~] Z1. Self-hosted eval: the harness's own lessons ledger feeds `context` into fresh sessions; measure block-accuracy delta over time · L · H — partial: `self-eval.mjs` block-accuracy + delta (`evals/self-eval.test.mjs`); not wired into `context`
- [x] Z2. Red-team corpus: `evals/red-team-corpus.test.mjs` + `evals/red-team-corpus2.test.mjs` (contracts+sessions that try to cheat — edit state, fake TAP, forged evidence — all caught) · L · H
- [~] Z3. Docs coverage test: every `harness/*.mjs` export referenced in README/INSTALL/ADVANCED must exist (and vice versa for public entrypoints) · S · M — partial: `evals/docs-coverage.test.mjs` checks command docs + path/script/bin existence; per-export cross-check not implemented
- [x] Z4. Session replay: `steroids replay <ledger-id>` reconstructs what the agent did from ledger + evidence · M · H
- [ ] Z5. Upgrade advisor: `steroids doctor --upgrade` diffs installed version vs npm latest and lists behavior changes · S · M

## 13. Bonus pool — quick strikes (each ≤ half a day, all real)

- [ ] B1. `done init --web` grows `--selector` / `--no-console-errors` (parseArgs → web assert plumbing) · S · M
- [ ] B2. `done status --watch` — one-line verdict re-printed on change · S · M
- [~] B3. `doctor --json` includes gateway + laya-rate reachability in one report · S · M — partial: `doctor --json` reports Laya probe + `laya_ab` A/B agreement; no laya-rate reachability row
- [x] B4. `tools catalog --markdown` export for docs · S · M
- [x] B5. `memory record --stdin` pipe mode (content off argv) · S · M
- [ ] B6. `graph plan --estimate` — sum of node timeout budgets before the run starts · S · M
- [ ] B7. `eval run --filter` by id/tag for targeted regression runs · S · M
- [~] B8. `gate` prints the exact stale-cache age when it fails closed (15-min TTL) · S · M — partial: `describeGate`/doctor print exact stale age; `gate` is local-only since 2026-12-14 and no longer reads the cache
- [ ] B9. `renderFailure` chains the last 3 failures into one hypothesis line (error-chain.mjs already exists) · S · M
- [ ] B10. `context-hygiene` plugin metrics surface in doctor · S · M
- [x] B11. `examples/early-exit/demo.mjs` gains a Scene 4: npm test is green while the API endpoint hardcodes `ok:false` — the http check catches it, then passes with evidence when fixed · S · M
- [x] B12. README "recipes": five copy-paste contracts (CI, web app, API, Python, monorepo). Started: a real LLM agent wrote a first draft through `done loop` (kept in `loop-demo/recipes/` outside the repo — needs human review before shipping; the model marked `cargo fmt` as a check, which mutates instead of verifies) · S · M

## Next-up (a recorded decision, not vibes)

`askChoice` on the stand-in gateway was asked "which single task should open the next
session" (state given: v0.1.1, 102 tests green, own locked contract passing, 90+ backlog
items). It chose **D — R7 contract presets**, self-reported confidence 0.9, 420 ms
(glm-standin — advisory only, like all Laya output; the triage helper used
in that session is no longer in the tree):

> Winner: **R7 contract presets** — onboarding drops to one command (`--preset nextjs/python-uv/rust`).

Human-curated order for the rest of the P0 cut:
1. R4 (harness-on-harness CI) — enforcement reaches every PR
2. D10 (hook adapters for other agent CLIs) — the contract follows the agent everywhere
3. V2 (score regression fixtures) — scoring drift becomes impossible to miss
4. LA4 (real-vs-stand-in A/B) — quantifies exactly how good the stand-in is
