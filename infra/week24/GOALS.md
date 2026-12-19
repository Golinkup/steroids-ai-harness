# Week-24 Goal Catalog — steroids-ai-harness worker

Generated 2026-12-18 by a READ-ONLY analysis session (no worker/brain/queue code touched,
no services restarted, no LLM calls, no git mutations). Source state at generation time:
feeder-state.json nextIndex=7 (queue-day4-1..7 fed: gate-cache doc, gate-cache test,
fingerprint doc, task-fingerprint test, lease-heartbeat doc, lease-ttl test,
brain-adapter doc); git HEAD 6d44742 with a dirty tree (worker/feeder/docs uncommitted).

**Counts: 111 goals — 63 docs + 32 tests in the core pool (day5..day11), plus 16 optional-tier goals (drop first).**
At the feeder's 85-min pacing the core pool feeds ~5.6 days; core + optional ~7.8 days.

## How to splice into the feeder

The pool lives in `bin/steroids-feeder.mjs` as `POOL = [[goal, checks], ...]` mapped to
ids `queue-day4-N`. To use this catalog:

1. Append entries as `[goal, checks]` pairs and renumber ids as `queue-day5-1 ...`
   (or keep dayN ids verbatim — the feeder only requires uniqueness).
2. **CAVEAT (do not fix silently):** `day4Inflight()` filters in-flight ids by the
   hardcoded prefix `queue-day4-`. Goals fed under `queue-day5-*` ids will NOT be
   seen by the one-in-flight guard or the feeder's exhaustion logic unless that
   prefix filter is widened. Flagged, not changed (read-only mandate).
3. The 19 remaining existing pool items (queue-day4-8..26) are ALREADY owned by the
   feeder. This catalog deliberately shares ZERO target files with any of the pool's
   26 targets or with any file already on disk (verified by diff at generation time).
   Feeding both pools in one week is collision-safe by construction.

## Check format and shared rules

- Every check is `cmd: <absolute-path shell>`; exit 0 = pass. No check runs
  `run.mjs gate`, `laya-rate`, any LLM call, network, or service control
  (circularity/auto-reject rule respected).
- **DOC goals** create exactly one new `docs/*.md`:
  1. `wc -l` ≥ 40 lines (the established day4 threshold);
  2. every keyword present (`grep -qi`, joined with `&&`);
  3. **no `/home/` absolute paths** (`! grep -q /home/`) — repo-relative or `~/`
     paths only. This pre-empts the most common `evals/docs.test.mjs` failure.
- **DOC goals must also** (goal text, not checkable per-goal): use only relative
  markdown links that resolve to existing files (docs.test.mjs enforces this
  suite-wide), and keep content accurate to the named source — keyword-satisfying
  filler is the top quality risk (see Risks).
- **TEST goals** create exactly one new `evals/*.test.mjs`:
  1. `node --test <abs file>` exits 0;
  2. keyword present;
  3. ≥ 3 top-level `test(` calls (`grep -c '^test('`).
- **TEST goals must also** (goal text): be self-contained — no network, no LLM,
  no spawning the harness or servers; set `process.env.HOME` to a temp dir BEFORE
  importing modules that touch HOME; use plain top-level `test()` calls; and must
  also survive `node --check` and oxlint (CI runs `oxlint --deny-warnings`).
- Effort flags: **S** ≈ light source (<~100 lines) or simple doc; **M** ≈ the 85-min
  window; **L** = heavy (>~350 source lines or exhaustive inventory) — may exceed one
  window and rely on done-loop retry rounds.

## Parallel-safety guarantee

No two goals write the same file: every goal creates exactly ONE new file, and all
111 targets are distinct from each other, from all existing `docs/` and
`evals/` files, and from all 26 feeder-pool targets (incl. the 6 pool items whose
targets already exist on disk — see Risks). Goals can run in any order, in parallel
where the queue allows, without write conflicts.

## day5 — 14 goals (14 docs, 0 tests)

### day5-1 · docs/queue-cli.md · L
- **Goal:** Create docs/queue-cli.md: CLI reference for bin/steroids-queue.mjs — every subcommand (add, approve, claim, tick, seal, repin, pin, backlog, status, list), its flags, exit codes, and how auto-approve/pin interact. Complements docs/queue-law.md (leases/law) by documenting the command surface. Do not edit queue-law.md.
- **Source (read-only input):** bin/steroids-queue.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md) -ge 40`
  - `cmd: grep -qi queue /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md && grep -qi approve /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md && grep -qi tick /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md && grep -qi repin /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md`

### day5-2 · docs/browser-agent.md · M
- **Goal:** Create docs/browser-agent.md: module reference for harness/browser-agent.mjs — ask(), buildDecisionInput() (1-based criteria, maxOptions cap, DONE option), decide() action/element/label shape, action timeout, and how the Vega gate (route/abstain/confidence) wraps replies. Cross-reference docs/vega-gating-audit.md for the gating audit instead of repeating it.
- **Source (read-only input):** harness/browser-agent.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md) -ge 40`
  - `cmd: grep -qi browser /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md && grep -qi vega /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md && grep -qi abstain /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md && grep -qi criteria /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md`

### day5-3 · docs/auto-rate.md · M
- **Goal:** Create docs/auto-rate.md: document harness/auto-rate.mjs — rateTask execution, TAP output, why gate/laya-rate checks are rejected as circular, why prose checks are waiting-human not zero, and how ledger rows record executed provenance.
- **Source (read-only input):** harness/auto-rate.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md) -ge 40`
  - `cmd: grep -qi rate /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md && grep -qi tap /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md && grep -qi circular /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md && grep -qi ledger /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md`

### day5-4 · docs/doctor.md · S
- **Goal:** Create docs/doctor.md: document harness/doctor.mjs — the checks it runs (core files, gate cache freshness, MCP tools, node version), ready vs degraded verdicts, --json schema, and exit codes (0 ready, 1 degraded).
- **Source (read-only input):** harness/doctor.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md) -ge 40`
  - `cmd: grep -qi doctor /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md && grep -qi ready /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md && grep -qi degraded /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md && grep -qi verdict /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md`

### day5-5 · docs/work-loop.md · L
- **Goal:** Create docs/work-loop.md: module reference for scripts/work-loop.mjs — one-run-per-claim execution, round/attempt caps, wall-clock and cost budget guards, verifier integration, and feedback injection of previous failures. Complements docs/loop-runbook.md (operations) and docs/24h-worker-runbook.md (service); do not edit those.
- **Source (read-only input):** scripts/work-loop.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md) -ge 40`
  - `cmd: grep -qi loop /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md && grep -qi round /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md && grep -qi verifier /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md && grep -qi budget /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md`

### day5-6 · docs/plugin-completion-loop.md · L
- **Goal:** Create docs/plugin-completion-loop.md: document harness/plugins/completion-loop.js — gatePasses() fail-closed logic, the NOT VERIFIED latch, drain-behind-gate ordering, buildLessons injection into context, and the quiet context output rules.
- **Source (read-only input):** harness/plugins/completion-loop.js
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md) -ge 40`
  - `cmd: grep -qi plugin /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md && grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md && grep -qi drain /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md && grep -qi lesson /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md`

### day5-7 · docs/mcp-resources.md · L
- **Goal:** Create docs/mcp-resources.md: document the MCP surface — mcp/resources.mjs resource catalog and MCPPrompts, steroids-mcp.mjs stdio server, tool names/shapes (steroids_memory_* and friends), and how agents discover them. CLINE-PLUGIN.md covers the Cline port; do not duplicate it.
- **Source (read-only input):** mcp/resources.mjs, steroids-mcp.mjs, mcp/prompts.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md) -ge 40`
  - `cmd: grep -qi mcp /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md && grep -qi resource /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md && grep -qi prompt /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md && grep -qi tool /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md`

### day5-8 · docs/sim-ledger.md · M
- **Goal:** Create docs/sim-ledger.md: document sim-ledger.mjs — SIM ledger rows, problem records, resolution flow, and how the gate/status surface open SIM problems.
- **Source (read-only input):** sim-ledger.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md) -ge 40`
  - `cmd: grep -qi sim /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md && grep -qi ledger /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md && grep -qi problem /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md && grep -qi row /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md`

### day5-9 · docs/laya-gateway.md · M
- **Goal:** Create docs/laya-gateway.md: document laya-local-gateway.mjs — /health honesty about the SDK, /v1/systemone and /v1/vision routes, structured 503s in no-SDK mode so the harness falls back, bad-JSON 400s, and stand-in labelling.
- **Source (read-only input):** laya-local-gateway.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md) -ge 40`
  - `cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md && grep -qi gateway /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md && grep -qi health /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md && grep -qi 503 /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md`

### day5-10 · docs/laya-rate.md · M
- **Goal:** Create docs/laya-rate.md: document laya-rate.mjs — how answers are rated, confidence handling, abstain/review rejection, and why this script is never itself used as a gate check (circularity). Documentation only: the checks for this goal must not execute laya-rate.
- **Source (read-only input):** laya-rate.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md) -ge 40`
  - `cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md && grep -qi rate /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md && grep -qi confidence /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md && grep -qi abstain /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md`

### day5-11 · docs/visual-compare.md · M
- **Goal:** Create docs/visual-compare.md: document visual-compare.mjs — image comparison modes, pixel/parity computation, what counts as a real match, and how results feed evidence honesty rules.
- **Source (read-only input):** visual-compare.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md) -ge 40`
  - `cmd: grep -qi compare /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md && grep -qi pixel /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md && grep -qi parity /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md && grep -qi diff /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md`

### day5-12 · docs/queue-state-machine.md · S
- **Goal:** Create docs/queue-state-machine.md: document scripts/queue-state.mjs — the task state machine (todo → claimed → working → verifier_pass → done / parked), which events are legal from each state, that done is reachable ONLY through verifier_pass, agent_done is a no-op, and done is terminal.
- **Source (read-only input):** scripts/queue-state.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md) -ge 40`
  - `cmd: grep -qi state /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md && grep -qi verifier_pass /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md && grep -qi parked /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md && grep -qi terminal /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md`

### day5-13 · docs/rules.md · S
- **Goal:** Create docs/rules.md: document harness/core/rules-core.mjs — CORE_RULES (invariant half) vs rules-domain.md (domain half read fresh per call), rulesSnippet() composition, and why the split exists (improvement loops may edit only the domain half).
- **Source (read-only input):** harness/core/rules-core.mjs, harness/core/rules-domain.md
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md) -ge 40`
  - `cmd: grep -qi rules /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md && grep -qi domain /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md && grep -qi snippet /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md`

### day5-14 · docs/done-verify.md · L
- **Goal:** Create docs/done-verify.md: module reference for harness/done/verify.mjs — check execution, retry with recorded attempts, weak-check warnings, backoff, artifacts rendering, and exit codes (0 DONE_PASS, 1 DONE_FAIL, 3 DONE_UNVERIFIABLE, 4 DONE_TAMPERED, 2 no contract).
- **Source (read-only input):** harness/done/verify.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md) -ge 40`
  - `cmd: grep -qi verify /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md && grep -qi retry /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md && grep -qi weak /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md && grep -qi exit /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md`

## day6 — 14 goals (14 docs, 0 tests)

### day6-1 · docs/done-cli.md · M
- **Goal:** Create docs/done-cli.md: module reference for harness/done/cli.mjs — init/verify/status/lock/unlock/install/reset subcommand wiring, flag handling, and the ESCALATED status output naming failing checks plus the smallest human step.
- **Source (read-only input):** harness/done/cli.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md) -ge 40`
  - `cmd: grep -qi done /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md && grep -qi init /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md && grep -qi lock /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md && grep -qi status /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md`

### day6-2 · docs/done-explain.md · S
- **Goal:** Create docs/done-explain.md: document harness/done/explain.mjs — how it explains the last done block (failing checks, output tails, stage ladder) and when to reach for it after a DONE_FAIL.
- **Source (read-only input):** harness/done/explain.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md) -ge 40`
  - `cmd: grep -qi explain /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md && grep -qi verdict /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md && grep -qi failure /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md`

### day6-3 · docs/plugin-laya-advisor.md · M
- **Goal:** Create docs/plugin-laya-advisor.md: document harness/plugins/laya-advisor.js — when the Laya advisor hook fires, the below-60% mute rule, what it injects, and why it never dumps memory recall.
- **Source (read-only input):** harness/plugins/laya-advisor.js
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md) -ge 40`
  - `cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md && grep -qi advisor /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md && grep -qi hook /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md && grep -qi mute /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md`

### day6-4 · docs/plugin-laya-reasoner.md · M
- **Goal:** Create docs/plugin-laya-reasoner.md: document harness/plugins/laya-reasoner.js — the reasoning prompt shape, how Laya suggestions are surfaced to the agent, and its failure modes.
- **Source (read-only input):** harness/plugins/laya-reasoner.js
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md) -ge 40`
  - `cmd: grep -qi reasoner /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md && grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md && grep -qi prompt /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md`

### day6-5 · docs/plugins-index.md · M
- **Goal:** Create docs/plugins-index.md: one section per shipped plugin (completion-loop, context-hygiene, enforcement, laya-advisor, laya-reasoner, observability) — purpose, hook events, config — plus the harness/plugins ↔ plugins/opencode mirror relationship and the drift risk between the two copies (their completion-loop.js already differ slightly).
- **Source (read-only input):** harness/plugins/*.js, plugins/opencode/*.js
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md) -ge 40`
  - `cmd: grep -qi plugin /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md && grep -qi mirror /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md && grep -qi opencode /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md`

### day6-6 · docs/standard-tool.md · M
- **Goal:** Create docs/standard-tool.md: document harness/tools/standard-tool.mjs — the idempotent/annotated/versioned tool wrapper, schema declaration, agent-readable errors, and how tools enter the MCP surface.
- **Source (read-only input):** harness/tools/standard-tool.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md) -ge 40`
  - `cmd: grep -qi tool /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md && grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md && grep -qi annotation /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md && grep -qi version /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md`

### day6-7 · docs/evidence.md · M
- **Goal:** Create docs/evidence.md: module reference for harness/evidence.mjs — evidence record lifecycle, task/session binding, re-validation of current files (byte changes detected), imageProofs fabrication rules, and parity computation. Angle: records and lifecycle — the manifest/pack angle belongs to the separate evidence-pack doc; do not duplicate it.
- **Source (read-only input):** harness/evidence.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md) -ge 40`
  - `cmd: grep -qi evidence /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md && grep -qi record /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md && grep -qi session /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md && grep -qi parity /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md`

### day6-8 · docs/lessons.md · M
- **Goal:** Create docs/lessons.md: document harness/lessons.mjs — mineGateFails/recordGateFail/readJsonl, buildLessons scoping by taskId, and how repeated identical failures render as BLOCKED (counts, not vibes).
- **Source (read-only input):** harness/lessons.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md) -ge 40`
  - `cmd: grep -qi lessons /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md && grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md && grep -qi blocked /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md && grep -qi mine /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md`

### day6-9 · docs/vm-lessons.md · M — DROPPED (wave-9): vm-lessons.mjs retired from plan (orphan verdict: docs about unused code); do not resurrect on regen
- **Goal:** Create docs/vm-lessons.md: document harness/vm-lessons.mjs — VM-side lesson mining, its ledger sources, and how it differs from harness/lessons.mjs.
- **Source (read-only input):** harness/vm-lessons.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/vm-lessons.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/vm-lessons.md) -ge 40`
  - `cmd: grep -qi vm /home/twigrapper/Projects/steroids-ai-harness/docs/vm-lessons.md && grep -qi lessons /home/twigrapper/Projects/steroids-ai-harness/docs/vm-lessons.md && grep -qi ledger /home/twigrapper/Projects/steroids-ai-harness/docs/vm-lessons.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/vm-lessons.md`

### day6-10 · docs/probe.md · S
- **Goal:** Create docs/probe.md: document harness/probe.mjs — what a probe captures (runs, outputs), where probe results land, and how probes feed gate/lessons inputs.
- **Source (read-only input):** harness/probe.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md) -ge 40`
  - `cmd: grep -qi probe /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md && grep -qi capture /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md && grep -qi run /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md`

### day6-11 · docs/ctx-shim.md · S
- **Goal:** Create docs/ctx-shim.md: document harness/ctx-shim.mjs — the context shim's role between agent sessions and harness state, what it injects, and its boundaries.
- **Source (read-only input):** harness/ctx-shim.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md) -ge 40`
  - `cmd: grep -qi context /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md && grep -qi shim /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md && grep -qi session /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md`

### day6-12 · docs/error-chain.md · S
- **Goal:** Create docs/error-chain.md: document harness/core/error-chain.mjs — per-session error tracking (recordToolResult), lastErrorFile/Time/Count state, and how it enforces the never-stack-an-error rule.
- **Source (read-only input):** harness/core/error-chain.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md) -ge 40`
  - `cmd: grep -qi error /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md && grep -qi chain /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md && grep -qi diagnose /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md`

### day6-13 · docs/payload-shape.md · S
- **Goal:** Create docs/payload-shape.md: document harness/core/payload-shape.mjs — the payload shapes it validates/normalizes, why they exist, and their failure behaviour.
- **Source (read-only input):** harness/core/payload-shape.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md) -ge 40`
  - `cmd: grep -qi payload /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md && grep -qi shape /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md && grep -qi validate /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md`

### day6-14 · docs/gate-core.md · S
- **Goal:** Create docs/gate-core.md: document harness/core/gate-core.mjs — activeState() reuse of evals/harness-score.mjs, GATE OPEN/CLOSED text construction, describeGate, and the 15-minute TTL constant. Angle: gate text/state — cache semantics live in docs/gate-cache.md; do not duplicate it.
- **Source (read-only input):** harness/core/gate-core.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md) -ge 40`
  - `cmd: grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md && grep -qi threshold /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md && grep -qi active /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md`

## day7 — 14 goals (14 docs, 0 tests)

### day7-1 · docs/laya-core.md · M
- **Goal:** Create docs/laya-core.md: document harness/core/laya-core.mjs — the shared Laya router client (harness/OpenCode/Cline), ensureServer() boot-with-timeout behaviour, /v1/systemone usage, and the ~/.laya-checkins.jsonl checkin log.
- **Source (read-only input):** harness/core/laya-core.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md) -ge 40`
  - `cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md && grep -qi router /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md && grep -qi checkin /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md && grep -qi server /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md`

### day7-2 · docs/clm-rate.md · M
- **Goal:** Create docs/clm-rate.md: document clm-rate.mjs — CLM head ranking of candidates, input/output shapes, and its place in the evaluation ladder (Tier 3 compute per docs/inventory-2026-12-11.md).
- **Source (read-only input):** clm-rate.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md) -ge 40`
  - `cmd: grep -qi clm /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md && grep -qi rank /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md && grep -qi head /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md && grep -qi score /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md`

### day7-3 · docs/clm-trajectory.md · M
- **Goal:** Create docs/clm-trajectory.md: document clm-trajectory.py — trajectory encoding, the fake-embedder wiring used in tests, and why a missing encoder exits 3 unverifiable instead of faking a ranking.
- **Source (read-only input):** clm-trajectory.py
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md) -ge 40`
  - `cmd: grep -qi clm /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md && grep -qi trajectory /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md && grep -qi embed /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md && grep -qi rank /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md`

### day7-4 · docs/gate-explain.md · S
- **Goal:** Create docs/gate-explain.md: document the root gate-explain.mjs tool — what it explains about a gate verdict, its inputs, and how it differs from harness/done/explain.mjs.
- **Source (read-only input):** gate-explain.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md) -ge 40`
  - `cmd: grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md && grep -qi explain /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md && grep -qi verdict /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md`

### day7-5 · docs/harness-shot.md · M
- **Goal:** Create docs/harness-shot.md: document harness-shot.mjs — screenshot capture for harness sessions, size/viewport handling, output paths, and how shots become evidence.
- **Source (read-only input):** harness-shot.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md) -ge 40`
  - `cmd: grep -qi shot /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md && grep -qi capture /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md && grep -qi render /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md`

### day7-6 · docs/laya-server.md · S
- **Goal:** Create docs/laya-server.md: document laya-server.mjs and laya-server-fitted.mjs — what each serves, model/weights expectations, and when to use the fitted variant.
- **Source (read-only input):** laya-server.mjs, laya-server-fitted.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md) -ge 40`
  - `cmd: grep -qi server /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md && grep -qi model /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md && grep -qi weights /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md`

### day7-7 · docs/vm-tools.md · S
- **Goal:** Create docs/vm-tools.md: document vm.mjs and vm-gate-status.mjs — Oracle VM interaction, gate cache refresh, VM_HOST opt-in (local-first), and VM_UNKNOWN/VM_PASS labelling.
- **Source (read-only input):** vm.mjs, vm-gate-status.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md) -ge 40`
  - `cmd: grep -qi vm /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md && grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md && grep -qi cache /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md && grep -qi refresh /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md`

### day7-8 · docs/create-demo-gif.md · M
- **Goal:** Create docs/create-demo-gif.md: document create-demo-gif.mjs — scene/frame composition for the demo GIF, its inputs, and how to regenerate README demo assets.
- **Source (read-only input):** create-demo-gif.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md) -ge 40`
  - `cmd: grep -qi gif /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md && grep -qi frame /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md && grep -qi scene /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md`

### day7-9 · docs/system1.md · S
- **Goal:** Create docs/system1.md: document scripts/system1-loop.sh and scripts/system1-up.sh — what System-1 loops do here, launch/retry behaviour, and operational cautions.
- **Source (read-only input):** scripts/system1-loop.sh, scripts/system1-up.sh
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md) -ge 40`
  - `cmd: grep -qi system1 /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md && grep -qi loop /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md && grep -qi launch /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md`

### day7-10 · docs/agent-visibility.md · S
- **Goal:** Create docs/agent-visibility.md: document scripts/agent-visibility/ — the agent room tail view (room.html) and cursor tour (cursor-tour.mjs) over live agent screens, when to use them, and their read-only nature.
- **Source (read-only input):** scripts/agent-visibility/cursor-tour.mjs, scripts/agent-visibility/room.html
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md) -ge 40`
  - `cmd: grep -qi visibility /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md && grep -qi cursor /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md && grep -qi tour /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md`

### day7-11 · docs/contract-schema.md · M
- **Goal:** Create docs/contract-schema.md: consolidate the done-contract schema — every field of steroids.contract.json, the five check kinds (run/file/web/http/json) with their options, normalization limits, and lock/tamper semantics. README has a summary table; this doc is the single-source reference.
- **Source (read-only input):** steroids.contract.json, harness/done/contract.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md) -ge 40`
  - `cmd: grep -qi contract /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md && grep -qi check /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md && grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md && grep -qi lock /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md`

### day7-12 · docs/completions.md · S
- **Goal:** Create docs/completions.md: document shell completions — which shells are supported, where completions live, how to install them per shell, and what commands they cover (steroids, done, gate).
- **Source (read-only input):** completions/ (bash/zsh/fish), evals/completions.test.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md) -ge 40`
  - `cmd: grep -qi completion /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md && grep -qi shell /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md && grep -qi install /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md`

### day7-13 · docs/cli-flags.md · L
- **Goal:** Create docs/cli-flags.md: exhaustive flag inventory extracted from harness/run.mjs source — every top-level command and every flag it accepts, with defaults and exit codes. This is a source audit: every entry must trace to real code in run.mjs, not to docs/reference.md prose. Effort L: may exceed one window; prioritize the command groups docs.test.mjs lists (done, gate, status, evidence, check, lessons, context, memory, probe, eval, sessions, pin, graph, resume, server, tools, browser, craft, compare, skill, doctor, mcp:capabilities, mcp:inspect).
- **Source (read-only input):** harness/run.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md) -ge 40`
  - `cmd: grep -qi command /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md && grep -qi flag /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md && grep -qi exit /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md`

### day7-14 · docs/module-map.md · L
- **Goal:** Create docs/module-map.md: inventory table of every source module in harness/ (incl. core/, done/, plugins/, tools/), scripts/, bin/, mcp/ and root *.mjs — one row each: purpose, approx lines, which evals/*.test.mjs cover it (or NONE), which docs/*.md document it (or NONE). Built by listing files and grepping test imports, NOT from memory. Effort L.
- **Source (read-only input):** whole repo (harness/, scripts/, bin/, mcp/)
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md) -ge 40`
  - `cmd: grep -qi module /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md && grep -qi test /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md && grep -qi coverage /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md`

## day8 — 14 goals (3 docs, 11 tests)

### day8-1 · docs/eval-matrix.md · L
- **Goal:** Create docs/eval-matrix.md: matrix of every evals/ file (tests and helper scripts) — what behaviour each covers, which npm script group runs it (package.json test:* targets), and the coverage gaps that remain (modules with no test). Verify by reading test names, not guessing. Effort L.
- **Source (read-only input):** evals/*.test.mjs, evals/*.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md) -ge 40`
  - `cmd: grep -qi eval /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md && grep -qi test /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md && grep -qi gap /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md && grep -qi coverage /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md`

### day8-2 · docs/done-presets.md · S
- **Goal:** Create docs/done-presets.md: document the done init presets (node, nextjs, python-uv, rust) — every check each preset expands, the condition system (if/if_any/unless/script) that keeps presets honest, and which checks get stripped before writing.
- **Source (read-only input):** harness/done/presets.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md) -ge 40`
  - `cmd: grep -qi preset /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md && grep -qi node /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md && grep -qi rust /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md`

### day8-3 · docs/judges.md · L
- **Goal:** Create docs/judges.md: document the evaluation judges — code evaluators, calibrated LLM judge, agent-as-a-judge (executed-evidence scoring), and how they combine into eval scores. Angle: how judging works internally; eval-cli.test.mjs already covers CLI exit paths. Effort L.
- **Source (read-only input):** evals/agent-judge.mjs, evals/llm-judge.mjs, evals/code-evaluators.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md) -ge 40`
  - `cmd: grep -qi judge /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md && grep -qi score /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md && grep -qi calibration /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md && grep -qi abc /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md`

### day8-4 · evals/error-chain.test.mjs · S
- **Goal:** Create evals/error-chain.test.mjs (node:test) testing error-chain semantics: a failed tool result increments errorCount and records lastErrorFile, a success does not stack on the previous error, per-session state is isolated, and file extraction from tool input works. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/core/error-chain.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/error-chain.test.mjs
- **Note:** Module mkdirs $HOME/.steroids/harness/state at import — set process.env.HOME to a temp dir BEFORE importing, or test the pure recordToolResult/errorCount semantics inline.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/error-chain.test.mjs`
  - `cmd: grep -qi error /home/twigrapper/Projects/steroids-ai-harness/evals/error-chain.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/error-chain.test.mjs) -ge 3`

### day8-5 · evals/payload-shape.test.mjs · S
- **Goal:** Create evals/payload-shape.test.mjs (node:test) testing payload-shape validation: a well-formed payload passes, a missing required field is rejected, wrong-typed fields are rejected, and normalization is idempotent. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/core/payload-shape.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/payload-shape.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/payload-shape.test.mjs`
  - `cmd: grep -qi payload /home/twigrapper/Projects/steroids-ai-harness/evals/payload-shape.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/payload-shape.test.mjs) -ge 3`

### day8-6 · evals/gate-core.test.mjs · S
- **Goal:** Create evals/gate-core.test.mjs (node:test) testing gate text/state semantics inline: below-threshold renders GATE CLOSED, at/above renders OPEN, an inactive session yields the NO HARNESS TASK ACTIVE form, and the TTL constant is 15 minutes. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/core/gate-core.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/gate-core.test.mjs
- **Note:** gate-core imports evals/harness-score.mjs via paths.mjs — prefer testing the pure text/state semantics inline (GATE OPEN/CLOSED shape, threshold comparison, TTL constant) rather than importing.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/gate-core.test.mjs`
  - `cmd: grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/evals/gate-core.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/gate-core.test.mjs) -ge 3`

### day8-7 · evals/laya-core.test.mjs · M
- **Goal:** Create evals/laya-core.test.mjs (node:test) testing laya-core pure logic inline: checkin rows serialize as JSONL with the expected fields, valid option letters parse to choices, invalid/empty replies yield abstain-shaped results, and confidence gating accepts/rejects at the boundary. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/core/laya-core.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/laya-core.test.mjs
- **Note:** NEVER call ensureServer() (it spawns a detached server) and never make network calls — test pure helpers inline (checkin row formatting, answer/confidence parsing, option-letter validation).
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-core.test.mjs`
  - `cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/evals/laya-core.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-core.test.mjs) -ge 3`

### day8-8 · evals/done-explain.test.mjs · S
- **Goal:** Create evals/done-explain.test.mjs (node:test) testing explain formatting: a failing check names the check and shows an output tail, a passing verdict explains success, and a missing/absent last block is reported honestly instead of throwing. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/done/explain.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/done-explain.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/done-explain.test.mjs`
  - `cmd: grep -qi explain /home/twigrapper/Projects/steroids-ai-harness/evals/done-explain.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/done-explain.test.mjs) -ge 3`

### day8-9 · evals/ctx-shim.test.mjs · S
- **Goal:** Create evals/ctx-shim.test.mjs (node:test) testing ctx-shim semantics inline: context assembly includes the active-task facts it promises, omits them when no task is active, and never leaks secret-looking values. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/ctx-shim.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/ctx-shim.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/ctx-shim.test.mjs`
  - `cmd: grep -qi context /home/twigrapper/Projects/steroids-ai-harness/evals/ctx-shim.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/ctx-shim.test.mjs) -ge 3`

### day8-10 · evals/probe.test.mjs · S
- **Goal:** Create evals/probe.test.mjs (node:test) testing probe result semantics inline: a probe records command + exit status, failing probes are retained (not dropped), and probe output is capped/truncated as the source does. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/probe.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/probe.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/probe.test.mjs`
  - `cmd: grep -qi probe /home/twigrapper/Projects/steroids-ai-harness/evals/probe.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/probe.test.mjs) -ge 3`

### day8-11 · evals/queue-once.test.mjs · S
- **Goal:** Create evals/queue-once.test.mjs (node:test) testing queue-once decision logic inline: a single-shot claim/verify/run decision returns the right action for each queue state (idle, active item, finished item), and never claims twice in one run. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/queue-once.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/queue-once.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/queue-once.test.mjs`
  - `cmd: grep -qi queue /home/twigrapper/Projects/steroids-ai-harness/evals/queue-once.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/queue-once.test.mjs) -ge 3`

### day8-12 · evals/paths.test.mjs · S
- **Goal:** Create evals/paths.test.mjs (node:test) testing harness/paths.mjs resolution: importLib resolves repo-relative modules from a different cwd, resolved paths are absolute and inside the repo, and a missing module yields a clear error. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/paths.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/paths.test.mjs
- **Note:** Use a temp HOME where needed; do not write outside the temp dir.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/paths.test.mjs`
  - `cmd: grep -qi path /home/twigrapper/Projects/steroids-ai-harness/evals/paths.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/paths.test.mjs) -ge 3`

### day8-13 · evals/vm-lessons.test.mjs · M — DROPPED (wave-9): duplicates existing scoring/completion-loop coverage; vm-lessons.mjs retired from plan; do not resurrect on regen
- **Goal:** Create evals/vm-lessons.test.mjs (node:test) testing vm-lessons mining inline: identical VM failures aggregate into one counted lesson, distinct failures stay separate, and empty ledgers yield no lessons instead of throwing. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/vm-lessons.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/vm-lessons.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/vm-lessons.test.mjs`
  - `cmd: grep -qi lesson /home/twigrapper/Projects/steroids-ai-harness/evals/vm-lessons.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/vm-lessons.test.mjs) -ge 3`

### day8-14 · evals/cline-watcher.test.mjs · S
- **Goal:** Create evals/cline-watcher.test.mjs (node:test) testing cline-watcher semantics inline: the watcher detects the events it promises (task start/finish), ignores unrelated lines, and never double-reports one event. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/cline-watcher.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/cline-watcher.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/cline-watcher.test.mjs`
  - `cmd: grep -qi cline /home/twigrapper/Projects/steroids-ai-harness/evals/cline-watcher.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/cline-watcher.test.mjs) -ge 3`

## day9 — 14 goals (0 docs, 14 tests)

### day9-1 · evals/enforcement.test.mjs · S
- **Goal:** Create evals/enforcement.test.mjs (node:test) testing the enforcement plugin inline: denied actions produce a recorded violation, allowed actions pass through silently, and the plugin never silently drops a call without recording. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/plugins/enforcement.js
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/enforcement.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/enforcement.test.mjs`
  - `cmd: grep -qi violation /home/twigrapper/Projects/steroids-ai-harness/evals/enforcement.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/enforcement.test.mjs) -ge 3`

### day9-2 · evals/observability.test.mjs · S
- **Goal:** Create evals/observability.test.mjs (node:test) testing the observability plugin inline: events are appended as JSONL rows with the expected fields, malformed events are skipped not fatal, and ordering is preserved. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/plugins/observability.js
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/observability.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/observability.test.mjs`
  - `cmd: grep -qi audit /home/twigrapper/Projects/steroids-ai-harness/evals/observability.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/observability.test.mjs) -ge 3`

### day9-3 · evals/laya-advisor.test.mjs · M
- **Goal:** Create evals/laya-advisor.test.mjs (node:test) testing laya-advisor logic inline: suggestions below the confidence mute threshold are suppressed, above-threshold suggestions are surfaced, and a failing/absent Laya yields no suggestion (never a fabricated one). At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/plugins/laya-advisor.js
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/laya-advisor.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-advisor.test.mjs`
  - `cmd: grep -qi advisor /home/twigrapper/Projects/steroids-ai-harness/evals/laya-advisor.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-advisor.test.mjs) -ge 3`

### day9-4 · evals/laya-reasoner.test.mjs · M
- **Goal:** Create evals/laya-reasoner.test.mjs (node:test) testing laya-reasoner prompt/response handling inline: the prompt includes the task facts it promises, a well-formed reply maps to a suggestion, and a malformed reply degrades gracefully. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/plugins/laya-reasoner.js
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/laya-reasoner.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-reasoner.test.mjs`
  - `cmd: grep -qi reasoner /home/twigrapper/Projects/steroids-ai-harness/evals/laya-reasoner.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-reasoner.test.mjs) -ge 3`

### day9-5 · evals/gate-explain.test.mjs · S
- **Goal:** Create evals/gate-explain.test.mjs (node:test) testing gate-explain formatting inline: a CLOSED verdict explains why (score below threshold), an OPEN verdict explains completion, and a missing cache/stale verdict is reported as unknown-fail rather than pass. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** gate-explain.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/gate-explain.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/gate-explain.test.mjs`
  - `cmd: grep -qi explain /home/twigrapper/Projects/steroids-ai-harness/evals/gate-explain.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/gate-explain.test.mjs) -ge 3`

### day9-6 · evals/harness-shot.test.mjs · S
- **Goal:** Create evals/harness-shot.test.mjs (node:test) testing harness-shot pure logic inline: size specs (WxH lists) parse correctly, bad specs are rejected, and output path construction is deterministic. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness-shot.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/harness-shot.test.mjs
- **Note:** Do NOT capture real screenshots — test pure arg/size/output-path logic inline only.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/harness-shot.test.mjs`
  - `cmd: grep -qi shot /home/twigrapper/Projects/steroids-ai-harness/evals/harness-shot.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/harness-shot.test.mjs) -ge 3`

### day9-7 · evals/clm-rate.test.mjs · S
- **Goal:** Create evals/clm-rate.test.mjs (node:test) testing CLM rating logic inline: candidate ranking orders by score, ties break deterministically, and empty candidate lists yield an empty ranking instead of throwing. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** clm-rate.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/clm-rate.test.mjs
- **Note:** Do NOT execute clm-rate or spawn any server — inline pure ranking/scoring logic only.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/clm-rate.test.mjs`
  - `cmd: grep -qi rate /home/twigrapper/Projects/steroids-ai-harness/evals/clm-rate.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/clm-rate.test.mjs) -ge 3`

### day9-8 · evals/laya-rate.test.mjs · S
- **Goal:** Create evals/laya-rate.test.mjs (node:test) testing laya-rate answer handling inline: a valid choice letter maps to the right option, an invalid letter yields abstain/review, and low confidence routes to the deterministic fallback. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** laya-rate.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs
- **Note:** Do NOT execute laya-rate or spawn a server (its checks would be circular) — inline answer-parsing/fallback logic only.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs`
  - `cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs) -ge 3`

### day9-9 · evals/laya-server.test.mjs · S
- **Goal:** Create evals/laya-server.test.mjs (node:test) testing laya-server pure logic inline: route decisions map known paths to handlers and unknown paths to 404-shaped results, and response bodies carry the fields clients expect. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** laya-server.mjs, laya-server-fitted.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/laya-server.test.mjs
- **Note:** Do NOT bind ports or spawn servers — test pure request/response shaping or route-decision logic inline.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-server.test.mjs`
  - `cmd: grep -qi server /home/twigrapper/Projects/steroids-ai-harness/evals/laya-server.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-server.test.mjs) -ge 3`

### day9-10 · evals/sim-ledger.test.mjs · M
- **Goal:** Create evals/sim-ledger.test.mjs (node:test) testing SIM ledger semantics inline (temp dirs only): appending rows preserves order, problem records resolve exactly once, and reading an empty ledger yields no problems instead of throwing. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** sim-ledger.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/sim-ledger.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/sim-ledger.test.mjs`
  - `cmd: grep -qi ledger /home/twigrapper/Projects/steroids-ai-harness/evals/sim-ledger.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/sim-ledger.test.mjs) -ge 3`

### day9-11 · evals/visual-compare.test.mjs · M
- **Goal:** Create evals/visual-compare.test.mjs (node:test) testing comparison logic inline: identical inputs report a match, differing inputs report the diff region/count, and degenerate inputs (missing file, empty buffer) fail honestly. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** visual-compare.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/visual-compare.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/visual-compare.test.mjs`
  - `cmd: grep -qi compare /home/twigrapper/Projects/steroids-ai-harness/evals/visual-compare.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/visual-compare.test.mjs) -ge 3`

### day9-12 · evals/vm-tools.test.mjs · S
- **Goal:** Create evals/vm-tools.test.mjs (node:test) testing VM gate tooling inline: an unreachable VM yields VM_UNKNOWN (never a pass), a fresh cache within TTL is used, and a stale cache fails closed. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** vm.mjs, vm-gate-status.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/vm-tools.test.mjs
- **Note:** No network/VM calls — inline label/cache semantics only.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/vm-tools.test.mjs`
  - `cmd: grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/evals/vm-tools.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/vm-tools.test.mjs) -ge 3`

### day9-13 · evals/memory-recall.test.mjs · S
- **Goal:** Create evals/memory-recall.test.mjs (node:test) testing memory-recall formatting inline (temp HOME): recalled items render in the expected shape, empty memory yields an empty (not error) result, and oversized recalls are capped. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** memory-recall.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/memory-recall.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/memory-recall.test.mjs`
  - `cmd: grep -qi recall /home/twigrapper/Projects/steroids-ai-harness/evals/memory-recall.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/memory-recall.test.mjs) -ge 3`

### day9-14 · evals/create-demo-gif.test.mjs · S
- **Goal:** Create evals/create-demo-gif.test.mjs (node:test) testing demo-GIF composition inline: the scene list matches the four early-exit scenes, frame ordering is deterministic, and an unknown scene name is rejected. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** create-demo-gif.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/create-demo-gif.test.mjs
- **Note:** Do NOT render a real GIF — test frame/scene composition logic inline.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/create-demo-gif.test.mjs`
  - `cmd: grep -qi frame /home/twigrapper/Projects/steroids-ai-harness/evals/create-demo-gif.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/create-demo-gif.test.mjs) -ge 3`

## day10 — 14 goals (8 docs, 6 tests)

### day10-1 · evals/mcp-resources.test.mjs · M
- **Goal:** Create evals/mcp-resources.test.mjs (node:test) testing the MCP resource catalog: every listed resource has a URI and a title, resource content is fetchable and non-empty for a known URI, and an unknown URI yields a clear error. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** mcp/resources.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/mcp-resources.test.mjs
- **Note:** mcp-core.test.mjs already covers MCPPrompts/prompts-get and ServerRegistry/ToolDiscovery/StandardTool — this file must target the RESOURCE catalog shape only (resources/list entries, URI shapes, content types), not re-test what mcp-core covers.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/mcp-resources.test.mjs`
  - `cmd: grep -qi resource /home/twigrapper/Projects/steroids-ai-harness/evals/mcp-resources.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/mcp-resources.test.mjs) -ge 3`

### day10-2 · evals/browser-agent.test.mjs · M
- **Goal:** Create evals/browser-agent.test.mjs (node:test) testing decide() Vega gating inline: a gated singleton choice with route=auto and sufficient confidence is applied, an abstain reply yields an error action (choice never applied), a classic/no-route reply is rejected as vega-gated, and low confidence falls back. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/browser-agent.mjs, harness/core/orchestrator-core.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/browser-agent.test.mjs
- **Note:** browser-wait.test.mjs covers pageReady/waitForPage/buildDecisionInput — this file must target decide() gating only (acceptVegaChoice integration: route/abstain/confidence/unbound), inline, with NO network or Vega calls.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/browser-agent.test.mjs`
  - `cmd: grep -qi decide /home/twigrapper/Projects/steroids-ai-harness/evals/browser-agent.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/browser-agent.test.mjs) -ge 3`

### day10-3 · evals/rules-core.test.mjs · S
- **Goal:** Create evals/rules-core.test.mjs (node:test) testing rules-core: rulesSnippet() without domain returns CORE_RULES only, with domain appends the DOMAIN RULES block, the one-task-at-a-time and secrets rules are present in CORE_RULES, and a missing rules-domain.md degrades to empty (not throw). At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** harness/core/rules-core.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/rules-core.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/rules-core.test.mjs`
  - `cmd: grep -qi rules /home/twigrapper/Projects/steroids-ai-harness/evals/rules-core.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/rules-core.test.mjs) -ge 3`

### day10-4 · evals/package-scripts.test.mjs · S
- **Goal:** Create evals/package-scripts.test.mjs (node:test): read package.json (read-only) and assert every npm script that references a repo file points at a file that exists (parse each script string for .mjs/.js/.json paths), and that the bin entries resolve. No script may be executed. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** package.json
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/package-scripts.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/package-scripts.test.mjs`
  - `cmd: grep -qi script /home/twigrapper/Projects/steroids-ai-harness/evals/package-scripts.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/package-scripts.test.mjs) -ge 3`

### day10-5 · evals/recipes.test.mjs · S
- **Goal:** Create evals/recipes.test.mjs (node:test): every examples/recipes/*.json parses as JSON, carries the fields the README recipe format promises (goal plus checks or equivalent), and no recipe contains absolute /home paths. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** examples/recipes/*.json
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/recipes.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/recipes.test.mjs`
  - `cmd: grep -qi recipe /home/twigrapper/Projects/steroids-ai-harness/evals/recipes.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/recipes.test.mjs) -ge 3`

### day10-6 · evals/agent-doc-commands.test.mjs · M
- **Goal:** Create evals/agent-doc-commands.test.mjs (node:test): extract every `run.mjs <cmd>` command reference from agents/steroids.md and README.md (read-only) and assert each is a real top-level command in harness/run.mjs source — doc-drift detection. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** agents/steroids.md, README.md, harness/run.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/agent-doc-commands.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/agent-doc-commands.test.mjs`
  - `cmd: grep -qi command /home/twigrapper/Projects/steroids-ai-harness/evals/agent-doc-commands.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/agent-doc-commands.test.mjs) -ge 3`

### day10-7 · docs/graph-commands.md · M
- **Goal:** Create docs/graph-commands.md: deep-dive on the graph command family — init/plan/step/run/resume/checkpoint/state with their real flags from run.mjs source, session-id rules (ses_ prefix), and checkpoint schema basics. Complements the short reference.md entry.
- **Source (read-only input):** harness/run.mjs (graph group)
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md) -ge 40`
  - `cmd: grep -qi graph /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md && grep -qi plan /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md && grep -qi checkpoint /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md`

### day10-8 · docs/memory-commands.md · M
- **Goal:** Create docs/memory-commands.md: deep-dive on memory record/retrieve/consolidate/stats — the four layers (working/episodic/semantic/procedural), record shapes, and retrieval behaviour, from source. Complements reference.md and ADVANCED.md concepts.
- **Source (read-only input):** harness/run.mjs (memory group), harness/core/memory.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md) -ge 40`
  - `cmd: grep -qi memory /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md && grep -qi record /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md && grep -qi retrieve /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md`

### day10-9 · docs/tools-commands.md · M
- **Goal:** Create docs/tools-commands.md: deep-dive on the progressive tool-discovery surface — search_tools/get_schema/call flow, catalog/stats/meta output, and the token-saving rationale, from source.
- **Source (read-only input):** harness/run.mjs (tools group), harness/core/tool-discovery.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md) -ge 40`
  - `cmd: grep -qi tools /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md && grep -qi search /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md && grep -qi catalog /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md`

### day10-10 · docs/eval-commands.md · M
- **Goal:** Create docs/eval-commands.md: deep-dive on eval run/abc/code/llm-judge/agent-judge — suites, profile evidence rules, honest exit 3 paths, and the pilot suite, from source. Do not duplicate docs/judges.md internals.
- **Source (read-only input):** harness/run.mjs (eval group), evals/eval-cli paths
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md) -ge 40`
  - `cmd: grep -qi eval /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md && grep -qi suite /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md && grep -qi judge /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md`

### day10-11 · docs/server-commands.md · M
- **Goal:** Create docs/server-commands.md: deep-dive on server list/connect/disconnect/auto — stdio client lifecycle, registry state, and failure handling, from source.
- **Source (read-only input):** harness/run.mjs (server group), harness/core/server-registry.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md) -ge 40`
  - `cmd: grep -qi server /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md && grep -qi connect /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md && grep -qi registry /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md`

### day10-12 · docs/mcp-commands.md · S
- **Goal:** Create docs/mcp-commands.md: document mcp:capabilities and mcp:inspect output shapes and how they relate to the steroids-mcp stdio server. Short but real: every claim traceable to source.
- **Source (read-only input):** harness/run.mjs (mcp:* group), steroids-mcp.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md) -ge 40`
  - `cmd: grep -qi mcp /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md && grep -qi capabilities /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md && grep -qi inspect /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md`

### day10-13 · docs/core-graph-engine.md · M
- **Goal:** Create docs/core-graph-engine.md: module reference for harness/core/graph-engine.mjs — state machine construction, node/edge semantics, step execution, and how checkpoints attach. Module-API angle only; do not re-explain LangGraph-style concepts from ADVANCED.md.
- **Source (read-only input):** harness/core/graph-engine.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md
- **Note:** TIER 3 — lowest-value docs: graph-checkpoint.test.mjs and ADVANCED.md already cover this ground conceptually; this doc is a module-API reference only.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md) -ge 40`
  - `cmd: grep -qi graph /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md && grep -qi state /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md && grep -qi node /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md`

### day10-14 · docs/core-memory.md · M
- **Goal:** Create docs/core-memory.md: module reference for harness/core/memory.mjs — the four layers' record shapes, record()/retrieve() contracts, type validation, and context-window behaviour for working memory.
- **Source (read-only input):** harness/core/memory.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md
- **Note:** TIER 3 — module-API angle only; concepts live in ADVANCED.md.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md) -ge 40`
  - `cmd: grep -qi memory /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md && grep -qi episodic /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md && grep -qi semantic /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md`

## day11 — 11 goals (10 docs, 1 tests)

### day11-1 · docs/core-retrieval.md · M
- **Goal:** Create docs/core-retrieval.md: module reference for harness/core/retrieval.mjs — retrieval scoring/ranking, tolerance for sparse records (missing tags/payload/steps), and how results feed context injection.
- **Source (read-only input):** harness/core/retrieval.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md
- **Note:** TIER 3 — module-API angle only.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md) -ge 40`
  - `cmd: grep -qi retrieval /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md && grep -qi recall /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md && grep -qi score /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md`

### day11-2 · docs/core-consolidation.md · M
- **Goal:** Create docs/core-consolidation.md: module reference for harness/core/consolidation.mjs — mergeSimilarFacts behaviour, pattern extraction guarantees (never [object Object]), and consolidation triggers.
- **Source (read-only input):** harness/core/consolidation.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md
- **Note:** TIER 3 — module-API angle only.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md) -ge 40`
  - `cmd: grep -qi consolidation /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md && grep -qi merge /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md && grep -qi fact /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md`

### day11-3 · docs/core-checkpoint.md · M
- **Goal:** Create docs/core-checkpoint.md: module reference for harness/core/checkpoint.mjs — checkpoint schema validation, path-traversal-safe id handling, getLatest tie-breaking, and migrateState guarantees.
- **Source (read-only input):** harness/core/checkpoint.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md
- **Note:** TIER 3 — module-API angle only.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md) -ge 40`
  - `cmd: grep -qi checkpoint /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md && grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md && grep -qi migrate /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md`

### day11-4 · docs/core-human-in-loop.md · M
- **Goal:** Create docs/core-human-in-loop.md: module reference for harness/core/human-in-loop.mjs — HumanInLoop/humanApprovalNode semantics, plan approval states (unapproved/rejected/approved), and deny-by-default with no approval record.
- **Source (read-only input):** harness/core/human-in-loop.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md
- **Note:** TIER 3 — module-API angle only; plan-mode.test.mjs covers behaviour.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md) -ge 40`
  - `cmd: grep -qi approval /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md && grep -qi plan /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md && grep -qi human /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md`

### day11-5 · docs/core-orchestrator.md · M
- **Goal:** Create docs/core-orchestrator.md: module reference for harness/core/orchestrator-core.mjs — the structured packet shape (no goal, no raw output, secrets scrubbed), sanitizeName redaction, acceptVegaChoice contract, and decideNextAction guarantees (never done/approve).
- **Source (read-only input):** harness/core/orchestrator-core.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md
- **Note:** TIER 3 — orchestrator-core.test.mjs covers behaviour; module-API angle only.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md) -ge 40`
  - `cmd: grep -qi orchestrator /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md && grep -qi packet /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md && grep -qi decide /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md`

### day11-6 · docs/core-tool-discovery.md · M
- **Goal:** Create docs/core-tool-discovery.md: module reference for harness/core/tool-discovery.mjs — the 3-layer progressive discovery (search → schema → call), caching, and idempotentHint handling.
- **Source (read-only input):** harness/core/tool-discovery.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md
- **Note:** TIER 3 — mcp-core.test.mjs covers behaviour; module-API angle only.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md) -ge 40`
  - `cmd: grep -qi discovery /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md && grep -qi progressive /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md && grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md`

### day11-7 · docs/core-server-registry.md · M
- **Goal:** Create docs/core-server-registry.md: module reference for harness/core/server-registry.mjs — stdio client creation, connect cleanup (no half-open records), concurrent ensureConnected single-spawn, and per-tool rate limiting.
- **Source (read-only input):** harness/core/server-registry.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md
- **Note:** TIER 3 — mcp-core.test.mjs covers behaviour; module-API angle only.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md) -ge 40`
  - `cmd: grep -qi server /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md && grep -qi registry /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md && grep -qi stdio /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md`

### day11-8 · docs/core-state-schema.md · M
- **Goal:** Create docs/core-state-schema.md: module reference for harness/core/state-schema.mjs — state shape validation (session id rules), migration guarantees (plan/approvals/memory/session identity preserved), and schema versioning.
- **Source (read-only input):** harness/core/state-schema.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md
- **Note:** TIER 3 — graph-checkpoint.test.mjs covers migrateState; module-API angle only.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md) -ge 40`
  - `cmd: grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md && grep -qi state /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md && grep -qi migrate /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md`

### day11-9 · docs/core-calibration.md · M
- **Goal:** Create docs/core-calibration.md: module reference for harness/core/calibration-core.mjs — scenarioPackets construction (deterministic labels, no goal text, no secrets), packetFromCheckResults, and scoreRow abstain/review rejection.
- **Source (read-only input):** harness/core/calibration-core.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md
- **Note:** TIER 3 — vega-calibration.test.mjs covers behaviour; module-API angle only.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md) -ge 40`
  - `cmd: grep -qi calibration /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md && grep -qi scenario /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md && grep -qi score /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md`

### day11-10 · docs/core-vision.md · S
- **Goal:** Create docs/core-vision.md: module reference for harness/core/vision-core.mjs — captionImage flow through the gateway, vision cache location/keys, and stand-in labelling honesty.
- **Source (read-only input):** harness/core/vision-core.mjs
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md
- **Note:** TIER 3 — captionImage is covered (conditionally skipped) by laya-gateway.test.mjs; keep this doc to the module's cache/labelling behaviour.
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md) -ge 40`
  - `cmd: grep -qi vision /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md && grep -qi caption /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md && grep -qi cache /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md`

### day11-11 · evals/shell-scripts.test.mjs · S
- **Goal:** Create evals/shell-scripts.test.mjs (node:test): run `bash -n` (syntax-only, no execution) on every .sh file in the repo (setup-laya-upstream.sh, setup-system1.sh, infra/vm-audit.sh, scripts/system1-loop.sh, scripts/system1-up.sh, etc.) and assert all parse. At least 3 top-level test() calls; must pass node --test.
- **Source (read-only input):** all repo *.sh
- **Target file (the only file this goal writes):** /home/twigrapper/Projects/steroids-ai-harness/evals/shell-scripts.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/shell-scripts.test.mjs`
  - `cmd: grep -qi bash /home/twigrapper/Projects/steroids-ai-harness/evals/shell-scripts.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/shell-scripts.test.mjs) -ge 3`

## Optional tier (16 goals — DROP FIRST if the week runs short or quality slips)

These are real but lower-value: thin sources (<60 lines), topics partially covered by
existing docs/tests, or eval-helper internals. They exist so the pool can reach ~7 days
without inventing junk; cutting them costs little.

### opt-1 · docs/memory-recall.md · S · THIN
- **Goal:** Create docs/memory-recall.md for memory-recall.mjs. THIN SOURCE (49 lines) — a 40-line doc risks padding; drop first if the pool needs trimming.
- **Source (read-only input):** memory-recall.mjs (49 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/docs/memory-recall.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/memory-recall.md) -ge 40`
  - `cmd: grep -qi recall /home/twigrapper/Projects/steroids-ai-harness/docs/memory-recall.md && grep -qi memory /home/twigrapper/Projects/steroids-ai-harness/docs/memory-recall.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/memory-recall.md`

### opt-2 · docs/queue-once.md · S · THIN
- **Goal:** Create docs/queue-once.md for harness/queue-once.mjs. THIN SOURCE (47 lines) — drop first.
- **Source (read-only input):** harness/queue-once.mjs (47 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/docs/queue-once.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/queue-once.md) -ge 40`
  - `cmd: grep -qi queue /home/twigrapper/Projects/steroids-ai-harness/docs/queue-once.md && grep -qi once /home/twigrapper/Projects/steroids-ai-harness/docs/queue-once.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/queue-once.md`

### opt-3 · docs/paths.md · S · THIN
- **Goal:** Create docs/paths.md for harness/paths.mjs. THIN SOURCE (47 lines) — drop first.
- **Source (read-only input):** harness/paths.mjs (47 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/docs/paths.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/paths.md) -ge 40`
  - `cmd: grep -qi path /home/twigrapper/Projects/steroids-ai-harness/docs/paths.md && grep -qi resolve /home/twigrapper/Projects/steroids-ai-harness/docs/paths.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/paths.md`

### opt-4 · docs/cline-watcher.md · S · THIN
- **Goal:** Create docs/cline-watcher.md for harness/cline-watcher.mjs. PARTIALLY COVERED by CLINE-PLUGIN.md (Cline port guide) — drop first if redundant.
- **Source (read-only input):** harness/cline-watcher.mjs (86 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/docs/cline-watcher.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/cline-watcher.md) -ge 40`
  - `cmd: grep -qi cline /home/twigrapper/Projects/steroids-ai-harness/docs/cline-watcher.md && grep -qi watcher /home/twigrapper/Projects/steroids-ai-harness/docs/cline-watcher.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/cline-watcher.md`

### opt-5 · docs/plugin-context-hygiene.md · S · THIN
- **Goal:** Create docs/plugin-context-hygiene.md for the 32-line context-hygiene plugin. THIN — the plugins-index doc (day6-5) already summarizes it; drop first.
- **Source (read-only input):** harness/plugins/context-hygiene.js (32 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-context-hygiene.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-context-hygiene.md) -ge 40`
  - `cmd: grep -qi context /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-context-hygiene.md && grep -qi hygiene /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-context-hygiene.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-context-hygiene.md`

### opt-6 · docs/plugin-enforcement.md · S · THIN
- **Goal:** Create docs/plugin-enforcement.md for the 45-line enforcement plugin. THIN — drop first.
- **Source (read-only input):** harness/plugins/enforcement.js (45 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-enforcement.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-enforcement.md) -ge 40`
  - `cmd: grep -qi enforcement /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-enforcement.md && grep -qi violation /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-enforcement.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-enforcement.md`

### opt-7 · docs/plugin-observability.md · S · THIN
- **Goal:** Create docs/plugin-observability.md for the 55-line observability plugin. THIN — drop first.
- **Source (read-only input):** harness/plugins/observability.js (55 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-observability.md
- **Checks:**
  - `cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-observability.md) -ge 40`
  - `cmd: grep -qi observability /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-observability.md && grep -qi audit /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-observability.md`
  - `cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-observability.md`

### opt-8 · evals/contract-file.test.mjs · S
- **Goal:** Create evals/contract-file.test.mjs: validate the SHIPPED steroids.contract.json against the normalizer from harness/done/contract.mjs (read-only import) — angle: the real artifact stays schema-valid as the code evolves. done-contract.test.mjs covers the normalizer itself; keep this file-artifact-focused.
- **Source (read-only input):** steroids.contract.json, harness/done/contract.mjs
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/evals/contract-file.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/contract-file.test.mjs`
  - `cmd: grep -qi contract /home/twigrapper/Projects/steroids-ai-harness/evals/contract-file.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/contract-file.test.mjs) -ge 3`

### opt-9 · evals/harness-score.test.mjs · M
- **Goal:** Create evals/harness-score.test.mjs: test harness-score.mjs activeState/scoring shape (used by gate-core and the context-hygiene plugin) — no test covers it directly today. Temp dirs only.
- **Source (read-only input):** evals/harness-score.mjs (349 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/evals/harness-score.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/harness-score.test.mjs`
  - `cmd: grep -qi score /home/twigrapper/Projects/steroids-ai-harness/evals/harness-score.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/harness-score.test.mjs) -ge 3`

### opt-10 · evals/agent-judge.test.mjs · M
- **Goal:** Create evals/agent-judge.test.mjs: test agent-as-a-judge internals inline — executed-evidence verdict parsing, agreement scoring shapes, and honest handling of missing evidence. No LLM calls.
- **Source (read-only input):** evals/agent-judge.mjs (551 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/evals/agent-judge.test.mjs
- **Note:** eval-cli.test.mjs covers the CLI exit paths; target judge prompt/verdict-parsing internals only.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/agent-judge.test.mjs`
  - `cmd: grep -qi judge /home/twigrapper/Projects/steroids-ai-harness/evals/agent-judge.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/agent-judge.test.mjs) -ge 3`

### opt-11 · evals/code-evaluators.test.mjs · M
- **Goal:** Create evals/code-evaluators.test.mjs: test code-evaluator shapes — pass/fail/unverifiable classification, JUnit-adjacent edge handling, and score aggregation. Inline, no subprocesses.
- **Source (read-only input):** evals/code-evaluators.mjs (290 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/evals/code-evaluators.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/code-evaluators.test.mjs`
  - `cmd: grep -qi evaluator /home/twigrapper/Projects/steroids-ai-harness/evals/code-evaluators.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/code-evaluators.test.mjs) -ge 3`

### opt-12 · evals/llm-judge.test.mjs · S
- **Goal:** Create evals/llm-judge.test.mjs: test llm-judge response parsing inline — well-formed verdicts map to scores, malformed verdicts yield honest failures (never silent success). No LLM calls.
- **Source (read-only input):** evals/llm-judge.mjs (255 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/evals/llm-judge.test.mjs
- **Note:** No LLM calls — parse/shape logic only.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/llm-judge.test.mjs`
  - `cmd: grep -qi judge /home/twigrapper/Projects/steroids-ai-harness/evals/llm-judge.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/llm-judge.test.mjs) -ge 3`

### opt-13 · evals/pilot-tasks.test.mjs · S
- **Goal:** Create evals/pilot-tasks.test.mjs: test pilot task definitions — every task carries goal+checks, ids are unique, and pre-registered criteria are present. Read-only shape checks.
- **Source (read-only input):** evals/pilot-tasks.mjs (181 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/evals/pilot-tasks.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/pilot-tasks.test.mjs`
  - `cmd: grep -qi pilot /home/twigrapper/Projects/steroids-ai-harness/evals/pilot-tasks.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/pilot-tasks.test.mjs) -ge 3`

### opt-14 · evals/harness-eval.test.mjs · L
- **Goal:** Create evals/harness-eval.test.mjs: test harness-eval aggregation/report shaping inline — score rollups, missing-result handling, and report field completeness. Effort L; drop first among tests if time-bound.
- **Source (read-only input):** evals/harness-eval.mjs (674 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/evals/harness-eval.test.mjs
- **Note:** Target pure aggregation/report-shaping logic only; eval-cli.test.mjs covers CLI behaviour.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/harness-eval.test.mjs`
  - `cmd: grep -qi eval /home/twigrapper/Projects/steroids-ai-harness/evals/harness-eval.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/harness-eval.test.mjs) -ge 3`

### opt-15 · evals/build-orchestrator-rows.test.mjs · S
- **Goal:** Create evals/build-orchestrator-rows.test.mjs: test orchestrator-rows building — row shape from inputs, deterministic ordering, and empty-input handling. Read-only/inline.
- **Source (read-only input):** evals/build-orchestrator-rows.mjs (116 lines)
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/evals/build-orchestrator-rows.test.mjs
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/build-orchestrator-rows.test.mjs`
  - `cmd: grep -qi rows /home/twigrapper/Projects/steroids-ai-harness/evals/build-orchestrator-rows.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/build-orchestrator-rows.test.mjs) -ge 3`

### opt-16 · evals/demo-targets.test.mjs · S
- **Goal:** Create evals/demo-targets.test.mjs: assert the demo/target sources parse — node --check on examples/targets/demo.mjs and examples/early-exit/demo.mjs, ast.parse on examples/targets/python-app/*.py. Syntax only, nothing executed.
- **Source (read-only input):** examples/targets/, examples/early-exit/demo.mjs
- **Target file:** /home/twigrapper/Projects/steroids-ai-harness/evals/demo-targets.test.mjs
- **Note:** Syntax-only: node --check for JS; for Python use ast.parse via `python3 -c` (NO bytecode writes). Do not execute the demos.
- **Checks:**
  - `cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/demo-targets.test.mjs`
  - `cmd: grep -qi demo /home/twigrapper/Projects/steroids-ai-harness/evals/demo-targets.test.mjs`
  - `cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/demo-targets.test.mjs) -ge 3`

## Categories that are genuinely exhausted (honest — no goals here, on purpose)

- **Queue / lease / fingerprint / gate-cache / brain-adapter / feeder / worker / loop
  docs+tests:** done (day4-1..7 + files already on disk) or owned by the remaining
  19 feeder-pool items (denylist, hook-adapters, evidence-pack, watch-mode,
  permissions, tool-allowlist, advanced, index docs; denylist, evidence-record,
  queue-lock, auto-rate, queue-tick, fresh-window tests). Duplicating any of these
  would collide with the feeder — they are EXCLUDED from this catalog by design.
- **Done-contract machinery tests:** `done-contract.test.mjs` (normalize, fingerprint,
  command checks, retry, --only, status/ESCALATED, preset expansion at line 501),
  `completion-loop-gate.test.mjs`, `hook-adapters.test.mjs`, `done-badge.test.mjs`,
  `artifacts.test.mjs` cover contract/verify/hook/preset/badge/artifacts. No new
  test goals for presets, hook, badge, lessons buildLessons (also covered by
  `scoring-regression.test.mjs`), or runner-lock (lock semantics covered by
  `queue-backlog.test.mjs`).
- **Core graph/memory/orchestrator/MCP behaviour tests:** `graph-checkpoint.test.mjs`
  (checkpoint, graph-engine, state-schema migrate, human-in-loop), `memory-core.test.mjs`
  (memory, retrieval, consolidation), `orchestrator-core.test.mjs`, `mcp-core.test.mjs`
  (server-registry, tool-discovery, standard-tool, prompts), `vega-calibration.test.mjs`
  (calibration-core), `session-resume.test.mjs` (resume tokens), `plan-mode.test.mjs`,
  `predictions-context.test.mjs`, `skill-discovery.test.mjs` cover these modules.
  Only thin module-API DOC gaps remain (day10/day11 tier-3 docs), not test gaps.
- **Queue CLI subcommand tests:** add/approve/tick/claim/repin/seal/state-machine/
  auto-approve are covered by `queue-state|backlog|runner|seal|repin|autoapprove|
  tick-identity`.test.mjs. No further queue-CLI test goals.
- **Tiny-source docs (<~60 lines):** node-bin.mjs, run.mjs (230 B wrapper), todos.py,
  harness/paths.mjs, harness/queue-once.mjs, memory-recall.mjs, plugins/*.js small
  files — a truthful 40-line doc is not possible; EXCLUDED (a few moved to optional
  tier with THIN flags rather than padded).
- **Python eval helpers** (evals/fit-orchestrator-policy.py, serve-fitted.py,
  serve-fitted-policy.py): no pytest guarantee on the host → checks would not be
  fully executable unattended. EXCLUDED (cmd-check requirement can't be met
  honestly). python3 exists, but pytest is not a repo dependency.
- **evals/abc-checklist.mjs** is a 2-line stub — no test goal (padding).
  **evals/weak-agent.mjs** is covered by pilot-run.test.mjs — excluded.
  **vision-core** captionImage is covered (skip-ably) by laya-gateway.test.mjs —
  excluded to avoid duplication.
- **Feature/code changes** to harness/, bin/, scripts/ (the worker/brain/queue
  themselves): deliberately EXCLUDED from this catalog. Unattended code edits to the
  live system cannot be validated by file-content cmd-checks, risk breaking the
  running worker, and violate the read-only spirit of this run. All catalog goals
  are additive single-file artifacts (new docs / new tests).
- **New examples/recipes, new specs, CHANGELOG meta-entries:** would be invention,
  not gap-filling. EXCLUDED.

## Top risks of running these unattended

1. **wc/grep-satisfying docs can be low quality.** The brain can hit 40 lines and
   every keyword with keyword-soup or restated source comments. `docs.test.mjs`
   catches broken links/anchors only — not vacuous content. No unattended fix
   exists; recommend the owner spot-read ~10% of produced docs (day5 docs are the
   highest-value ones to check first). Flagged, not solved.
2. **Feeder id-prefix caveat:** `day4Inflight()` hardcodes `queue-day4-`. If week-24
   goals are fed under `queue-day5-*` ids without widening that filter, the
   one-in-flight guard and exhaustion logic silently stop applying to them (two
   goals could overlap; pool-exhaustion exit never fires). Operator must review
   `bin/steroids-feeder.mjs` before splicing — this catalog does not change it.
3. **Six existing feeder-pool items target files that already exist** (feeder.md,
   learn.md, queue-law.md, loop-runbook.md, loop-reply.test.mjs, brain-adapter.test.mjs):
   when the feeder reaches them, checks pass instantly or the brain overwrites good
   existing docs. Also pool item `docs/advanced.md` collides in case with the
   existing `docs/ADVANCED.md` (same inode space on Linux: distinct files, confusing
   pair). Owner may want to retire those pool entries — outside this mandate.
4. **New docs join the published-doc set automatically.** One broken relative link
   in ANY new doc breaks `evals/docs.test.mjs` suite-wide for later runs. Per-goal
   checks deliberately do NOT run the full suite (goal independence under parallel
   pacing), so breakage surfaces only at the next `npm test`/CI. The `! grep /home/`
   check pre-empts the stale-path failure mode but not broken links.
5. **New eval files enter CI surfaces they don't control:** `syntax.test.mjs` parses
   every .mjs, `oxlint --deny-warnings` lints them, and `npm test`'s glob runs them —
   but `package.json` test:all groups do NOT include them (package.json is out of
   scope), so a broken new test can sit green-in-CI-but-failing-under-npm-test, or
   vice versa fail lint and block CI for unrelated work.
6. **Side-effect modules in tests.** error-chain mkdirs $HOME/.steroids at import;
   laya-core's ensureServer spawns a detached server; gate-core imports
   harness-score; browser-agent decide() talks to Vega. Goal notes mandate temp-HOME
   and inline-pure-logic patterns, but if the brain ignores them, tests fail or leak
   state and retry rounds burn the budget. The laya-rate/laya-server/harness-shot
   goals explicitly forbid executing their subjects (circularity + side effects).
7. **Cross-file topic overlap:** docs/evidence.md (core) vs pool's docs/evidence-pack.md;
   docs/browser-agent.md vs docs/vega-gating-audit.md; docs/gate-core.md vs
   docs/gate-cache.md; docs/queue-cli.md vs docs/queue-law.md; docs/judges.md vs
   pool-free but adjacent eval-cli coverage. Different files (parallel-safe) but the
   brain may write near-duplicate content; a reviewer should differentiate or merge.
8. **Inventory/audit docs are the fabrication-prone ones** (cli-flags, module-map,
   eval-matrix, judges): checks cannot detect omission or invented entries. Their
   goal text demands source-traceability, but only human review catches drift.
9. **Pacing math:** 95 core goals × 85 min ≈ 5.6 days; the week has ~7. With the 19
   remaining existing-pool items (~1.1 days) the combined run covers ~6.7 days;
   adding the optional tier reaches ~7.8 (slight overrun). Do NOT pad the pool to
   fill time with invented goals — let it exhaust and stop, or use the optional tier.
10. **L-effort goals** (day5-1 queue-cli, day5-5 work-loop, day5-6 plugin-completion-loop,
    day5-7 mcp-resources, day5-14 done-verify, day7-13 cli-flags, day7-14 module-map,
    day8-1 eval-matrix, day8-3 judges, opt-14 harness-eval) may exceed one 85-min
    window; the done loop's max-round/budget guards could mark them failed mid-work.
    Consider feeding them first (while budgets are fresh) or splitting them later.
