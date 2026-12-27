# Scout status — 2026-12-21 (A01–A18)

One-page status for the 7-workstream swarm wave (CLM After-gate, Skills, Memory, Compare, MCP,
Judge, DX/CI) and its integration pass (the `after`/`mcp:join`/`eval compare`/`skill
import|export` CLI wiring on top of the already-landed v0.1.4 files).
Evidence = `node --test <file>` pass counts as of 2026-12-21 (this machine).
Links are repo-relative. `✅` = landed + verified, `⚠️` = landed but not pushed, `⬜` = not started.
Executed contract checks are the done authority; CLM ranking and Vega judging are advisory —
neither approves, overrides, nor flips a contract verdict.
Companion files: [scout-actions.json](scout-actions.json), [SCOUT-2026-12-19.md](SCOUT-2026-12-19.md).

| ID | Action | Status | Evidence (test names/counts) | What remains |
|---|---|---|---|---|
| A01 | Wire `.steroids/skills` + `.agents/skills` discovery into run.mjs | ✅ | `evals/skill-discovery.test.mjs` 8/8 — project roots, global roots, conflict rules | none — verified |
| A02 | Ship the missing `harness/mcp-server.mjs` (MCP tools over protocol) | ✅ | `evals/mcp-server.test.mjs` 8/8 — `basic_memory` tool registered, list/call/stdio initialize | none — verified |
| A03 | Join basic-memory over MCP instead of copying AGPL code | ✅ | `evals/mcp-join.test.mjs` 7/7, `evals/mcp-snapshots.test.mjs` 7/7 — hermetic fake stdio server, no Python/network. Live join verified on the dev machine: `mcp:join status` + `capabilities` exit 0 and list 19 tools / 84 resources / 4 prompts | `call`/`read`/`snapshot` server paths exercised via hermetic tests only; no basic-memory in CI, so the live path is unverified there — `mcp:join status` reports availability honestly |
| A04 | Port mem0/LangMem extraction + importance scoring into consolidation | ✅ | `evals/memory-importance.test.mjs` 7/7 | none — verified |
| A05 | Adopt Letta memory blocks and MemFS-style file layout | ✅ | `evals/memory-blocks.test.mjs` 5/5 | none — verified |
| A06 | Add temporal edges (`valid_at`/`invalid_at`) to the graph store | ✅ | `evals/graph-temporal.test.mjs` 5/5 — temporal rows land in the memory store | none — verified as tests, but the temporal-edge files are added locally (untracked), not committed or pushed |
| A07 | Land diff-scoped verification `--changed-since` (D8) after the contract handoff | ✅ | `evals/contract-v014.test.mjs` 9/9 — `--changed-since` runs only checks whose declared inputs changed; partial verdict never overwrites `latest.json` | none — verified |
| A08 | Adapt Codex execpolicy / sandbox approval rules into permissions/allowlist | ✅ | `evals/permissions.test.mjs` 4/4, `evals/tool-allowlist.test.mjs` 4/4 | none — verified |
| A09 | Complete hook-adapter coverage (OpenCode/Cline/Codex/Gemini/Aider) | ✅ | `evals/hook-adapters.test.mjs` 4/4 | none — verified |
| A10 | Same-LLM cross-harness comparison runner with shared fixtures | ✅ | `evals/compare-harnesses.test.mjs` 6/6 — bare false-dones, steroids loop resolves all, scripted offline | none — live arm (`COMPARE_LIVE=1` + `STEROIDS_EVAL_MODEL=<model>`) untested here (needs real model + gateway) |
| A11 | Capture MCP resources and prompts as evidence snapshots | ✅ | `evals/mcp-snapshots.test.mjs` 7/7 — bounded JSON snapshots, canonical-JSON hashes, fail-closed | none — verified |
| A12 | Skill import/export between `.steroids/skills`, `.agents/skills` and plugin dirs | ✅ | `evals/skill-import-export.test.mjs` 9/9 — roundtrip, collision/overwrite, dryRun, plugin dirs | none — CLI wiring (`skill import`/`export` in `run.mjs`) landed with this integration |
| A13 | Route llm-judge (V1) through Vega gateway + structured rubrics + score explain (V6) | ✅ | `evals/llm-judge-vega.test.mjs` 11/11 — Vega-routed rubric judge (`askChoice` from `harness/core/laya-core.mjs`), exit 3 unverifiable fail-closed; score explain (`evals/score-explain.mjs`: `explainScore` + `explainCodeEval`, wired as `eval code --explain` / `eval llm-judge --explain`) covered in the same file; docs in [llm-judge.md](llm-judge.md) | none — verified; live gateway path needs the local Vega server, tests inject `ask` |
| A14 | Add verify CI workflow, Docker runtime and Node CI matrix | ⚠️ | `.github/workflows/harness.yml` (node 22/24), `Dockerfile`, `.dockerignore` | CI/Docker files are added but **not committed or pushed** — CI will not run until the push; do not merge as green |
| A15 | Adopt release-gate and changelog-automation skills for docs/release checks | ✅ | `evals/release-check.test.mjs` 8/8 — release gate, VERSION/changelog gates | none — verified |
| A16 | Shortlist eval/memory/verification skills for harness skill loading | ✅ | 5 skills in `.steroids/skills/` (eval-harness, agent-eval, skill-scout, unified-memory, verification-loop); `evals/skill-import-export.test.mjs` 9/9 also covers the shortlist roundtrip | none — verified |
| A17 | CLI polish: zsh completions, watch loop, NO_COLOR, consistent --json | ✅ | `evals/cli-polish.test.mjs` 11/11, `evals/completions.test.mjs` 7/7 | none — verified |
| A18 | Clone policy and attribution: external clones under `~/Projects/scout`, zero-dep guard unchanged | ✅ | `docs/clone-policy.md`; `evals/deps.test.mjs` 8/8 — zero-dep guard unchanged | none — verified |

## CLM After-gate

Wired — advisory only (`evals/clm-after.test.mjs` 16/16 + `evals/clm-trajectory.test.mjs` 3/3, incl. a live real-GGUF ranking test that skips cleanly when the venv/checkpoint/encoder is absent). `node harness/run.mjs after` exposes `--status` (availability, no model load, exit 0/3), `--after <verify.json>` (attaches the advisory ranking to an executed contract result; echoes the verdict and never flips it), and the default `--state` + `--candidate` ranking; `clm-rate.mjs` grew the same `--status`/`--after` modes; `harness/core/after-gate.mjs` provides availability + advisory ranking; `doctor --json` carries a `clm` availability field. Docs: [after-gate.md](after-gate.md). The executed done-contract remains the single source of truth for "done"; CLM never approves or overrides it.

## Note on A06/A14 (the honest caveat)

CI/Docker files (`.github/workflows/harness.yml` with the Node [22,24] matrix, locked `done verify` job and Docker runtime job; `Dockerfile`; `.dockerignore`) are added but **not committed or pushed** — CI will not run until the push, so the A14 green claim is **not yet real**. Likewise the A06 graph-temporal files (`harness/core/memory.mjs`, `evals/graph-temporal.test.mjs`) are local additions not committed. Nothing in this wave claims a CI pass, a same-model win, or a "smartest harness" title; executed checks decide done.

## Integration in this pass

- `after` top-level case: `--status`, `--after <verify.json>`, default ranking; usage 64, unavailable 3, ranked 0.
- `skill import` / `skill export` CLI wiring (`exit 2` on conflicts or total failure, `exit 1` on partial skips, plus `evals/skill-import-export.test.mjs` guards).
- `eval run --suite compare`, `eval llm-judge` (runLLMJudgeCli), `eval code --explain` (runCodeExplainCli), `mcp:join status/capabilities/tools/resources/prompts/templates/call/read/snapshot`.
- Completion files, reference docs, scout table and `package.json` (`test:compare`, `compare:harnesses`, widened `test:clm`).
