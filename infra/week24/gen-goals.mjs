#!/usr/bin/env node
// Generates /tmp/opencode/week24/GOALS.md — week-24 candidate goal catalog.
// Read-only analysis output. Run: node gen-goals.mjs
import fs from "node:fs";

const REPO = "/home/twigrapper/Projects/steroids-ai-harness";

// ---- goal data -------------------------------------------------------------
// kind: doc | test | optdoc | opttest
// file: the ONE new file the goal creates (parallel-safety: unique per goal)
// src:  read-only source(s) the brain must read
// kw:   keywords for the grep check (docs: all must appear; tests: first)
// eff:  S (<~60 min) / M (~85 min) / L (>85 min, may need multiple done rounds)
const G = [
  // ============================== DAY 5 — high-value docs ==============================
  { id: "day5-1", kind: "doc", file: "docs/queue-cli.md", src: "bin/steroids-queue.mjs", kw: ["queue", "approve", "tick", "repin"], eff: "L",
    purpose: "Create docs/queue-cli.md: CLI reference for bin/steroids-queue.mjs — every subcommand (add, approve, claim, tick, seal, repin, pin, backlog, status, list), its flags, exit codes, and how auto-approve/pin interact. Complements docs/queue-law.md (leases/law) by documenting the command surface. Do not edit queue-law.md." },
  { id: "day5-2", kind: "doc", file: "docs/browser-agent.md", src: "harness/browser-agent.mjs", kw: ["browser", "vega", "abstain", "criteria"], eff: "M",
    purpose: "Create docs/browser-agent.md: module reference for harness/browser-agent.mjs — ask(), buildDecisionInput() (1-based criteria, maxOptions cap, DONE option), decide() action/element/label shape, action timeout, and how the Vega gate (route/abstain/confidence) wraps replies. Cross-reference docs/vega-gating-audit.md for the gating audit instead of repeating it." },
  { id: "day5-3", kind: "doc", file: "docs/auto-rate.md", src: "harness/auto-rate.mjs", kw: ["rate", "tap", "circular", "ledger"], eff: "M",
    purpose: "Create docs/auto-rate.md: document harness/auto-rate.mjs — rateTask execution, TAP output, why gate/laya-rate checks are rejected as circular, why prose checks are waiting-human not zero, and how ledger rows record executed provenance." },
  { id: "day5-4", kind: "doc", file: "docs/doctor.md", src: "harness/doctor.mjs", kw: ["doctor", "ready", "degraded", "verdict"], eff: "S",
    purpose: "Create docs/doctor.md: document harness/doctor.mjs — the checks it runs (core files, gate cache freshness, MCP tools, node version), ready vs degraded verdicts, --json schema, and exit codes (0 ready, 1 degraded)." },
  { id: "day5-5", kind: "doc", file: "docs/work-loop.md", src: "scripts/work-loop.mjs", kw: ["loop", "round", "verifier", "budget"], eff: "L",
    purpose: "Create docs/work-loop.md: module reference for scripts/work-loop.mjs — one-run-per-claim execution, round/attempt caps, wall-clock and cost budget guards, verifier integration, and feedback injection of previous failures. Complements docs/loop-runbook.md (operations) and docs/24h-worker-runbook.md (service); do not edit those." },
  { id: "day5-6", kind: "doc", file: "docs/plugin-completion-loop.md", src: "harness/plugins/completion-loop.js", kw: ["plugin", "gate", "drain", "lesson"], eff: "L",
    purpose: "Create docs/plugin-completion-loop.md: document harness/plugins/completion-loop.js — gatePasses() fail-closed logic, the NOT VERIFIED latch, drain-behind-gate ordering, buildLessons injection into context, and the quiet context output rules." },
  { id: "day5-7", kind: "doc", file: "docs/mcp-resources.md", src: "mcp/resources.mjs, steroids-mcp.mjs, mcp/prompts.mjs", kw: ["mcp", "resource", "prompt", "tool"], eff: "L",
    purpose: "Create docs/mcp-resources.md: document the MCP surface — mcp/resources.mjs resource catalog and MCPPrompts, steroids-mcp.mjs stdio server, tool names/shapes (steroids_memory_* and friends), and how agents discover them. CLINE-PLUGIN.md covers the Cline port; do not duplicate it." },
  { id: "day5-8", kind: "doc", file: "docs/sim-ledger.md", src: "sim-ledger.mjs", kw: ["sim", "ledger", "problem", "row"], eff: "M",
    purpose: "Create docs/sim-ledger.md: document sim-ledger.mjs — SIM ledger rows, problem records, resolution flow, and how the gate/status surface open SIM problems." },
  { id: "day5-9", kind: "doc", file: "docs/laya-gateway.md", src: "laya-local-gateway.mjs", kw: ["laya", "gateway", "health", "503"], eff: "M",
    purpose: "Create docs/laya-gateway.md: document laya-local-gateway.mjs — /health honesty about the SDK, /v1/systemone and /v1/vision routes, structured 503s in no-SDK mode so the harness falls back, bad-JSON 400s, and stand-in labelling." },
  { id: "day5-10", kind: "doc", file: "docs/laya-rate.md", src: "laya-rate.mjs", kw: ["laya", "rate", "confidence", "abstain"], eff: "M",
    purpose: "Create docs/laya-rate.md: document laya-rate.mjs — how answers are rated, confidence handling, abstain/review rejection, and why this script is never itself used as a gate check (circularity). Documentation only: the checks for this goal must not execute laya-rate." },
  { id: "day5-11", kind: "doc", file: "docs/visual-compare.md", src: "visual-compare.mjs", kw: ["compare", "pixel", "parity", "diff"], eff: "M",
    purpose: "Create docs/visual-compare.md: document visual-compare.mjs — image comparison modes, pixel/parity computation, what counts as a real match, and how results feed evidence honesty rules." },
  { id: "day5-12", kind: "doc", file: "docs/queue-state-machine.md", src: "scripts/queue-state.mjs", kw: ["state", "verifier_pass", "parked", "terminal"], eff: "S",
    purpose: "Create docs/queue-state-machine.md: document scripts/queue-state.mjs — the task state machine (todo → claimed → working → verifier_pass → done / parked), which events are legal from each state, that done is reachable ONLY through verifier_pass, agent_done is a no-op, and done is terminal." },
  { id: "day5-13", kind: "doc", file: "docs/rules.md", src: "harness/core/rules-core.mjs, harness/core/rules-domain.md", kw: ["rules", "domain", "snippet"], eff: "S",
    purpose: "Create docs/rules.md: document harness/core/rules-core.mjs — CORE_RULES (invariant half) vs rules-domain.md (domain half read fresh per call), rulesSnippet() composition, and why the split exists (improvement loops may edit only the domain half)." },
  { id: "day5-14", kind: "doc", file: "docs/done-verify.md", src: "harness/done/verify.mjs", kw: ["verify", "retry", "weak", "exit"], eff: "L",
    purpose: "Create docs/done-verify.md: module reference for harness/done/verify.mjs — check execution, retry with recorded attempts, weak-check warnings, backoff, artifacts rendering, and exit codes (0 DONE_PASS, 1 DONE_FAIL, 3 DONE_UNVERIFIABLE, 4 DONE_TAMPERED, 2 no contract)." },

  // ============================== DAY 6 — docs ==============================
  { id: "day6-1", kind: "doc", file: "docs/done-cli.md", src: "harness/done/cli.mjs", kw: ["done", "init", "lock", "status"], eff: "M",
    purpose: "Create docs/done-cli.md: module reference for harness/done/cli.mjs — init/verify/status/lock/unlock/install/reset subcommand wiring, flag handling, and the ESCALATED status output naming failing checks plus the smallest human step." },
  { id: "day6-2", kind: "doc", file: "docs/done-explain.md", src: "harness/done/explain.mjs", kw: ["explain", "verdict", "failure"], eff: "S",
    purpose: "Create docs/done-explain.md: document harness/done/explain.mjs — how it explains the last done block (failing checks, output tails, stage ladder) and when to reach for it after a DONE_FAIL." },
  { id: "day6-3", kind: "doc", file: "docs/plugin-laya-advisor.md", src: "harness/plugins/laya-advisor.js", kw: ["laya", "advisor", "hook", "mute"], eff: "M",
    purpose: "Create docs/plugin-laya-advisor.md: document harness/plugins/laya-advisor.js — when the Laya advisor hook fires, the below-60% mute rule, what it injects, and why it never dumps memory recall." },
  { id: "day6-4", kind: "doc", file: "docs/plugin-laya-reasoner.md", src: "harness/plugins/laya-reasoner.js", kw: ["reasoner", "laya", "prompt"], eff: "M",
    purpose: "Create docs/plugin-laya-reasoner.md: document harness/plugins/laya-reasoner.js — the reasoning prompt shape, how Laya suggestions are surfaced to the agent, and its failure modes." },
  { id: "day6-5", kind: "doc", file: "docs/plugins-index.md", src: "harness/plugins/*.js, plugins/opencode/*.js", kw: ["plugin", "mirror", "opencode"], eff: "M",
    purpose: "Create docs/plugins-index.md: one section per shipped plugin (completion-loop, context-hygiene, enforcement, laya-advisor, laya-reasoner, observability) — purpose, hook events, config — plus the harness/plugins ↔ plugins/opencode mirror relationship and the drift risk between the two copies (their completion-loop.js already differ slightly)." },
  { id: "day6-6", kind: "doc", file: "docs/standard-tool.md", src: "harness/tools/standard-tool.mjs", kw: ["tool", "schema", "annotation", "version"], eff: "M",
    purpose: "Create docs/standard-tool.md: document harness/tools/standard-tool.mjs — the idempotent/annotated/versioned tool wrapper, schema declaration, agent-readable errors, and how tools enter the MCP surface." },
  { id: "day6-7", kind: "doc", file: "docs/evidence.md", src: "harness/evidence.mjs", kw: ["evidence", "record", "session", "parity"], eff: "M",
    purpose: "Create docs/evidence.md: module reference for harness/evidence.mjs — evidence record lifecycle, task/session binding, re-validation of current files (byte changes detected), imageProofs fabrication rules, and parity computation. Angle: records and lifecycle — the manifest/pack angle belongs to the separate evidence-pack doc; do not duplicate it." },
  { id: "day6-8", kind: "doc", file: "docs/lessons.md", src: "harness/lessons.mjs", kw: ["lessons", "gate", "blocked", "mine"], eff: "M",
    purpose: "Create docs/lessons.md: document harness/lessons.mjs — mineGateFails/recordGateFail/readJsonl, buildLessons scoping by taskId, and how repeated identical failures render as BLOCKED (counts, not vibes)." },
  { id: "day6-9", kind: "doc", file: "docs/vm-lessons.md", src: "harness/vm-lessons.mjs", kw: ["vm", "lessons", "ledger"], eff: "M",
    purpose: "Create docs/vm-lessons.md: document harness/vm-lessons.mjs — VM-side lesson mining, its ledger sources, and how it differs from harness/lessons.mjs." },
  { id: "day6-10", kind: "doc", file: "docs/probe.md", src: "harness/probe.mjs", kw: ["probe", "capture", "run"], eff: "S",
    purpose: "Create docs/probe.md: document harness/probe.mjs — what a probe captures (runs, outputs), where probe results land, and how probes feed gate/lessons inputs." },
  { id: "day6-11", kind: "doc", file: "docs/ctx-shim.md", src: "harness/ctx-shim.mjs", kw: ["context", "shim", "session"], eff: "S",
    purpose: "Create docs/ctx-shim.md: document harness/ctx-shim.mjs — the context shim's role between agent sessions and harness state, what it injects, and its boundaries." },
  { id: "day6-12", kind: "doc", file: "docs/error-chain.md", src: "harness/core/error-chain.mjs", kw: ["error", "chain", "diagnose"], eff: "S",
    purpose: "Create docs/error-chain.md: document harness/core/error-chain.mjs — per-session error tracking (recordToolResult), lastErrorFile/Time/Count state, and how it enforces the never-stack-an-error rule." },
  { id: "day6-13", kind: "doc", file: "docs/payload-shape.md", src: "harness/core/payload-shape.mjs", kw: ["payload", "shape", "validate"], eff: "S",
    purpose: "Create docs/payload-shape.md: document harness/core/payload-shape.mjs — the payload shapes it validates/normalizes, why they exist, and their failure behaviour." },
  { id: "day6-14", kind: "doc", file: "docs/gate-core.md", src: "harness/core/gate-core.mjs", kw: ["gate", "threshold", "active"], eff: "S",
    purpose: "Create docs/gate-core.md: document harness/core/gate-core.mjs — activeState() reuse of evals/harness-score.mjs, GATE OPEN/CLOSED text construction, describeGate, and the 15-minute TTL constant. Angle: gate text/state — cache semantics live in docs/gate-cache.md; do not duplicate it." },

  // ============================== DAY 7 — docs ==============================
  { id: "day7-1", kind: "doc", file: "docs/laya-core.md", src: "harness/core/laya-core.mjs", kw: ["laya", "router", "checkin", "server"], eff: "M",
    purpose: "Create docs/laya-core.md: document harness/core/laya-core.mjs — the shared Laya router client (harness/OpenCode/Cline), ensureServer() boot-with-timeout behaviour, /v1/systemone usage, and the ~/.laya-checkins.jsonl checkin log." },
  { id: "day7-2", kind: "doc", file: "docs/clm-rate.md", src: "clm-rate.mjs", kw: ["clm", "rank", "head", "score"], eff: "M",
    purpose: "Create docs/clm-rate.md: document clm-rate.mjs — CLM head ranking of candidates, input/output shapes, and its place in the evaluation ladder (Tier 3 compute per docs/inventory-2026-12-11.md)." },
  { id: "day7-3", kind: "doc", file: "docs/clm-trajectory.md", src: "clm-trajectory.py", kw: ["clm", "trajectory", "embed", "rank"], eff: "M",
    purpose: "Create docs/clm-trajectory.md: document clm-trajectory.py — trajectory encoding, the fake-embedder wiring used in tests, and why a missing encoder exits 3 unverifiable instead of faking a ranking." },
  { id: "day7-4", kind: "doc", file: "docs/gate-explain.md", src: "gate-explain.mjs", kw: ["gate", "explain", "verdict"], eff: "S",
    purpose: "Create docs/gate-explain.md: document the root gate-explain.mjs tool — what it explains about a gate verdict, its inputs, and how it differs from harness/done/explain.mjs." },
  { id: "day7-5", kind: "doc", file: "docs/harness-shot.md", src: "harness-shot.mjs", kw: ["shot", "capture", "render"], eff: "M",
    purpose: "Create docs/harness-shot.md: document harness-shot.mjs — screenshot capture for harness sessions, size/viewport handling, output paths, and how shots become evidence." },
  { id: "day7-6", kind: "doc", file: "docs/laya-server.md", src: "laya-server.mjs, laya-server-fitted.mjs", kw: ["server", "model", "weights"], eff: "S",
    purpose: "Create docs/laya-server.md: document laya-server.mjs and laya-server-fitted.mjs — what each serves, model/weights expectations, and when to use the fitted variant." },
  { id: "day7-7", kind: "doc", file: "docs/vm-tools.md", src: "vm.mjs, vm-gate-status.mjs", kw: ["vm", "gate", "cache", "refresh"], eff: "S",
    purpose: "Create docs/vm-tools.md: document vm.mjs and vm-gate-status.mjs — Oracle VM interaction, gate cache refresh, VM_HOST opt-in (local-first), and VM_UNKNOWN/VM_PASS labelling." },
  { id: "day7-8", kind: "doc", file: "docs/create-demo-gif.md", src: "create-demo-gif.mjs", kw: ["gif", "frame", "scene"], eff: "M",
    purpose: "Create docs/create-demo-gif.md: document create-demo-gif.mjs — scene/frame composition for the demo GIF, its inputs, and how to regenerate README demo assets." },
  { id: "day7-9", kind: "doc", file: "docs/system1.md", src: "scripts/system1-loop.sh, scripts/system1-up.sh", kw: ["system1", "loop", "launch"], eff: "S",
    purpose: "Create docs/system1.md: document scripts/system1-loop.sh and scripts/system1-up.sh — what System-1 loops do here, launch/retry behaviour, and operational cautions." },
  { id: "day7-10", kind: "doc", file: "docs/agent-visibility.md", src: "scripts/agent-visibility/cursor-tour.mjs, scripts/agent-visibility/room.html", kw: ["visibility", "cursor", "tour"], eff: "S",
    purpose: "Create docs/agent-visibility.md: document scripts/agent-visibility/ — the agent room tail view (room.html) and cursor tour (cursor-tour.mjs) over live agent screens, when to use them, and their read-only nature." },
  { id: "day7-11", kind: "doc", file: "docs/contract-schema.md", src: "steroids.contract.json, harness/done/contract.mjs", kw: ["contract", "check", "schema", "lock"], eff: "M",
    purpose: "Create docs/contract-schema.md: consolidate the done-contract schema — every field of steroids.contract.json, the five check kinds (run/file/web/http/json) with their options, normalization limits, and lock/tamper semantics. README has a summary table; this doc is the single-source reference." },
  { id: "day7-12", kind: "doc", file: "docs/completions.md", src: "completions/ (bash/zsh/fish), evals/completions.test.mjs", kw: ["completion", "shell", "install"], eff: "S",
    purpose: "Create docs/completions.md: document shell completions — which shells are supported, where completions live, how to install them per shell, and what commands they cover (steroids, done, gate)." },
  { id: "day7-13", kind: "doc", file: "docs/cli-flags.md", src: "harness/run.mjs", kw: ["command", "flag", "exit"], eff: "L",
    purpose: "Create docs/cli-flags.md: exhaustive flag inventory extracted from harness/run.mjs source — every top-level command and every flag it accepts, with defaults and exit codes. This is a source audit: every entry must trace to real code in run.mjs, not to docs/reference.md prose. Effort L: may exceed one window; prioritize the command groups docs.test.mjs lists (done, gate, status, evidence, check, lessons, context, memory, probe, eval, sessions, pin, graph, resume, server, tools, browser, craft, compare, skill, doctor, mcp:capabilities, mcp:inspect)." },
  { id: "day7-14", kind: "doc", file: "docs/module-map.md", src: "whole repo (harness/, scripts/, bin/, mcp/)", kw: ["module", "test", "coverage"], eff: "L",
    purpose: "Create docs/module-map.md: inventory table of every source module in harness/ (incl. core/, done/, plugins/, tools/), scripts/, bin/, mcp/ and root *.mjs — one row each: purpose, approx lines, which evals/*.test.mjs cover it (or NONE), which docs/*.md document it (or NONE). Built by listing files and grepping test imports, NOT from memory. Effort L." },

  // ============================== DAY 8 — 3 docs + 11 tests ==============================
  { id: "day8-1", kind: "doc", file: "docs/eval-matrix.md", src: "evals/*.test.mjs, evals/*.mjs", kw: ["eval", "test", "gap", "coverage"], eff: "L",
    purpose: "Create docs/eval-matrix.md: matrix of every evals/ file (tests and helper scripts) — what behaviour each covers, which npm script group runs it (package.json test:* targets), and the coverage gaps that remain (modules with no test). Verify by reading test names, not guessing. Effort L." },
  { id: "day8-2", kind: "doc", file: "docs/done-presets.md", src: "harness/done/presets.mjs", kw: ["preset", "node", "rust"], eff: "S",
    purpose: "Create docs/done-presets.md: document the done init presets (node, nextjs, python-uv, rust) — every check each preset expands, the condition system (if/if_any/unless/script) that keeps presets honest, and which checks get stripped before writing." },
  { id: "day8-3", kind: "doc", file: "docs/judges.md", src: "evals/agent-judge.mjs, evals/llm-judge.mjs, evals/code-evaluators.mjs", kw: ["judge", "score", "calibration", "abc"], eff: "L",
    purpose: "Create docs/judges.md: document the evaluation judges — code evaluators, calibrated LLM judge, agent-as-a-judge (executed-evidence scoring), and how they combine into eval scores. Angle: how judging works internally; eval-cli.test.mjs already covers CLI exit paths. Effort L." },
  { id: "day8-4", kind: "test", file: "evals/error-chain.test.mjs", src: "harness/core/error-chain.mjs", kw: ["error"], eff: "S",
    note: "Module mkdirs $HOME/.steroids/harness/state at import — set process.env.HOME to a temp dir BEFORE importing, or test the pure recordToolResult/errorCount semantics inline.",
    purpose: "Create evals/error-chain.test.mjs (node:test) testing error-chain semantics: a failed tool result increments errorCount and records lastErrorFile, a success does not stack on the previous error, per-session state is isolated, and file extraction from tool input works. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-5", kind: "test", file: "evals/payload-shape.test.mjs", src: "harness/core/payload-shape.mjs", kw: ["payload"], eff: "S",
    purpose: "Create evals/payload-shape.test.mjs (node:test) testing payload-shape validation: a well-formed payload passes, a missing required field is rejected, wrong-typed fields are rejected, and normalization is idempotent. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-6", kind: "test", file: "evals/gate-core.test.mjs", src: "harness/core/gate-core.mjs", kw: ["gate"], eff: "S",
    note: "gate-core imports evals/harness-score.mjs via paths.mjs — prefer testing the pure text/state semantics inline (GATE OPEN/CLOSED shape, threshold comparison, TTL constant) rather than importing.",
    purpose: "Create evals/gate-core.test.mjs (node:test) testing gate text/state semantics inline: below-threshold renders GATE CLOSED, at/above renders OPEN, an inactive session yields the NO HARNESS TASK ACTIVE form, and the TTL constant is 15 minutes. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-7", kind: "test", file: "evals/laya-core.test.mjs", src: "harness/core/laya-core.mjs", kw: ["laya"], eff: "M",
    note: "NEVER call ensureServer() (it spawns a detached server) and never make network calls — test pure helpers inline (checkin row formatting, answer/confidence parsing, option-letter validation).",
    purpose: "Create evals/laya-core.test.mjs (node:test) testing laya-core pure logic inline: checkin rows serialize as JSONL with the expected fields, valid option letters parse to choices, invalid/empty replies yield abstain-shaped results, and confidence gating accepts/rejects at the boundary. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-8", kind: "test", file: "evals/done-explain.test.mjs", src: "harness/done/explain.mjs", kw: ["explain"], eff: "S",
    purpose: "Create evals/done-explain.test.mjs (node:test) testing explain formatting: a failing check names the check and shows an output tail, a passing verdict explains success, and a missing/absent last block is reported honestly instead of throwing. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-9", kind: "test", file: "evals/ctx-shim.test.mjs", src: "harness/ctx-shim.mjs", kw: ["context"], eff: "S",
    purpose: "Create evals/ctx-shim.test.mjs (node:test) testing ctx-shim semantics inline: context assembly includes the active-task facts it promises, omits them when no task is active, and never leaks secret-looking values. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-10", kind: "test", file: "evals/probe.test.mjs", src: "harness/probe.mjs", kw: ["probe"], eff: "S",
    purpose: "Create evals/probe.test.mjs (node:test) testing probe result semantics inline: a probe records command + exit status, failing probes are retained (not dropped), and probe output is capped/truncated as the source does. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-11", kind: "test", file: "evals/queue-once.test.mjs", src: "harness/queue-once.mjs", kw: ["queue"], eff: "S",
    purpose: "Create evals/queue-once.test.mjs (node:test) testing queue-once decision logic inline: a single-shot claim/verify/run decision returns the right action for each queue state (idle, active item, finished item), and never claims twice in one run. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-12", kind: "test", file: "evals/paths.test.mjs", src: "harness/paths.mjs", kw: ["path"], eff: "S",
    note: "Use a temp HOME where needed; do not write outside the temp dir.",
    purpose: "Create evals/paths.test.mjs (node:test) testing harness/paths.mjs resolution: importLib resolves repo-relative modules from a different cwd, resolved paths are absolute and inside the repo, and a missing module yields a clear error. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-13", kind: "test", file: "evals/vm-lessons.test.mjs", src: "harness/vm-lessons.mjs", kw: ["lesson"], eff: "M",
    purpose: "Create evals/vm-lessons.test.mjs (node:test) testing vm-lessons mining inline: identical VM failures aggregate into one counted lesson, distinct failures stay separate, and empty ledgers yield no lessons instead of throwing. At least 3 top-level test() calls; must pass node --test." },
  { id: "day8-14", kind: "test", file: "evals/cline-watcher.test.mjs", src: "harness/cline-watcher.mjs", kw: ["cline"], eff: "S",
    purpose: "Create evals/cline-watcher.test.mjs (node:test) testing cline-watcher semantics inline: the watcher detects the events it promises (task start/finish), ignores unrelated lines, and never double-reports one event. At least 3 top-level test() calls; must pass node --test." },

  // ============================== DAY 9 — 14 tests ==============================
  { id: "day9-1", kind: "test", file: "evals/enforcement.test.mjs", src: "harness/plugins/enforcement.js", kw: ["violation"], eff: "S",
    purpose: "Create evals/enforcement.test.mjs (node:test) testing the enforcement plugin inline: denied actions produce a recorded violation, allowed actions pass through silently, and the plugin never silently drops a call without recording. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-2", kind: "test", file: "evals/observability.test.mjs", src: "harness/plugins/observability.js", kw: ["audit"], eff: "S",
    purpose: "Create evals/observability.test.mjs (node:test) testing the observability plugin inline: events are appended as JSONL rows with the expected fields, malformed events are skipped not fatal, and ordering is preserved. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-3", kind: "test", file: "evals/laya-advisor.test.mjs", src: "harness/plugins/laya-advisor.js", kw: ["advisor"], eff: "M",
    purpose: "Create evals/laya-advisor.test.mjs (node:test) testing laya-advisor logic inline: suggestions below the confidence mute threshold are suppressed, above-threshold suggestions are surfaced, and a failing/absent Laya yields no suggestion (never a fabricated one). At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-4", kind: "test", file: "evals/laya-reasoner.test.mjs", src: "harness/plugins/laya-reasoner.js", kw: ["reasoner"], eff: "M",
    purpose: "Create evals/laya-reasoner.test.mjs (node:test) testing laya-reasoner prompt/response handling inline: the prompt includes the task facts it promises, a well-formed reply maps to a suggestion, and a malformed reply degrades gracefully. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-5", kind: "test", file: "evals/gate-explain.test.mjs", src: "gate-explain.mjs", kw: ["explain"], eff: "S",
    purpose: "Create evals/gate-explain.test.mjs (node:test) testing gate-explain formatting inline: a CLOSED verdict explains why (score below threshold), an OPEN verdict explains completion, and a missing cache/stale verdict is reported as unknown-fail rather than pass. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-6", kind: "test", file: "evals/harness-shot.test.mjs", src: "harness-shot.mjs", kw: ["shot"], eff: "S",
    note: "Do NOT capture real screenshots — test pure arg/size/output-path logic inline only.",
    purpose: "Create evals/harness-shot.test.mjs (node:test) testing harness-shot pure logic inline: size specs (WxH lists) parse correctly, bad specs are rejected, and output path construction is deterministic. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-7", kind: "test", file: "evals/clm-rate.test.mjs", src: "clm-rate.mjs", kw: ["rate"], eff: "S",
    note: "Do NOT execute clm-rate or spawn any server — inline pure ranking/scoring logic only.",
    purpose: "Create evals/clm-rate.test.mjs (node:test) testing CLM rating logic inline: candidate ranking orders by score, ties break deterministically, and empty candidate lists yield an empty ranking instead of throwing. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-8", kind: "test", file: "evals/laya-rate.test.mjs", src: "laya-rate.mjs", kw: ["laya"], eff: "S",
    note: "Do NOT execute laya-rate or spawn a server (its checks would be circular) — inline answer-parsing/fallback logic only.",
    purpose: "Create evals/laya-rate.test.mjs (node:test) testing laya-rate answer handling inline: a valid choice letter maps to the right option, an invalid letter yields abstain/review, and low confidence routes to the deterministic fallback. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-9", kind: "test", file: "evals/laya-server.test.mjs", src: "laya-server.mjs, laya-server-fitted.mjs", kw: ["server"], eff: "S",
    note: "Do NOT bind ports or spawn servers — test pure request/response shaping or route-decision logic inline.",
    purpose: "Create evals/laya-server.test.mjs (node:test) testing laya-server pure logic inline: route decisions map known paths to handlers and unknown paths to 404-shaped results, and response bodies carry the fields clients expect. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-10", kind: "test", file: "evals/sim-ledger.test.mjs", src: "sim-ledger.mjs", kw: ["ledger"], eff: "M",
    purpose: "Create evals/sim-ledger.test.mjs (node:test) testing SIM ledger semantics inline (temp dirs only): appending rows preserves order, problem records resolve exactly once, and reading an empty ledger yields no problems instead of throwing. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-11", kind: "test", file: "evals/visual-compare.test.mjs", src: "visual-compare.mjs", kw: ["compare"], eff: "M",
    purpose: "Create evals/visual-compare.test.mjs (node:test) testing comparison logic inline: identical inputs report a match, differing inputs report the diff region/count, and degenerate inputs (missing file, empty buffer) fail honestly. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-12", kind: "test", file: "evals/vm-tools.test.mjs", src: "vm.mjs, vm-gate-status.mjs", kw: ["gate"], eff: "S",
    note: "No network/VM calls — inline label/cache semantics only.",
    purpose: "Create evals/vm-tools.test.mjs (node:test) testing VM gate tooling inline: an unreachable VM yields VM_UNKNOWN (never a pass), a fresh cache within TTL is used, and a stale cache fails closed. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-13", kind: "test", file: "evals/memory-recall.test.mjs", src: "memory-recall.mjs", kw: ["recall"], eff: "S",
    purpose: "Create evals/memory-recall.test.mjs (node:test) testing memory-recall formatting inline (temp HOME): recalled items render in the expected shape, empty memory yields an empty (not error) result, and oversized recalls are capped. At least 3 top-level test() calls; must pass node --test." },
  { id: "day9-14", kind: "test", file: "evals/create-demo-gif.test.mjs", src: "create-demo-gif.mjs", kw: ["frame"], eff: "S",
    note: "Do NOT render a real GIF — test frame/scene composition logic inline.",
    purpose: "Create evals/create-demo-gif.test.mjs (node:test) testing demo-GIF composition inline: the scene list matches the four early-exit scenes, frame ordering is deterministic, and an unknown scene name is rejected. At least 3 top-level test() calls; must pass node --test." },

  // ============================== DAY 10 — 6 tests + 8 docs ==============================
  { id: "day10-1", kind: "test", file: "evals/mcp-resources.test.mjs", src: "mcp/resources.mjs", kw: ["resource"], eff: "M",
    note: "mcp-core.test.mjs already covers MCPPrompts/prompts-get and ServerRegistry/ToolDiscovery/StandardTool — this file must target the RESOURCE catalog shape only (resources/list entries, URI shapes, content types), not re-test what mcp-core covers.",
    purpose: "Create evals/mcp-resources.test.mjs (node:test) testing the MCP resource catalog: every listed resource has a URI and a title, resource content is fetchable and non-empty for a known URI, and an unknown URI yields a clear error. At least 3 top-level test() calls; must pass node --test." },
  { id: "day10-2", kind: "test", file: "evals/browser-agent.test.mjs", src: "harness/browser-agent.mjs, harness/core/orchestrator-core.mjs", kw: ["decide"], eff: "M",
    note: "browser-wait.test.mjs covers pageReady/waitForPage/buildDecisionInput — this file must target decide() gating only (acceptVegaChoice integration: route/abstain/confidence/unbound), inline, with NO network or Vega calls.",
    purpose: "Create evals/browser-agent.test.mjs (node:test) testing decide() Vega gating inline: a gated singleton choice with route=auto and sufficient confidence is applied, an abstain reply yields an error action (choice never applied), a classic/no-route reply is rejected as vega-gated, and low confidence falls back. At least 3 top-level test() calls; must pass node --test." },
  { id: "day10-3", kind: "test", file: "evals/rules-core.test.mjs", src: "harness/core/rules-core.mjs", kw: ["rules"], eff: "S",
    purpose: "Create evals/rules-core.test.mjs (node:test) testing rules-core: rulesSnippet() without domain returns CORE_RULES only, with domain appends the DOMAIN RULES block, the one-task-at-a-time and secrets rules are present in CORE_RULES, and a missing rules-domain.md degrades to empty (not throw). At least 3 top-level test() calls; must pass node --test." },
  { id: "day10-4", kind: "test", file: "evals/package-scripts.test.mjs", src: "package.json", kw: ["script"], eff: "S",
    purpose: "Create evals/package-scripts.test.mjs (node:test): read package.json (read-only) and assert every npm script that references a repo file points at a file that exists (parse each script string for .mjs/.js/.json paths), and that the bin entries resolve. No script may be executed. At least 3 top-level test() calls; must pass node --test." },
  { id: "day10-5", kind: "test", file: "evals/recipes.test.mjs", src: "examples/recipes/*.json", kw: ["recipe"], eff: "S",
    purpose: "Create evals/recipes.test.mjs (node:test): every examples/recipes/*.json parses as JSON, carries the fields the README recipe format promises (goal plus checks or equivalent), and no recipe contains absolute /home paths. At least 3 top-level test() calls; must pass node --test." },
  { id: "day10-6", kind: "test", file: "evals/agent-doc-commands.test.mjs", src: "agents/steroids.md, README.md, harness/run.mjs", kw: ["command"], eff: "M",
    purpose: "Create evals/agent-doc-commands.test.mjs (node:test): extract every `run.mjs <cmd>` command reference from agents/steroids.md and README.md (read-only) and assert each is a real top-level command in harness/run.mjs source — doc-drift detection. At least 3 top-level test() calls; must pass node --test." },
  { id: "day10-7", kind: "doc", file: "docs/graph-commands.md", src: "harness/run.mjs (graph group)", kw: ["graph", "plan", "checkpoint"], eff: "M",
    purpose: "Create docs/graph-commands.md: deep-dive on the graph command family — init/plan/step/run/resume/checkpoint/state with their real flags from run.mjs source, session-id rules (ses_ prefix), and checkpoint schema basics. Complements the short reference.md entry." },
  { id: "day10-8", kind: "doc", file: "docs/memory-commands.md", src: "harness/run.mjs (memory group), harness/core/memory.mjs", kw: ["memory", "record", "retrieve"], eff: "M",
    purpose: "Create docs/memory-commands.md: deep-dive on memory record/retrieve/consolidate/stats — the four layers (working/episodic/semantic/procedural), record shapes, and retrieval behaviour, from source. Complements reference.md and ADVANCED.md concepts." },
  { id: "day10-9", kind: "doc", file: "docs/tools-commands.md", src: "harness/run.mjs (tools group), harness/core/tool-discovery.mjs", kw: ["tools", "search", "catalog"], eff: "M",
    purpose: "Create docs/tools-commands.md: deep-dive on the progressive tool-discovery surface — search_tools/get_schema/call flow, catalog/stats/meta output, and the token-saving rationale, from source." },
  { id: "day10-10", kind: "doc", file: "docs/eval-commands.md", src: "harness/run.mjs (eval group), evals/eval-cli paths", kw: ["eval", "suite", "judge"], eff: "M",
    purpose: "Create docs/eval-commands.md: deep-dive on eval run/abc/code/llm-judge/agent-judge — suites, profile evidence rules, honest exit 3 paths, and the pilot suite, from source. Do not duplicate docs/judges.md internals." },
  { id: "day10-11", kind: "doc", file: "docs/server-commands.md", src: "harness/run.mjs (server group), harness/core/server-registry.mjs", kw: ["server", "connect", "registry"], eff: "M",
    purpose: "Create docs/server-commands.md: deep-dive on server list/connect/disconnect/auto — stdio client lifecycle, registry state, and failure handling, from source." },
  { id: "day10-12", kind: "doc", file: "docs/mcp-commands.md", src: "harness/run.mjs (mcp:* group), steroids-mcp.mjs", kw: ["mcp", "capabilities", "inspect"], eff: "S",
    purpose: "Create docs/mcp-commands.md: document mcp:capabilities and mcp:inspect output shapes and how they relate to the steroids-mcp stdio server. Short but real: every claim traceable to source." },
  { id: "day10-13", kind: "doc", file: "docs/core-graph-engine.md", src: "harness/core/graph-engine.mjs", kw: ["graph", "state", "node"], eff: "M",
    note: "TIER 3 — lowest-value docs: graph-checkpoint.test.mjs and ADVANCED.md already cover this ground conceptually; this doc is a module-API reference only.",
    purpose: "Create docs/core-graph-engine.md: module reference for harness/core/graph-engine.mjs — state machine construction, node/edge semantics, step execution, and how checkpoints attach. Module-API angle only; do not re-explain LangGraph-style concepts from ADVANCED.md." },
  { id: "day10-14", kind: "doc", file: "docs/core-memory.md", src: "harness/core/memory.mjs", kw: ["memory", "episodic", "semantic"], eff: "M",
    note: "TIER 3 — module-API angle only; concepts live in ADVANCED.md.",
    purpose: "Create docs/core-memory.md: module reference for harness/core/memory.mjs — the four layers' record shapes, record()/retrieve() contracts, type validation, and context-window behaviour for working memory." },

  // ============================== DAY 11 — 10 docs + 1 test ==============================
  { id: "day11-1", kind: "doc", file: "docs/core-retrieval.md", src: "harness/core/retrieval.mjs", kw: ["retrieval", "recall", "score"], eff: "M",
    note: "TIER 3 — module-API angle only.",
    purpose: "Create docs/core-retrieval.md: module reference for harness/core/retrieval.mjs — retrieval scoring/ranking, tolerance for sparse records (missing tags/payload/steps), and how results feed context injection." },
  { id: "day11-2", kind: "doc", file: "docs/core-consolidation.md", src: "harness/core/consolidation.mjs", kw: ["consolidation", "merge", "fact"], eff: "M",
    note: "TIER 3 — module-API angle only.",
    purpose: "Create docs/core-consolidation.md: module reference for harness/core/consolidation.mjs — mergeSimilarFacts behaviour, pattern extraction guarantees (never [object Object]), and consolidation triggers." },
  { id: "day11-3", kind: "doc", file: "docs/core-checkpoint.md", src: "harness/core/checkpoint.mjs", kw: ["checkpoint", "schema", "migrate"], eff: "M",
    note: "TIER 3 — module-API angle only.",
    purpose: "Create docs/core-checkpoint.md: module reference for harness/core/checkpoint.mjs — checkpoint schema validation, path-traversal-safe id handling, getLatest tie-breaking, and migrateState guarantees." },
  { id: "day11-4", kind: "doc", file: "docs/core-human-in-loop.md", src: "harness/core/human-in-loop.mjs", kw: ["approval", "plan", "human"], eff: "M",
    note: "TIER 3 — module-API angle only; plan-mode.test.mjs covers behaviour.",
    purpose: "Create docs/core-human-in-loop.md: module reference for harness/core/human-in-loop.mjs — HumanInLoop/humanApprovalNode semantics, plan approval states (unapproved/rejected/approved), and deny-by-default with no approval record." },
  { id: "day11-5", kind: "doc", file: "docs/core-orchestrator.md", src: "harness/core/orchestrator-core.mjs", kw: ["orchestrator", "packet", "decide"], eff: "M",
    note: "TIER 3 — orchestrator-core.test.mjs covers behaviour; module-API angle only.",
    purpose: "Create docs/core-orchestrator.md: module reference for harness/core/orchestrator-core.mjs — the structured packet shape (no goal, no raw output, secrets scrubbed), sanitizeName redaction, acceptVegaChoice contract, and decideNextAction guarantees (never done/approve)." },
  { id: "day11-6", kind: "doc", file: "docs/core-tool-discovery.md", src: "harness/core/tool-discovery.mjs", kw: ["discovery", "progressive", "schema"], eff: "M",
    note: "TIER 3 — mcp-core.test.mjs covers behaviour; module-API angle only.",
    purpose: "Create docs/core-tool-discovery.md: module reference for harness/core/tool-discovery.mjs — the 3-layer progressive discovery (search → schema → call), caching, and idempotentHint handling." },
  { id: "day11-7", kind: "doc", file: "docs/core-server-registry.md", src: "harness/core/server-registry.mjs", kw: ["server", "registry", "stdio"], eff: "M",
    note: "TIER 3 — mcp-core.test.mjs covers behaviour; module-API angle only.",
    purpose: "Create docs/core-server-registry.md: module reference for harness/core/server-registry.mjs — stdio client creation, connect cleanup (no half-open records), concurrent ensureConnected single-spawn, and per-tool rate limiting." },
  { id: "day11-8", kind: "doc", file: "docs/core-state-schema.md", src: "harness/core/state-schema.mjs", kw: ["schema", "state", "migrate"], eff: "M",
    note: "TIER 3 — graph-checkpoint.test.mjs covers migrateState; module-API angle only.",
    purpose: "Create docs/core-state-schema.md: module reference for harness/core/state-schema.mjs — state shape validation (session id rules), migration guarantees (plan/approvals/memory/session identity preserved), and schema versioning." },
  { id: "day11-9", kind: "doc", file: "docs/core-calibration.md", src: "harness/core/calibration-core.mjs", kw: ["calibration", "scenario", "score"], eff: "M",
    note: "TIER 3 — vega-calibration.test.mjs covers behaviour; module-API angle only.",
    purpose: "Create docs/core-calibration.md: module reference for harness/core/calibration-core.mjs — scenarioPackets construction (deterministic labels, no goal text, no secrets), packetFromCheckResults, and scoreRow abstain/review rejection." },
  { id: "day11-10", kind: "doc", file: "docs/core-vision.md", src: "harness/core/vision-core.mjs", kw: ["vision", "caption", "cache"], eff: "S",
    note: "TIER 3 — captionImage is covered (conditionally skipped) by laya-gateway.test.mjs; keep this doc to the module's cache/labelling behaviour.",
    purpose: "Create docs/core-vision.md: module reference for harness/core/vision-core.mjs — captionImage flow through the gateway, vision cache location/keys, and stand-in labelling honesty." },
  { id: "day11-11", kind: "test", file: "evals/shell-scripts.test.mjs", src: "all repo *.sh", kw: ["bash"], eff: "S",
    purpose: "Create evals/shell-scripts.test.mjs (node:test): run `bash -n` (syntax-only, no execution) on every .sh file in the repo (setup-laya-upstream.sh, setup-system1.sh, infra/vm-audit.sh, scripts/system1-loop.sh, scripts/system1-up.sh, etc.) and assert all parse. At least 3 top-level test() calls; must pass node --test." },

  // ============================== OPTIONAL TIER (drop first) ==============================
  { id: "opt-1", kind: "optdoc", file: "docs/memory-recall.md", src: "memory-recall.mjs (49 lines)", kw: ["recall", "memory"], eff: "S", thin: true,
    purpose: "Create docs/memory-recall.md for memory-recall.mjs. THIN SOURCE (49 lines) — a 40-line doc risks padding; drop first if the pool needs trimming." },
  { id: "opt-2", kind: "optdoc", file: "docs/queue-once.md", src: "harness/queue-once.mjs (47 lines)", kw: ["queue", "once"], eff: "S", thin: true,
    purpose: "Create docs/queue-once.md for harness/queue-once.mjs. THIN SOURCE (47 lines) — drop first." },
  { id: "opt-3", kind: "optdoc", file: "docs/paths.md", src: "harness/paths.mjs (47 lines)", kw: ["path", "resolve"], eff: "S", thin: true,
    purpose: "Create docs/paths.md for harness/paths.mjs. THIN SOURCE (47 lines) — drop first." },
  { id: "opt-4", kind: "optdoc", file: "docs/cline-watcher.md", src: "harness/cline-watcher.mjs (86 lines)", kw: ["cline", "watcher"], eff: "S", thin: true,
    purpose: "Create docs/cline-watcher.md for harness/cline-watcher.mjs. PARTIALLY COVERED by CLINE-PLUGIN.md (Cline port guide) — drop first if redundant." },
  { id: "opt-5", kind: "optdoc", file: "docs/plugin-context-hygiene.md", src: "harness/plugins/context-hygiene.js (32 lines)", kw: ["context", "hygiene"], eff: "S", thin: true,
    purpose: "Create docs/plugin-context-hygiene.md for the 32-line context-hygiene plugin. THIN — the plugins-index doc (day6-5) already summarizes it; drop first." },
  { id: "opt-6", kind: "optdoc", file: "docs/plugin-enforcement.md", src: "harness/plugins/enforcement.js (45 lines)", kw: ["enforcement", "violation"], eff: "S", thin: true,
    purpose: "Create docs/plugin-enforcement.md for the 45-line enforcement plugin. THIN — drop first." },
  { id: "opt-7", kind: "optdoc", file: "docs/plugin-observability.md", src: "harness/plugins/observability.js (55 lines)", kw: ["observability", "audit"], eff: "S", thin: true,
    purpose: "Create docs/plugin-observability.md for the 55-line observability plugin. THIN — drop first." },
  { id: "opt-8", kind: "opttest", file: "evals/contract-file.test.mjs", src: "steroids.contract.json, harness/done/contract.mjs", kw: ["contract"], eff: "S",
    purpose: "Create evals/contract-file.test.mjs: validate the SHIPPED steroids.contract.json against the normalizer from harness/done/contract.mjs (read-only import) — angle: the real artifact stays schema-valid as the code evolves. done-contract.test.mjs covers the normalizer itself; keep this file-artifact-focused." },
  { id: "opt-9", kind: "opttest", file: "evals/harness-score.test.mjs", src: "evals/harness-score.mjs (349 lines)", kw: ["score"], eff: "M",
    purpose: "Create evals/harness-score.test.mjs: test harness-score.mjs activeState/scoring shape (used by gate-core and the context-hygiene plugin) — no test covers it directly today. Temp dirs only." },
  { id: "opt-10", kind: "opttest", file: "evals/agent-judge.test.mjs", src: "evals/agent-judge.mjs (551 lines)", kw: ["judge"], eff: "M",
    note: "eval-cli.test.mjs covers the CLI exit paths; target judge prompt/verdict-parsing internals only.",
    purpose: "Create evals/agent-judge.test.mjs: test agent-as-a-judge internals inline — executed-evidence verdict parsing, agreement scoring shapes, and honest handling of missing evidence. No LLM calls." },
  { id: "opt-11", kind: "opttest", file: "evals/code-evaluators.test.mjs", src: "evals/code-evaluators.mjs (290 lines)", kw: ["evaluator"], eff: "M",
    purpose: "Create evals/code-evaluators.test.mjs: test code-evaluator shapes — pass/fail/unverifiable classification, JUnit-adjacent edge handling, and score aggregation. Inline, no subprocesses." },
  { id: "opt-12", kind: "opttest", file: "evals/llm-judge.test.mjs", src: "evals/llm-judge.mjs (255 lines)", kw: ["judge"], eff: "S",
    note: "No LLM calls — parse/shape logic only.",
    purpose: "Create evals/llm-judge.test.mjs: test llm-judge response parsing inline — well-formed verdicts map to scores, malformed verdicts yield honest failures (never silent success). No LLM calls." },
  { id: "opt-13", kind: "opttest", file: "evals/pilot-tasks.test.mjs", src: "evals/pilot-tasks.mjs (181 lines)", kw: ["pilot"], eff: "S",
    purpose: "Create evals/pilot-tasks.test.mjs: test pilot task definitions — every task carries goal+checks, ids are unique, and pre-registered criteria are present. Read-only shape checks." },
  { id: "opt-14", kind: "opttest", file: "evals/harness-eval.test.mjs", src: "evals/harness-eval.mjs (674 lines)", kw: ["eval"], eff: "L",
    note: "Target pure aggregation/report-shaping logic only; eval-cli.test.mjs covers CLI behaviour.",
    purpose: "Create evals/harness-eval.test.mjs: test harness-eval aggregation/report shaping inline — score rollups, missing-result handling, and report field completeness. Effort L; drop first among tests if time-bound." },
  { id: "opt-15", kind: "opttest", file: "evals/build-orchestrator-rows.test.mjs", src: "evals/build-orchestrator-rows.mjs (116 lines)", kw: ["rows"], eff: "S",
    purpose: "Create evals/build-orchestrator-rows.test.mjs: test orchestrator-rows building — row shape from inputs, deterministic ordering, and empty-input handling. Read-only/inline." },
  { id: "opt-16", kind: "opttest", file: "evals/demo-targets.test.mjs", src: "examples/targets/, examples/early-exit/demo.mjs", kw: ["demo"], eff: "S",
    note: "Syntax-only: node --check for JS; for Python use ast.parse via `python3 -c` (NO bytecode writes). Do not execute the demos.",
    purpose: "Create evals/demo-targets.test.mjs: assert the demo/target sources parse — node --check on examples/targets/demo.mjs and examples/early-exit/demo.mjs, ast.parse on examples/targets/python-app/*.py. Syntax only, nothing executed." },
];

// ---- check builders ----------------------------------------------------------
const docChecks = (file, kw) => [
  `cmd: test $(wc -l < ${REPO}/${file}) -ge 40`,
  `cmd: ${kw.map((w) => `grep -qi ${w} ${REPO}/${file}`).join(" && ")}`,
  `cmd: ! grep -q /home/ ${REPO}/${file}`,
];
const testChecks = (file, kw) => [
  `cmd: node --test ${REPO}/${file}`,
  `cmd: grep -qi ${kw[0]} ${REPO}/${file}`,
  `cmd: test $(grep -c '^test(' ${REPO}/${file}) -ge 3`,
];

// ---- markdown ----------------------------------------------------------------
const days = ["day5", "day6", "day7", "day8", "day9", "day10", "day11"];
const byDay = new Map(days.map((d) => [d, []]));
for (const g of G) {
  if (g.id.startsWith("opt-")) continue;
  const d = g.id.split("-")[0];
  byDay.get(d).push(g);
}
const opts = G.filter((g) => g.id.startsWith("opt-"));

const esc = (s) => s;
let md = `# Week-24 Goal Catalog — steroids-ai-harness worker

Generated 2026-12-18 by a READ-ONLY analysis session (no worker/brain/queue code touched,
no services restarted, no LLM calls, no git mutations). Source state at generation time:
feeder-state.json nextIndex=7 (queue-day4-1..7 fed: gate-cache doc, gate-cache test,
fingerprint doc, task-fingerprint test, lease-heartbeat doc, lease-ttl test,
brain-adapter doc); git HEAD 6d44742 with a dirty tree (worker/feeder/docs uncommitted).

**Counts: ${G.length} goals — ${G.filter(g=>g.kind==="doc").length} docs + ${G.filter(g=>g.kind==="test").length} tests in the core pool (day5..day11), plus ${opts.length} optional-tier goals (drop first).**
At the feeder's 85-min pacing the core pool feeds ~5.6 days; core + optional ~7.8 days.

## How to splice into the feeder

The pool lives in \`bin/steroids-feeder.mjs\` as \`POOL = [[goal, checks], ...]\` mapped to
ids \`queue-day4-N\`. To use this catalog:

1. Append entries as \`[goal, checks]\` pairs and renumber ids as \`queue-day5-1 ...\`
   (or keep dayN ids verbatim — the feeder only requires uniqueness).
2. **CAVEAT (do not fix silently):** \`day4Inflight()\` filters in-flight ids by the
   hardcoded prefix \`queue-day4-\`. Goals fed under \`queue-day5-*\` ids will NOT be
   seen by the one-in-flight guard or the feeder's exhaustion logic unless that
   prefix filter is widened. Flagged, not changed (read-only mandate).
3. The 19 remaining existing pool items (queue-day4-8..26) are ALREADY owned by the
   feeder. This catalog deliberately shares ZERO target files with any of the pool's
   26 targets or with any file already on disk (verified by diff at generation time).
   Feeding both pools in one week is collision-safe by construction.

## Check format and shared rules

- Every check is \`cmd: <absolute-path shell>\`; exit 0 = pass. No check runs
  \`run.mjs gate\`, \`laya-rate\`, any LLM call, network, or service control
  (circularity/auto-reject rule respected).
- **DOC goals** create exactly one new \`docs/*.md\`:
  1. \`wc -l\` ≥ 40 lines (the established day4 threshold);
  2. every keyword present (\`grep -qi\`, joined with \`&&\`);
  3. **no \`/home/\` absolute paths** (\`! grep -q /home/\`) — repo-relative or \`~/\`
     paths only. This pre-empts the most common \`evals/docs.test.mjs\` failure.
- **DOC goals must also** (goal text, not checkable per-goal): use only relative
  markdown links that resolve to existing files (docs.test.mjs enforces this
  suite-wide), and keep content accurate to the named source — keyword-satisfying
  filler is the top quality risk (see Risks).
- **TEST goals** create exactly one new \`evals/*.test.mjs\`:
  1. \`node --test <abs file>\` exits 0;
  2. keyword present;
  3. ≥ 3 top-level \`test(\` calls (\`grep -c '^test('\`).
- **TEST goals must also** (goal text): be self-contained — no network, no LLM,
  no spawning the harness or servers; set \`process.env.HOME\` to a temp dir BEFORE
  importing modules that touch HOME; use plain top-level \`test()\` calls; and must
  also survive \`node --check\` and oxlint (CI runs \`oxlint --deny-warnings\`).
- Effort flags: **S** ≈ light source (<~100 lines) or simple doc; **M** ≈ the 85-min
  window; **L** = heavy (>~350 source lines or exhaustive inventory) — may exceed one
  window and rely on done-loop retry rounds.

## Parallel-safety guarantee

No two goals write the same file: every goal creates exactly ONE new file, and all
${G.length} targets are distinct from each other, from all existing \`docs/\` and
\`evals/\` files, and from all 26 feeder-pool targets (incl. the 6 pool items whose
targets already exist on disk — see Risks). Goals can run in any order, in parallel
where the queue allows, without write conflicts.

`;

for (const d of days) {
  const list = byDay.get(d);
  md += `## ${d} — ${list.length} goals (${list.filter(g=>g.kind==="doc").length} docs, ${list.filter(g=>g.kind==="test").length} tests)\n\n`;
  for (const g of list) {
    const checks = g.kind === "doc" ? docChecks(g.file, g.kw) : testChecks(g.file, g.kw);
    md += `### ${g.id} · ${g.file} · ${g.eff}${g.thin ? " · THIN" : ""}\n`;
    md += `- **Goal:** ${esc(g.purpose)}\n`;
    md += `- **Source (read-only input):** ${g.src}\n`;
    md += `- **Target file (the only file this goal writes):** ${REPO}/${g.file}\n`;
    if (g.note) md += `- **Note:** ${g.note}\n`;
    md += `- **Checks:**\n`;
    for (const c of checks) md += `  - \`${c}\`\n`;
    md += `\n`;
  }
}

md += `## Optional tier (${opts.length} goals — DROP FIRST if the week runs short or quality slips)

These are real but lower-value: thin sources (<60 lines), topics partially covered by
existing docs/tests, or eval-helper internals. They exist so the pool can reach ~7 days
without inventing junk; cutting them costs little.\n\n`;
for (const g of opts) {
  const checks = g.kind === "optdoc" ? docChecks(g.file, g.kw) : testChecks(g.file, g.kw);
  md += `### ${g.id} · ${g.file} · ${g.eff}${g.thin ? " · THIN" : ""}\n`;
  md += `- **Goal:** ${esc(g.purpose)}\n`;
  md += `- **Source (read-only input):** ${g.src}\n`;
  md += `- **Target file:** ${REPO}/${g.file}\n`;
  if (g.note) md += `- **Note:** ${g.note}\n`;
  md += `- **Checks:**\n`;
  for (const c of checks) md += `  - \`${c}\`\n`;
  md += `\n`;
}

md += `## Categories that are genuinely exhausted (honest — no goals here, on purpose)

- **Queue / lease / fingerprint / gate-cache / brain-adapter / feeder / worker / loop
  docs+tests:** done (day4-1..7 + files already on disk) or owned by the remaining
  19 feeder-pool items (denylist, hook-adapters, evidence-pack, watch-mode,
  permissions, tool-allowlist, advanced, index docs; denylist, evidence-record,
  queue-lock, auto-rate, queue-tick, fresh-window tests). Duplicating any of these
  would collide with the feeder — they are EXCLUDED from this catalog by design.
- **Done-contract machinery tests:** \`done-contract.test.mjs\` (normalize, fingerprint,
  command checks, retry, --only, status/ESCALATED, preset expansion at line 501),
  \`completion-loop-gate.test.mjs\`, \`hook-adapters.test.mjs\`, \`done-badge.test.mjs\`,
  \`artifacts.test.mjs\` cover contract/verify/hook/preset/badge/artifacts. No new
  test goals for presets, hook, badge, lessons buildLessons (also covered by
  \`scoring-regression.test.mjs\`), or runner-lock (lock semantics covered by
  \`queue-backlog.test.mjs\`).
- **Core graph/memory/orchestrator/MCP behaviour tests:** \`graph-checkpoint.test.mjs\`
  (checkpoint, graph-engine, state-schema migrate, human-in-loop), \`memory-core.test.mjs\`
  (memory, retrieval, consolidation), \`orchestrator-core.test.mjs\`, \`mcp-core.test.mjs\`
  (server-registry, tool-discovery, standard-tool, prompts), \`vega-calibration.test.mjs\`
  (calibration-core), \`session-resume.test.mjs\` (resume tokens), \`plan-mode.test.mjs\`,
  \`predictions-context.test.mjs\`, \`skill-discovery.test.mjs\` cover these modules.
  Only thin module-API DOC gaps remain (day10/day11 tier-3 docs), not test gaps.
- **Queue CLI subcommand tests:** add/approve/tick/claim/repin/seal/state-machine/
  auto-approve are covered by \`queue-state|backlog|runner|seal|repin|autoapprove|
  tick-identity\`.test.mjs. No further queue-CLI test goals.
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
   every keyword with keyword-soup or restated source comments. \`docs.test.mjs\`
   catches broken links/anchors only — not vacuous content. No unattended fix
   exists; recommend the owner spot-read ~10% of produced docs (day5 docs are the
   highest-value ones to check first). Flagged, not solved.
2. **Feeder id-prefix caveat:** \`day4Inflight()\` hardcodes \`queue-day4-\`. If week-24
   goals are fed under \`queue-day5-*\` ids without widening that filter, the
   one-in-flight guard and exhaustion logic silently stop applying to them (two
   goals could overlap; pool-exhaustion exit never fires). Operator must review
   \`bin/steroids-feeder.mjs\` before splicing — this catalog does not change it.
3. **Six existing feeder-pool items target files that already exist** (feeder.md,
   learn.md, queue-law.md, loop-runbook.md, loop-reply.test.mjs, brain-adapter.test.mjs):
   when the feeder reaches them, checks pass instantly or the brain overwrites good
   existing docs. Also pool item \`docs/advanced.md\` collides in case with the
   existing \`docs/ADVANCED.md\` (same inode space on Linux: distinct files, confusing
   pair). Owner may want to retire those pool entries — outside this mandate.
4. **New docs join the published-doc set automatically.** One broken relative link
   in ANY new doc breaks \`evals/docs.test.mjs\` suite-wide for later runs. Per-goal
   checks deliberately do NOT run the full suite (goal independence under parallel
   pacing), so breakage surfaces only at the next \`npm test\`/CI. The \`! grep /home/\`
   check pre-empts the stale-path failure mode but not broken links.
5. **New eval files enter CI surfaces they don't control:** \`syntax.test.mjs\` parses
   every .mjs, \`oxlint --deny-warnings\` lints them, and \`npm test\`'s glob runs them —
   but \`package.json\` test:all groups do NOT include them (package.json is out of
   scope), so a broken new test can sit green-in-CI-but-failing-under-npm-test, or
   vice versa fail lint and block CI for unrelated work.
6. **Side-effect modules in tests.** error-chain mkdirs \$HOME/.steroids at import;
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
`;

fs.writeFileSync("/tmp/opencode/week24/GOALS.md", md);
console.log(`wrote /tmp/opencode/week24/GOALS.md — ${G.length} goals, ${md.length} bytes`);
