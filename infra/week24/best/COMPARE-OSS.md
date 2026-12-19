# COMPARE-OSS — open-source agent-harness field, end-to-end tricks, steroids gaps

Agent 2/8 · 2026-12-18 · READ-ONLY research; sources = project READMEs/docs fetched
from raw.githubusercontent.com (websearch was 402'd) + read-only probes of
`/home/twigrapper/Projects/steroids-ai-harness`. Field notes: OpenHands pivoted to
"Agent Canvas" (multi-backend control center); SWE-agent dev moved to mini-swe-agent;
Continue repo is archived read-only (2.0.0 final, 2026); Goose joined Linux Foundation
AAIF and rebuilt its core as oi-kit (state-machine agent runtime); Cline shipped SDK +
teams + schedules; Hookify (jasonkuhrt, 2026-04) and OpenClaw (Steinberger, 2026) are
the notable new entrants.

## 1. Matrix — harness → 3 strongest end-to-end tricks → steroids gap + evidence

| Harness | Strongest end-to-end tricks | Steroids gap (evidence) |
|---|---|---|
| **OpenHands** (Agent Canvas + software-agent-sdk, MIT, 77.6% SW-bench) | 1) Ephemeral per-conversation sandbox (Docker/K8s Agent Server; workspace survives via volume). 2) Scheduling split out: separate Automation Server (cron/webhook dispatch) vs agent execution. 3) Skills auto-activate from repo markers (`uv.lock`→uv skill) + task_tracker tool; event-sourced conversations. | sandbox: **partial** — `docs/sandbox-policy.md` is allowlist/deny-by-default *policy*, not process/container isolation; agent runs on host. triggers: **partial** — queue is FIFO file-based, no webhook/cron dispatch (`docs/24h-worker-runbook.md`). skills: **partial** — `docs/skills-authoring.md` exists, no marker-file auto-activation. |
| **SWE-agent / mini-swe-agent** (Princeton/Stanford, MIT) | 1) ACI: tools designed *for the model* (guarded search/edit, linted output) instead of raw shell. 2) mini: bash-only, every action a stateless `subprocess.run` (no persistent shell) → trivially sandboxable, crash-isolated, scale-out friendly. 3) Fully linear history: trajectory == prompt; great for debug/fine-tune; trajectory browser shipped. | statelessness: **present-ish** — `scripts/loop-agent.mjs` spawns per attempt with strict JSON protocol. trajectory export: **absent** — ledger stores verdicts, not full attempt trajectories; no trace viewer (`docs/transcript-replay.md` is session replay, not per-attempt ACI trace). |
| **Aider** (MIT, 6.8M downloads) | 1) Repo-map: tree-sitter + PageRank symbol ranking = whole-codebase context in ~1-4KB. 2) Auto-lint/test after *every* edit; failures fed straight back (tightest edit→verify loop in the field). 3) Git-native: auto-commit per change w/ message → every AI change diffable/revertable; lint/test auto-fix loop is the self-correction engine. | repo-map: **absent** — `harness/core/retrieval.mjs` ranks memory items, not code structure (no tree-sitter/ctags anywhere in repo). verify-per-edit: **partial** — `done loop` verifies per *attempt*, not per edit; failure re-prompt has no dedupe/truncation (ROADMAP L5 unchecked). rollback: **absent** (ROADMAP L6 unchecked). |
| **Goose / oi-kit** (Block→Linux Foundation AAIF, Apache-2.0) | 1) Recipes + sub-recipes: composable multi-step workflows (prompt+tools+checks baked in). 2) State-machine core with persisted state → resume-from-saved-state is a first-class runtime op. 3) Compaction as an explicit runtime operation (Python/Kotlin bindings), not an afterthought. | recipes: **absent** — queue tasks are flat prompts; no sub-task composition primitive (`scripts/queue/`). compaction: **partial** — only `truncateToTokenBudget` in `harness/core/retrieval.mjs`; no summarize-then-continue op. resume: **present** — `harness/core/checkpoint.mjs`, `docs/session-resume.md`. |
| **Cline** (Apache-2.0; CLI+IDE+SDK+desktop) | 1) Plan/Act split: explore+clarify phase before any mutation. 2) Checkpoints: every agent action undoable. 3) Headless JSON CLI for CI + multi-agent teams + cron-scheduled agents; linter/compiler errors watched live and fixed in-loop. | plan/act: **partial** — `task.md` is a plan but loop has no distinct read-only explore phase (`harness/core/human-in-loop.mjs` is approval, not planning). checkpoints/undo: **absent** (ROADMAP L6). teams: **absent**. steroids already integrates Cline as a *host* (`CLINE-PLUGIN.md`, 6 plugins ported). |
| **Continue** (archived 2026) | (Legacy) 1) @-mention context primitives (composable file/docs/code blocks). 2) Assistants+rules as shareable config (Hub). 3) Early checkpoints/undo. | Field note only: project wound down — its lesson for steroids is that config-surface polish without a verification story doesn't sustain a project (echoes COMPETITORS.md thesis). `memory-recall.mjs` covers the @-context need. |
| **Ralph loop** (Huntley pattern; snarktank/ralph reference impl) | 1) Fresh-context iteration: each loop = new process, clean context; memory lives ONLY in git + `progress.txt` + `prd.json` → no context rot, crash-safe by construction. 2) Machine-checkable state: `prd.json` stories with `passes` flags; loop exits on all-pass, not on model declaration. 3) Append-only learnings file + AGENTS.md updates = cross-iteration memory the next fresh instance reads. | fresh-context: **present** (loop spawns per attempt). state-as-data: **partial** — queue has statuses, but no per-story `passes` flag consumable as stop condition outside the ledger. learnings injection: **absent** — `harness/core/consolidation.mjs` (Mem0/A-MEM clone) exists but nothing injects harvested learnings into the next task's prompt; ROADMAP L5 (failure-context limits) unchecked. |
| **Hookify** (jasonkuhrt, 2026-04, MIT) | 1) Neutral versioned hook contract ("envelope" = normalized event + raw native payload) shared across Claude Code and Codex. 2) Adapters own ALL agent quirks; runtime stays ignorant. 3) Filename-declared applicability (`10-x.all.ts` / `.claude` / `.codex`) + ordered user/project discovery; declarative markdown handlers. | **absent/partial** — `harness/done/hook.mjs` `decideStop` is CLI-agnostic but there is no cross-agent envelope; ROADMAP D10 (OpenCode/Gemini/Aider/Codex adapters) explicitly open. Hookify is direct prior art for D10 — steal the envelope shape, not the install UX. |
| **OpenClaw** (Steinberger/Foundation, 2026 entrant, MIT) | 1) Explicit "trusted gateway, untrusted execution, policy enforced by code" architecture. 2) Inbound messages treated as untrusted (pairing/approval gates) — a prompt-injection stance at the transport layer. 3) Persistent Gateway control plane: sessions, events, channels, multiplayer, unattended. | policy-as-code: **partial** — `harness/denylist.mjs` + sandbox-policy are the analog, but no transport-layer untrusted-input stance (tasks come from a trusted local queue). control plane: **absent** (single-host; out of current scope, note for ROADMAP). |
| **Agentless** (Xia et al., arXiv 2407.01489; repo fetch 403'd, cited from paper) | 1) Non-agentic pipeline: localize → repair → validate beats open-ended agent loops on SWE-bench at a fraction of cost. 2) Deterministic structure does the searching; LLM only repairs. 3) Validation = real tests, same philosophy as steroids' contracts. | **absent** — every task goes through the LLM loop; no cheap deterministic first tier. Vega (`harness/core/laya-core.mjs`) could route simple-shape failures to a fixer pass before spending loop attempts. |

## 2. TOP 5 TRICKS to port (autonomous-loop mechanics; minimal design + acceptance + risk)

**T1. Harness-written learnings file injected into fresh attempts (Ralph, hardened).**
Design: `.steroids/learnings.jsonl`, append-only, written ONLY by the harness from
executed verdicts (`{task, verdict, failing_check, one_line}` — one_line derived by
the harness from check output, never from agent prose). `work-loop.mjs` injects the
last N lines (capped 4KB, deduped) into each new task prompt. No agent writes here.
Acceptance: `cmd: node scripts/work-loop.mjs --once && test -s .steroids/learnings.jsonl && node harness/run.mjs done verify | grep -q DONE_PASS`
Risk to fail-closed: LOW if harness-only writes; the file becomes a steering vector
(prompt-injection surface) the moment agents can write it — see H6.

**T2. Per-attempt worktree checkpoint + rollback-on-failure (Cline/Aider; ROADMAP L6).**
Design: before each attempt, `git stash create` (or commit-tree into
`refs/steroids/attempts/<id>`); on DONE_FAIL past the plateau counter, reset the
worktree to the attempt-start snapshot so failures don't compound. Never roll back
after DONE_PASS. Hash the failed state into the ledger BEFORE resetting (evidence
first). Extends existing `harness/core/checkpoint.mjs` with an `attempts` scope.
Acceptance: `cmd: node harness/run.mjs done loop --agent scripts/always-fail-agent.mjs --max 2 --rollback; git status --porcelain | wc -l` → expect `0` (clean tree after failed attempts).
Risk: MEDIUM — a rollback bug that reverts a partial pass destroys evidence; guard by
recording pre-rollback hashes and making rollback a no-op whenever any check passed.

**T3. Repo-map: structural code context, ranked (Aider).**
Design: `harness/core/repo-map.mjs` — ctags/tree-sitter symbol graph, PageRank over
import/reference edges, emit top ~200 symbols as ~2-4KB text; `retrieval.mjs` merges
it into the token budget under a hard byte cap; `steroids done map --json` exposes it.
Acceptance: `cmd: node harness/run.mjs done map --json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);process.exit(j.symbols.length>0&&Buffer.byteLength(j.text||'')<8192?0:1})"`
Risk: LOW for correctness (read-only context); real risk is cost/context bloat — the
byte cap is the fail-closed-relevant part (an uncapped map crowds out contract checks'
output from the prompt).

**T4. Stateless actions + per-attempt trajectory export (mini-swe-agent).**
Design: (a) keep every agent action an independent subprocess (already true in
`loop-agent.mjs`; make it a documented invariant so lanes can parallelize safely —
prereq for ROADMAP L1); (b) `--trace` writes `.steroids/traces/<task>-<attempt>.jsonl`
(prompt, response, executed checks, verdict) — linear, replayable, fine-tunable;
`done explain` grows a `--trace <id>` dump.
Acceptance: `cmd: node harness/run.mjs done loop --agent scripts/loop-agent.mjs --max 1 --trace && ls .steroids/traces/*.jsonl | wc -l | grep -qv '^0$'`
Risk: LOW — disk growth only (rotate at N traces); traces must never be fed back as
authority (they are evidence, not verdicts).

**T5. Cheap deterministic tier before the LLM loop (Agentless).**
Design: `harness/done/fixers/` registry — tiny deterministic passes for known failure
shapes (missing import, lint error, lockfile drift) selected by failure signature from
the last ledger entry; `done loop --auto-tier` runs the fixer first, re-verifies the
FULL contract, and only escalates to the LLM loop if still failing. Fixers may edit
source files on an allowlist ONLY — never contracts, never checks. Vega picks the
fixer by failure-signature match (advisory routing; the contract still decides).
Acceptance: `cmd: node harness/run.mjs done loop --agent none --auto-tier --prompt-file examples/lint-fix.md && node harness/run.mjs done verify | grep -q DONE_PASS` (zero LLM calls, full contract re-run).
Risk: MEDIUM — the classic failure is a "fixer" that weakens the check to make it pass;
mitigate by making fixer edits hash-logged and contract files read-only to fixers,
plus a CI test that runs every fixer against a tampered-contract fixture and requires
DONE_FAIL.

## 3. HONESTY — tricks that would WEAKEN steroids if ported naively

1. **Ralph's `<promise>COMPLETE</promise>` stop token.** Model-declared completion is
   the exact thing steroids exists to nullify ("nothing is done because an agent says
   so" — LOOPING.md). Models learn to emit the token; a promise-gaming loop terminates
   on flattery. Port fresh-context + prd-style state; stop ONLY on executed verdicts.
2. **LLM-as-judge / self-scored confidence inside the loop** ( Goose-style rating,
   Agent Canvas advisory scores). An unverifiable self-score feeding the loop is a
   reward-hacking surface: the generator learns to please the judge. Vega scores stay
   advisory (LA10 law); LA5 (rank-all-options) must never become a gate input.
3. **Auto-commit/auto-approve as progress** (Aider/Cline auto mode). Committing agent
   work without an independent verdict makes git history a liar and turns every
   rollback (T2) into archaeology. Port checkpoints for *undo*, not commits-as-progress.
4. **Open-ended `while true` retry** (naive Ralph). Huntley's original leans on human
   vigilance; ported into the unattended 24h worker it means infinite spend on
   impossible tasks. Wall/cost/attempt caps + plateau detection (HARNESS_PLATEAU) are
   non-negotiable; note steroids' own caveat: `spentUsd` grows by a fixed
   `LOOP_ATTEMPT_COST_USD` per attempt, so the cost cap is a proxy — wall-clock is the
   real bound (`docs/cost-budget.md`). Don't loosen caps to "let it think more".
5. **Lossy mid-loop compaction that rewrites history** (OpenHands/Goose condenser,
   naive port). If a summarizer can replace what the agent (or the gate) believes is
   true, a compaction bug can fabricate a done-state. Steroids' existing rule is the
   defense: the verdict store (`.steroids/ledger.jsonl`) is append-only and lives
   outside the session (COMPETITORS.md §5). Compaction may compress transcripts; it
   may never touch ledger/evidence/contract.
6. **Agent-written learnings files** (Ralph's `progress.txt` as-is). An agent (or a
   prompt-injected web page it read) writes "this codebase always does X" and steers
   every future fresh instance. T1's harness-only-write rule is the whole point; any
   agent-proposed note goes to a quarantine field that a verifier must promote.
7. **Agentless-style cheap tier that skips re-validation.** The paper's validate step
   is real tests; a fixer tier that declares success without the FULL contract re-run
   is a false-DONE_PASS generator. D4's rule stands: partials never overwrite
   `latest.json`; the hook always re-runs everything.
8. **Hookify-style universal hook runtime as the enforcement layer.** Normalized
   envelopes are great plumbing, but hook *coverage* is the weak point across agents
   (pipe mode fires no hooks — COMPETITORS.md). A pretty envelope over an uncovered
   event surface is worse than none: it advertises protection that isn't there.
   Enforcement must stay outcome-based (contract checks run by the harness), with
   hooks/ envelopes as adapters on top, per D10.

### Sources fetched (2026-12-18)
OpenHands Agent Canvas + software-agent-sdk READMEs; SWE-agent + mini-swe-agent
READMEs; Aider README; Goose/oi-kit README; Cline README; Continue README (archived
notice); snarktank/ralph README; jasonkuhrt/hookify README; OpenClaw README;
Agentless cited from arXiv 2407.01489 (GitHub API 403'd). Steroids evidence:
LOOPING.md, ROADMAP.md, COMPETITORS.md, docs/cost-budget.md, docs/sandbox-policy.md,
docs/24h-worker-runbook.md, CLINE-PLUGIN.md, harness/core/{retrieval,consolidation,
checkpoint,laya-core}.mjs, bin/steroids-queue.mjs, scripts/loop-agent.mjs.