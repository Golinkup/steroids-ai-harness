# COMPARE-CLAUDE-CODE — Claude Code (v2.1.351) vs steroids (v0.1.4)

Researched 2026-12-18. Sources: code.claude.com/docs (overview, hooks, sub-agents, skills,
memory, permission-modes, context-window/compaction via docs search), local install
(`claude --version` = 2.1.351, `~/.claude/settings.json` + `~/.claude/plugins|skills`),
steroids repo `/home/twigrapper/Projects/steroids-ai-harness` (read-only).

Key context: steroids ALREADY drives Claude Code as a brain runtime — `~/.claude/settings.json`
points `ANTHROPIC_BASE_URL=http://127.0.0.1:4000` (NIM proxy, model `nv-super-vl`), and the
repo's own `.claude/settings.json:1-30` wires CC's `Stop`, `SessionStart`, and
`UserPromptSubmit` hooks into `harness/run.mjs done hook` and `harness/done/claude-context.mjs`.
So "porting" often means configuring CC's own surfaces, not reimplementing them.

## 1. Feature table

Status: ✅ exists (steroids stronger) · 🟡 partial · ❌ absent. Citations = steroids side.

| # | Claude Code capability | Steroids equivalent | Status | Citation |
|---|------------------------|--------------------|--------|----------|
| 1 | Stop hook blocks agent quitting | Done-hook: runs contract, `{"decision":"block"}`, escalates after max_blocks, tamper-proof | ✅ | `harness/done/hook.mjs:1-13`; `.claude/settings.json:3-11` |
| 2 | ~35 lifecycle hook events (PreToolUse/PostToolUse/PreCompact/SubagentStart/…), 5 handler types | 3 wired events (Stop, SessionStart, UserPromptSubmit) + 2 OpenCode plugins; no per-tool-call hook bus | 🟡 | `.claude/settings.json:1-30`; `harness/plugins/enforcement.js` |
| 3 | Subagents: own context window, tool allow/deny, per-agent model, worktree isolation | No subagent primitive; one-shot subprocesses exist (probe, browser-agent) | ❌/🟡 | `harness/probe.mjs`; `harness/browser-agent.mjs` |
| 4 | Skills: SKILL.md, body loads on demand, `!`cmd`` dynamic injection, live reload | Skills authored + traced; context pack injected in full every call instead | 🟡 | `docs/skills-authoring.md`; `harness/run.mjs:7` (`context` cmd) |
| 5 | CLAUDE.md hierarchy + auto memory (MEMORY.md, 200-line cap) + path-scoped rules | Rules+lessons+gate pack injected per call; multi-layer memory modules exist | 🟡 | `harness/lessons.mjs:1-12`; `harness/core/memory.mjs:1-5`; `harness/run.mjs:155` |
| 6 | Auto-compaction: /compact w/ focus, idle precompute, thrashing guard, SessionStart(compact) re-injection | Context-hygiene plugin trims attention; no compaction-aware re-injection path | 🟡 | `harness/plugins/context-hygiene.js:1-12` |
| 7 | Permission modes incl. auto mode (classifier reviews each action); deny rules enforce in ALL modes | Static denylist patterns + enforcement plugin; denial is silent, no retry semantics | 🟡 | `harness/denylist.mjs:1-12`; `harness/run.mjs:1370` |
| 8 | Sandboxing (bubblewrap/seatbelt), protected paths, critical-rm prompts no hook can override | Sandbox policy doc + protected paths in denylist | 🟡 | `docs/sandbox-policy.md`; `harness/denylist.mjs:9-12` |
| 9 | Background agents / agent-view / agent teams / parallel sessions | Serial worker; single active slot rule by design | ❌ | `docs/lease-heartbeat.md` (single active slot); `docs/24h-worker-runbook.md:1-8` |
| 10 | Scheduled tasks (/loop, cloud routines, desktop cron) | systemd user 24h worker ticker, durable state, resume on restart | ✅ | `docs/24h-worker-runbook.md:1-8`; `bin/steroids-worker.mjs:212-215` |
| 11 | Queue + lease + heartbeat + repin + park-after-3-fails | Queue Law: only verifier PASS removes an item; agent_done is a no-op | ✅ | `docs/queue-law.md:1-14`; `bin/steroids-queue.mjs:9,66` |
| 12 | "Done" = model claim (+ optional hooks); no enforced threshold | Done = executed checks exit code; gate fails closed below Laya threshold | ✅ | `harness/done/verify.mjs:1-11`; `harness/run.mjs:13-24` |
| 13 | /verify is prompt-based ("build and run the app"), no artifact chain | sha256 screenshots + parity scores the gate enforces; DONE_UNVERIFIABLE never passes | ✅ | `harness/evidence.mjs:1-4`; `harness/run.mjs:1123,1185`; `harness/done/verify.mjs:8-11` |
| 14 | Numeric done-rater with decision engine | Laya rates ≥90/100; vega acceptVegaChoice gate predicate on :8766 | ✅ | `harness/plugins/completion-loop.js:1-24`; `evals/engine-parity.mjs:300` |
| 15 | Session resume / teleport / remote control | Durable state + resume; session-resume doc | 🟡 | `docs/session-resume.md`; `docs/24h-worker-runbook.md:5-7` |
| 16 | MCP servers (stdio/http/sse/ws) + tool-search lazy loading | Small stdio MCP server (SIM ledger) + prompts/resources | 🟡 | `steroids-mcp.mjs:1-7`; `mcp/prompts.mjs` |
| 17 | Plugin marketplace ecosystem (skills+agents+hooks+MCP bundles, scoped names) | Local OpenCode plugins only | 🟡 | `plugins/opencode/`; `harness/plugins/*.js` |
| 18 | /doctor setup checkup (install health, config parse, unused-skill context cost) | doctor.mjs: node/files/MCP + gate/queue/brain diagnosis, exit 1 = not ready | 🟡 | `harness/doctor.mjs:6-10`; `harness/run.mjs:164` |
| 19 | Update channels: native auto-update; stable lags ~1wk and skips regressions | Manual VERSION + CHANGELOG | 🟡 | `VERSION`; `CHANGELOG.md` |
| 20 | Headless CLI: `claude -p`, `--permission-mode`, exit codes, --agents JSON | steroids spawns CC through its own proxy + hooks (integration exists) | ✅ | `~/.claude/settings.json` env block; repo `.claude/settings.json` |
| 21 | Worktree isolation per subagent/session | worktrees dir present, not wired to workers | 🟡 | `.claude/worktrees/` |
| 22 | Observability: OTel events, compaction metrics, transcript replay | jsonl observability log + probes/gate-fails ledgers + transcript-replay doc | ✅ | `harness/plugins/observability.js`; `harness/plugins/completion-loop.js:30`; `docs/transcript-replay.md` |
| 23 | Unattended cost walls: none per task (usage limits only) | MAX_ROUNDS=8, plateau=3, TASK_BUDGET_MS=2h wall clock | ✅ | `harness/plugins/completion-loop.js:24-28` |
| 24 | Auto-memory writes learnings from corrections unattended | Lessons mined from 3 ledgers, evidence-backed, capped, injected | ✅ | `harness/lessons.mjs:1-12` |

## 2. TOP 5 TRICKS to port

### T1. Progressive disclosure: description-only index, on-demand fetch
- **What**: CC keeps only skill/subagent/MCP-tool *descriptions* in context; bodies load on
  invocation (skills.md: "a skill's body loads only when it's used"; MCP tool-search defers
  tool definitions; subagent descriptions capped at 15k tokens).
- **Why for unattended**: steroids injects the FULL rules+lessons+gate pack into every model
  call (`run.mjs:7`, completion-loop injects per call). Standing-context bloat eats headroom,
  accelerates plateau/stuck states, and burns the 24h budget on bookkeeping.
- **Minimal design**: extend `harness/lessons.mjs` with `indexLines()` (one line per rule/
  lesson/skill: id + trigger); add `run.mjs context --index` and `run.mjs context --fetch <id>`;
  `completion-loop.js` + `claude-context.mjs` inject the index and tell the brain to fetch.
  No new deps; lessons.mjs already owns mining.
- **Acceptance**: `node harness/run.mjs context --index | wc -c` < `node harness/run.mjs context | wc -c`
  AND `node harness/run.mjs context --fetch <first-id-from-index>; echo $?` → 0 with full body on stdout.

### T2. Explore-subagent: bounded-output research subprocess
- **What**: CC delegates codebase search to Explore/Plan subagents running in their own context
  window; only the summary returns to the main conversation (sub-agents.md).
- **Why**: an unattended brain that greps a big repo pollutes its own context → hits PLATEAU
  (`completion-loop.js:27`) → stalls. A read-only subprocess with a hard output cap keeps the
  main context clean and makes research cost O(1) in the parent.
- **Minimal design**: new `harness/core/explore.mjs` — spawns a node child (reuse `probe.mjs`
  spawn pattern), stdlib fs grep/glob over the repo, returns summary capped at 2 KB; expose as
  `run.mjs explore <query>`; context pack tells the brain to use it for anything >3 file reads.
- **Acceptance**: `node harness/run.mjs explore "where is the queue law defined" | wc -c` ≤ 2048,
  exit 0, and output mentions `queue-law`.

### T3. Sanction channel: pre-execution check with retryable denials
- **What**: CC auto mode runs a classifier over each action before execution; `PermissionDenied`
  events carry `retry:true` so the model knows it may retry; deny rules enforce in every mode
  including bypassPermissions (permission-modes.md).
- **Why**: unattended work needs safety without a human, and denials should *steer*, not just
  block. Steroids' denylist is static regex and denial is silent (`run.mjs:1370` just sets
  `denied=true`); the brain never learns which rule fired or whether to change approach.
- **Minimal design**: `harness/sanction.mjs` — pure `sanction(cmd, {denylist, lessons})` →
  `{verdict: allow|deny|ask, reason, retryable}`; reuses `denylist.mjs` PROTECTED_PATHS + mined
  lessons; `enforcement.js` calls it; `run.mjs sanction "<cmd>"` exits 0/1/2 and appends to
  `harness/state/denials.jsonl`. Vega (`acceptVegaChoice`) is the later upgrade path, not day 1.
- **Acceptance**: `node harness/run.mjs sanction "rm -rf /" 2>/dev/null; echo $?` → 2 with a
  non-empty reason; `node harness/run.mjs sanction "node --version"; echo $?` → 0.

### T4. Compaction-aware re-injection
- **What**: CC fires `PreCompact`/`PostCompact` and a `SessionStart` hook with matcher `compact`
  so critical context is re-injected after every compaction; CLAUDE.md + auto memory survive
  compaction by design (hooks-guide.md "Re-inject context after compaction").
- **Why**: the 24h loop truncates/compacts; if pin state, gate verdict, and top lessons don't
  come back, the brain drifts — exactly the failure gate-cache.mjs:4-6 warns about ("the loop
  ends up with no active task"). Steroids' CC path has SessionStart/UserPromptSubmit hooks but
  no compact-matcher wiring; the OpenCode path has no compaction event at all.
- **Minimal design**: add a `SessionStart` entry with `"matcher": "compact"` in repo
  `.claude/settings.json` pointing at the same `claude-context.mjs`; teach it to emit a bounded
  (≤9k chars, already capped) pin+gate+top-3-lessons block when `source == "compact"`.
- **Acceptance**: `echo '{"hook_event_name":"SessionStart","source":"compact"}' | node harness/done/claude-context.mjs`
  prints one JSON object whose `additionalContext` contains `gate` and is non-empty.

### T5. Parallel slots over existing leases + one-screen status
- **What**: CC background agents run many sessions in parallel monitored from one screen
  (agent-view.md); TaskCreate/TaskCompleted + SubagentStart/Stop hooks make parallelism observable.
- **Why**: the steroids worker claims one item per tick under a single active slot rule
  (docs/lease-heartbeat.md) — one slow item caps throughput at 1. The lease/heartbeat/
  stalled-claim machinery for N parallel claims already exists; only the worker tick is serial.
- **Minimal design**: `bin/steroids-worker.mjs` reads `HARNESS_WORKER_SLOTS` (default 1); per
  tick claim up to N items, each with its own lease id and existing heartbeat; `run.mjs status`
  prints one line per active lease (item, age, last heartbeat) — the "one screen". Queue CLI
  primitives (claim/tick/heartbeat) already live in `bin/steroids-queue.mjs`. No new deps.
- **Acceptance**: with 2+ queued items: `node bin/steroids-queue.mjs claim --worker wA; echo $?`
  and `node bin/steroids-queue.mjs claim --worker wB; echo $?` both → 0 with distinct item ids;
  `node harness/run.mjs status | grep -c in_progress` ≥ 2.

## 3. HONESTY

### Where Claude Code is genuinely better today
1. **Hook breadth**: ~35 lifecycle events, 5 handler types (command/HTTP/MCP-tool/prompt/agent),
   async hooks, `if` condition filters, hooks scoped into skill/subagent frontmatter. Steroids
   has 3 wired events + 2 OpenCode plugins — no per-tool-call hook bus of its own.
2. **Context economy**: subagent isolation, on-demand skill bodies, lazy MCP tool definitions,
   auto-compact with focus instructions, idle precomputed summaries, and a thrashing guard.
   Steroids' standing context pack is heavy and has no compaction-aware path (T1/T2/T4).
3. **Permission sophistication**: six modes including a classifier-backed auto mode, deny rules
   that enforce even under bypassPermissions, OS sandboxing, and critical-path rm prompts that
   no hook can override. Steroids has a static denylist + enforcement plugin (T3).
4. **Parallelism**: background agents, agent teams, per-subagent worktree isolation, cross-session
   messaging. Steroids is deliberately serial (T5).
5. **Ecosystem velocity**: plugin marketplace, Agent Skills open standard, native auto-update
   with a stable channel that skips regressions, and self-auditing (/doctor, prompt-audit,
   even harness-audit). Steroids updates by hand (VERSION/CHANGELOG).
6. **Model/UX surface**: IDE, desktop, web, mobile, remote control. Irrelevant to the unattended
   core but real. (And note: steroids already runs CC itself through the NIM proxy — some of
   this "gap" is configuration away, not code.)

### Where steroids' executed-checks philosophy is genuinely stronger
1. **Done is a verifier PASS, never a claim**: "agent_done is a no-op in every state"
   (docs/queue-law.md:3,5). CC's done is the model's own assertion; its Stop hook is optional,
   disable-able, and bypassed entirely by `--dangerously-skip-permissions`. Steroids' gate
   blocks below an independent 90/100 rater (completion-loop.js:1).
2. **Fail-closed everywhere**: stale gate cache ≠ pass (gate-cache.mjs:1-10);
   DONE_UNVERIFIABLE is never a pass (verify.mjs:8-11); the stop-hook escalates instead of
   trapping forever (hook.mjs:7-9). CC has no equivalent staleness/tamper semantics.
3. **Cryptographic evidence**: sha256 screenshots and parity scores the gate enforces
   (evidence.mjs; run.mjs:1123,1185). CC's /verify is prompt-based with no artifact chain.
4. **Durable queue semantics**: leases + heartbeat + stalled-claim recovery + human repin +
   park-after-3-fails (queue-law.md; lease-heartbeat.md; steroids-queue.mjs:9,66). CC sessions
   resume individually but there is no cross-session work queue with claim/expiry semantics.
5. **Unattended cost governance**: MAX_ROUNDS, plateau detection, and a 2h wall-clock budget per
   task (completion-loop.js:24-28). CC auto mode has no per-task cost wall.
6. **Tamper-proof contract**: editing the contract after `done lock` blocks until restored
   (hook.mjs:10-11). No CC equivalent.

Bottom line: CC wins on context economy, hook breadth, permission intelligence, and parallelism;
steroids wins on *verifiable completion* — the one property an unattended 24h harness cannot
fake. Port T1–T5 to borrow CC's economics; keep the gate as the spine.
