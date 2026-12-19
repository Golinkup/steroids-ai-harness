# COMPETITORS.md — where steroids-ai-harness sits, and what we steal

Written after a live landscape study (2026-12-09, sources at the bottom). Living file:
every future work session that studies the landscape appends findings here and turns the
best ones into ROADMAP items.

## The one-line position

Every agent harness builds memory, tools, planning and subagents. Almost none of them
**independently verify the work before calling it done**. That empty lane is ours:
`steroids done` makes "the agent says it's finished" worthless and "the contract passed"
the only currency — via executed checks, real evidence, and a Stop hook that blocks
unfinished work.

## Landscape (what we studied today)

| Category | Tools | What they do | The verification gap we fill |
| --- | --- | --- | --- |
| Hook enforcement | Claude Code hooks | Deterministic control at tool/Stop boundaries; hooks also fire in subagents and for MCP tools (`mcp__` matcher), and non-bare `claude -p` runs project hooks | Hooks are real; the gap is the *outcome*: the agent's claim stays unverifiable — no executed done-contract, no evidence pack, no independent verdict. Outcome gates can still be routed around (block Write → Bash heredoc) |
| Hook pattern libraries | claude-code-hooks-mastery | Progressive tutorial examples (incl. Stop hooks + `stop_hook_active` loop guard) | Teaches gating patterns but no independent outcome verification; no contract file; no evidence |
| Agent harnesses | Pi, OpenCode, Hermes, OpenClaw (per the Visual Guide) | Core loop, memory/compaction, tools, planning, skills, steering | The guide's own thin spot is verification: "no treatment of verification or evaluation"; guardrails appear only in passing |
| Eval harnesses / platforms | SWE-agent & OpenHands (benchmark-driven), LangSmith/Braintrust-style platforms | Offline scoring of trajectories | Offline ≠ in-loop: nothing blocks the agent from stopping on unfinished work mid-session |
| Spec/DoD discourse | scrum.org, Endor Labs, practitioner blogs | Writing acceptance criteria for agents | Discourse without a tool: criteria are written as prose for humans, not executed by a machine |

## What this study changed in our plan (steal-list → ROADMAP)

1. **"Testable hooks" is a differentiator to advertise** — the hooks article's #1 complaint
   is that hooks can't be tested in isolation (no dry-run). Our `done verify [--json]` is
   exactly the missing test surface. → README gains a
   "testable without a live session" bullet (DONE this round).
2. **`done loop` covers agents without hook support** — enforcement must follow the agent
   into contexts that skip hooks (bare `claude -p`, other harnesses). Already shipped; now
   positioned explicitly. (DONE)
3. **Cover tool families, not commands** — anti-rout-around advice from the article maps
   to our design: contracts assert OUTCOMES (tests/build/HTTP/JSON/files), not tool calls.
   Keep asserting outcomes; never gate individual commands. (Design rule, DONE)
4. **Subagent + MCP coverage is already in Claude Code** — current docs show SubagentStop
   and PreToolUse firing inside subagents, and `mcp__` matchers blocking MCP tools. The
   remaining gap is outcome verification, so ROADMAP S2 (tool allowlist per contract) and
   D10 (hook adapters beyond Claude Code) stay useful for *other* harnesses, not because
   Claude Code drops those blocks. (ROADMAP)
5. **State survives compaction because it is on disk** — the ledger lives in the project's
   `.steroids/ledger.jsonl` and the lock in `STEROIDS_HOME`; neither depends on the model's
   context. Document this as a feature. (ROADMAP Z-docs item)
6. **Progressive examples win adoption** (hooks-mastery's format) → B11 adds a fourth
   scene to the early-exit demo, this one exercising the `http` check. (DONE this round)

## Sources opened for this study

- https://dev.to/boucle2026/what-claude-code-hooks-can-and-cannot-enforce-148o
- https://newsletter.maartengrootendorst.com/p/a-visual-guide-to-agent-harnesses
- https://code.claude.com/docs/en/hooks
- https://github.com/disler/claude-code-hooks-mastery (cloned and mined locally)
- Landscape scans: https://www.datacamp.com/blog/top-open-source-ai-agent-harnesses ,
  https://aimultiple.com/agent-harness ,
  https://github.com/ryanalberts/best-of-Agent-Harnesses ,
  https://www.scrum.org/resources/blog/definition-done-ai-agents ,
  https://www.endorlabs.com/learn/spec-driven-development

## Audit note (2026-12-19)

Re-checked the Claude Code claims against current docs
(https://code.claude.com/docs/en/hooks, https://code.claude.com/docs/en/headless):
hooks fire in subagents (`agent_id`/`agent_type`, `SubagentStop`), `mcp__` matchers and
`mcp_tool` hooks can block MCP tools, and non-bare `claude -p` runs project hooks (only
`--bare` skips them). The three "holes" previously listed here were stale and are corrected
above. The lane claim that survives: no rival ships an executed done-contract with an
evidence pack and an independent verdict.
