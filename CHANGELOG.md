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

## Unreleased

- feat(cli) (2026-12-23): wired the zero-dependency toolkit into `harness/run.mjs`
  and the MCP server — `rag` (tokenize/bm25/rrf/chunk/rank/maxsim/embed),
  `model` (gguf/safetensors/tokenizer), `executors` (list/names/check/build),
  `tripwires` (list/check), `protocol` (openai/anthropic request/tool/sse/
  collect/retry), and `eval metrics` (pass-at-k/bootstrap-ci/text metrics).
  Docs in `docs/toolkit.md`; coverage in `evals/toolkit-cli.test.mjs`.
- fix(done) (2026-12-23): refreshed the locked `steroids.contract.json` to
  verify the live end-to-end gate (version, zero-dep rule, toolkit CLI, full
  eval suite) instead of a deleted worker probe; `done verify` → DONE_PASS.
- fix(cli) (2026-12-23): `evidence`/`compare` resolve helper scripts from the
  repo checkout first with `$HOME` fallback (portability outside host layout).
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
