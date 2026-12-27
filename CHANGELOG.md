# Changelog

## v0.1.4 — 2026-12-16

- feat(worker): 24h unattended autonomous worker staged (`bin/steroids-worker.mjs`,
  `infra/unattended/`), resident claim→resume→execute loop with 24h budget,
  disk checkpoints, single-instance lock; enabled only on owner word.
- feat(brain): `scripts/brain.mjs` LOOP_AGENT_BRAIN adapter — one-shot claude/opencode
  with 429 backoff, fail-closed envelope (replaces missing z-ai brain).
- docs: cloned `letta-ai/letta-code` (Apache-2.0) as always-on agent reference;
  its `src/cron` scheduler is the GPT-style wake-up design (headless needs Letta backend).
- hardening: v0.1.3 baseline verified green (`done verify` DONE_PASS, `test:eval` 75/75);
  version bumped 0.1.3→0.1.4 with contract re-locked.
- feat(done): contract schema 2 with in-memory migration of unversioned/schema-1
  contracts and fail-closed unknown schemas (D7); `done verify --changed-since <ref>`
  runs only checks whose declared inputs changed, recorded partial and never
  overwriting `latest.json` (D8) — `evals/contract-v014.test.mjs`.
- feat(done): per-check `artifacts` on failures (D6), hook adapters for Claude Code /
  OpenCode / Codex / Gemini CLI / Aider via `done hook --cli` (D10), per-contract
  tool allowlist (S2), `init-all` monorepo contracts (X6), `done loop` wall-clock +
  declared-cost budget guards (L2) — `evals/artifacts.test.mjs`,
  `evals/portability.test.mjs`, `evals/init-all.test.mjs`, `evals/loop-budget.test.mjs`.
- feat(evidence): visual-diff check type `type: "visual"` with baseline + threshold
  (E5), element-tree snapshots on browser failures (E3), read-only
  `evidence pack --json` sha256 manifest (E1 partial).
- feat(memory): durable file-backed memory and cross-project `~/.steroids/memory.jsonl`
  with `memory-recall.mjs --global/--record` (M3), budget-aware retrieval (M5 partial),
  gold-set scorer + `--gold` CLI (M6 partial), near-duplicate consolidation (M1),
  lesson strength/expiry (M2), expanded MCP memory tools — `evals/memory-core.test.mjs`,
  `evals/lesson-strength.test.mjs`, `evals/memory-tools.test.mjs`;
  documented in `docs/memory-tools.md`.
- feat(vega): Vega-only gating — every decision request sends `model:"vega"`, health
  must report `vega` loaded, classic/stand-in answers rejected; dual-engine verdict
  shape; per-choice probabilities for all options (LA5), real-vs-stand-in A/B in
  `doctor --json` (LA4), vision cache keyed by content sha256 (LA7), browser decision
  head (LA9) — `evals/vega-only.test.mjs`, `evals/laya-gateway.test.mjs`,
  `evals/vision-cache-key.test.mjs`, `evals/browser-decision.test.mjs`;
  audit in `docs/vega-gating-audit.md`.
- feat(graph): node contracts with retry/backoff/fallback (G1/G3), checkpoint
  compaction (G5), human approval node (G4 partial) —
  `evals/graph-node-contract.test.mjs`, `evals/checkpoint-compaction.test.mjs`,
  `evals/graph-checkpoint.test.mjs`.
- feat(eval): score regression fixtures with >1-point drift gate (V2), rubric
  versioning (V3), cheap-first judging (V5), red-team corpora (Z2), self-eval
  block-accuracy/delta (Z1 partial), benchmark harness `scripts/bench-verify.mjs` +
  measured table in `BENCHMARKS.md` (P6).
- feat(cli): read-only `replay <id>` (Z4), `audit` battery, `watch --once` (X3 partial),
  `--json` on several commands (X4 partial), denylist indirection corpus tests (S5),
  gate-cache fingerprint binding + 15-min TTL + future-timestamp rejection (M4 partial).
- feat(connect): `steroids bridge` read-only provider-env + MCP connect plan
  (`docs/steroids-bridge.md`, `evals/steroids-bridge.test.mjs` 18/18); scout source
  inventory + machine-readable actions (`docs/SCOUT-2026-12-19.md`,
  `docs/scout-actions.json`); evidence-based comparison matrix
  (`docs/COMPARISON-2026-12-19.md`, 12 harnesses × 10 axes), updated
  `COMPETITORS.md`, and executable superiority pins (`evals/superiority.test.mjs`,
  15 tests).
- docs: truth-checked README/ROADMAP/CHANGELOG/INSTALL/reference/guides; new
  `docs/RELEASE-v0.1.4.md` (measured-only positioning, clone/adapt attribution,
  honest comparison, live Vega grill gate) and `evals/docs-coverage.test.mjs`
  (Z3 partial).

## Unreleased

- feat(wave) (2026-12-21): scout wiring wave — 7 workstreams + integration on
  top of v0.1.4; per-item status with test counts in
  `docs/scout-status-2026-12-21.md`. Executed contract checks remain the done
  authority; CLM ranking and Vega judging are advisory everywhere.
  - CLI wiring in `harness/run.mjs`: `after --status` / `after --after
    <verify.json>` (advisory CLM After-gate — echoes the executed contract
    verdict, never flips it; `harness/core/after-gate.mjs`, doctor `clm`
    field, `evals/clm-after.test.mjs` 16 + `evals/clm-trajectory.test.mjs` 3,
    `docs/after-gate.md`); `mcp:join status/capabilities/tools/resources/
    prompts/templates/call/read/snapshot` (basic-memory over MCP stdio,
    AGPL join-only — no Basic Memory code copied; `evals/mcp-join.test.mjs`
    7, `evals/mcp-snapshots.test.mjs` 7, `evals/mcp-server.test.mjs` 8,
    `docs/mcp-join.md`); `skill import`/`skill export` (A12;
    `evals/skill-import-export.test.mjs` 9); `eval run --suite compare`
    (`evals/compare-harnesses.test.mjs` 6, `docs/compare-harnesses.md`);
    `eval llm-judge` (Vega-routed rubric judge, fail-closed — V1/A13) and
    `eval code --explain` / `eval llm-judge --explain` score explain (V6;
    `evals/score-explain.mjs`, `evals/llm-judge-vega.test.mjs` 11,
    `docs/llm-judge.md`).
  - Memory (A04–A06): importance scoring + mem0-style ADD/UPDATE/DELETE/NOOP
    decisions in consolidation, Letta-style memory blocks + MemFS layout,
    temporal graph edges (validAt/invalidAt, asOf, history) —
    `evals/memory-importance.test.mjs` 7, `evals/memory-blocks.test.mjs` 5,
    `evals/graph-temporal.test.mjs` 5; `docs/memory-tools.md`.
  - CLI/DX (A17): real debounced `watch` loop, `NO_COLOR`/`--plain`, zsh +
    bash completions, `--json` shape consistency —
    `evals/cli-polish.test.mjs` 11, `evals/completions.test.mjs` 7;
    `docs/watch-mode.md`.
  - Release gates (A15): `scripts/quality/release-check.mjs` (VERSION /
    CHANGELOG / docs-links) — `evals/release-check.test.mjs` 8. Clone policy
    (A18): `docs/clone-policy.md` + `docs/SCOUT-2026-12-19.md` §1c amendment.
    package.json scripts: `test:compare`, `compare:harnesses`, widened
    `test:clm`.
- caveat (2026-12-21): CI/Docker files (`.github/workflows/harness.yml`
  Node [22,24] matrix + locked `done verify` job + Docker runtime job,
  `Dockerfile`, `.dockerignore`) are added locally but NOT committed/pushed —
  CI will not run until the push; the A14 "green CI" claim is not yet real.
  The live basic-memory join was verified on the dev machine via
  `mcp:join status`/`capabilities` (19 tools / 84 resources / 4 prompts);
  `call`/`read`/`snapshot` server paths are exercised by hermetic tests.
  No "smartest harness" or same-model-win claims are made anywhere in this
  wave.
- feat(skills) (2026-12-21): real skill discovery (`harness/core/skills.mjs`) over project
  `.steroids/skills` / `.agents/skills` and global `~/.steroids/skills`,
  `~/.agents/skills`, `~/.config/opencode/skills`, `~/.claude/skills`;
  `skill list [--json] [--all]` and `skill show <name>` alongside the
  trace-recording load; YAML folded/literal `description` blocks parsed
  (`evals/skill-discovery.test.mjs` now tests the real module, not a copy).
- feat(mcp) (2026-12-21): `harness/mcp-server.mjs` ships the MCP stdio server
  `run.mjs` already registered (JSON-RPC 2.0 over stdio, tools/list,
  tools/call, ping, resources/prompts probes), exposing the harness commands
  plus `skills_list` / `skill_show` / `skill_load`; EPIPE-safe
  (`evals/mcp-server.test.mjs`).
- feat(eval) (2026-12-14): measured dumb-executor pilot — `eval run --suite pilot`
  (scripted weak executor alone 0/6 false-done 6 → Steroids `done loop` 6/6,
  0 false-done; pre-registered thresholds, executed-check judge, Vega votes
  recorded advisory-only), `eval agent-judge --results` executed-evidence
  judge, real `EvaluationHarness.executeAgent` (spawns `agentCommand`;
  always-pass default evaluators replaced by one executed-check). Generic
  LLM-vs-LLM `eval run` and `llm-judge` stay honest exit 3. Results+limits:
  `docs/pilot-results-2026-12-14.md`; plan:
  `docs/plans/2026-12-14-dumb-executor-steroids-pilot.md`.
- fix(done) (2026-12-14): `decisiveLines` crashed when the decisive line was
  the final line of check output, killing `done loop` instead of feeding
  back — bounds-guarded, regression-tested (found by the pilot itself).

- feat(queue) (2026-12-13): `repin` subcommand — a human re-pins goal/checks
  (and workdir) on an approved task, recomputes the fingerprint, and sets the
  item back to pending. TTY-gated like `approve`; refuses `proposed` (approve
  first) and `done` (terminal); prose-only checks need `--allow-prose`.
  Policy (threshold/parity/requireEvidence/requireParity) is never changed.
  `evals/queue-repin.test.mjs` covers it.
- fix(hook) (2026-12-13): `harness/done/claude-context.mjs` reads both
  `hook_event_name` (snake_case, legacy) and `hookEventName` (camelCase,
  current Claude Code protocol), so `UserPromptSubmit` now fires the short
  rules-only form (~2.1 KB) instead of the full `SessionStart` dump (~6.8 KB).
- docs (2026-12-11): privacy scrub — removed local-machine specifics from
  published docs (host hardware, local demo ports/processes, third-party
  local proxies, queue state). Tiers are now generic measured guidance;
  `docs/inventory-2026-12-11.md` rewritten as resource tiers.
- docs (2026-12-11): README top stickers reordered Claude-first — Claude
  Code (Stop hook), OpenCode (plugins), Cline CLI (plugin), Local-first
  badges now lead the badge row, each linking to its verified guide section.
- docs (2026-12-11): compute chapter rewritten from live process evidence —
  README "What runs in the background" + inventory background-runner
  roster (Vega resident on `:8766`; CLM/REA on-demand, 0 idle; timers vs
  processes). Stopping any runner degrades advice, never a verdict.
- feat(visibility) (2026-12-11, `6317914`): agent room (last-40-lines tail
  view) + cursor tour over live agent screens in `scripts/agent-visibility/`
  — owners SEE agents working instead of trusting chat claims.
- docs (2026-12-11): all published Markdown rebuilt/updated against live
  code — README gains canonical **What it takes (space and compute)** tiers
  (~72 MB core / ~4.3 GB +Vega / ~12.8 GB +CLM best-performance, CPU-only,
  GPU optional ≥9 GB VRAM, 16 GB RAM min / 32 GB recommended);
  `docs/inventory-2026-12-11.md` refreshed (HEAD, RSS ~4.9 GiB, queue
  14 done / 3 stalled / 10 proposed); INSTALL + Guides link the one home.
- docs (2026-12-10): restructured documentation into Learn / Guides /
  Reference (`docs/learn.md`, `docs/guides.md`, `docs/reference.md`) with a
  README documentation map; universal quick start at the top of
  `INSTALL.md` (dated machine notes preserved below it); fixed stale
  absolute home path, broken relative links in `docs/ADVANCED.md`, and
  the `--help` pointer to `docs/ADVANCED.md`; `browser --help` no longer
  crashes. `evals/docs.test.mjs` now checks every relative doc link and
  reference coverage in `npm test`/CI.

## v0.1.3 — 2026-12-10

Rebuilt from the Z.ai session (2026-12-10):

- 1f8c3c9 feat(queue): 19-docs-changelog — validated small task for the loop
- 6a8a641 chore: executable bit on harness/run.mjs (npm bin linking)
- eed8312 docs: INSTALL rebuild results — Laya live, REA engines healthy on Linux
- 1da7129 fix(laya): serve local english checkpoint instead of re-downloading from Hub
- d586bdf fix(hook): ledger floors the block counter — state deletion/forgery no longer resets it
- a750317 docs: eight recipes, not five (docker/go/svelte shipped by queue task 01)
- bc62616 feat(laya): local stand-in gateway + one-command upstream setup
- d55675a feat(queue): verifier-gated chained work loop with waiting board
- 9e9b3dd feat(done): stop-hook enforcement so an agent cannot finish while checks fail
- 283a506 loop: 18-done-explain-ledger — Task: write `done explain` — print why the last block happened (verifier DONE_PASS)
- d9a2edf loop: queue state after the run — 0 passed, 1 parked
- 2c50c8c loop: 99-crash-resume-probe — Task: write the crash-resume probe (verifier DONE_PASS)
- 9945dca loop: 05-docs-loop-runbook — Task: write the loop runbook (verifier DONE_PASS)
- 6a91f6b loop: 04-docs-queue-law — Task: write the queue law document (verifier DONE_PASS)
- b837c84 loop: 03-smoke-verifier-rule — Task: write the rule statement to smoke.json (verifier DONE_PASS)
