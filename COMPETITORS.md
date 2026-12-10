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
| Hook enforcement | Claude Code hooks | Deterministic control at tool/Stop boundaries | Documented holes: `claude -p` pipe mode has zero hook protection; subagent blocks are silently dropped; MCP tool calls can't be blocked; agent claims stay unverifiable; gates get routed around (block Write → Bash heredoc) |
| Hook pattern libraries | claude-code-hooks-mastery | Progressive tutorial examples (incl. Stop hooks + `stop_hook_active` loop guard) | Teaches gating patterns but no independent outcome verification; no contract file; no evidence |
| Agent harnesses | Pi, OpenCode, Hermes, OpenClaw (per the Visual Guide) | Core loop, memory/compaction, tools, planning, skills, steering | The guide's own thin spot is verification: "no treatment of verification or evaluation"; guardrails appear only in passing |
| Eval harnesses / platforms | SWE-agent & OpenHands (benchmark-driven), LangSmith/Braintrust-style platforms | Offline scoring of trajectories | Offline ≠ in-loop: nothing blocks the agent from stopping on unfinished work mid-session |
| Spec/DoD discourse | scrum.org, Endor Labs, practitioner blogs | Writing acceptance criteria for agents | Discourse without a tool: criteria are written as prose for humans, not executed by a machine |

## What this study changed in our plan (steal-list → ROADMAP)

1. **"Testable hooks" is a differentiator to advertise** — the hooks article's #1 complaint
   is that hooks can't be tested in isolation (no dry-run, `claude -p` never fires them).
   Our `done verify [--json]` is exactly the missing test surface. → README gains a
   "testable without a live session" bullet (DONE this round).
2. **`done loop` covers the pipe-mode hole** — enforcement must follow the agent into
   `claude -p` / non-hook contexts. Already shipped; now positioned explicitly. (DONE)
3. **Cover tool families, not commands** — anti-rout-around advice from the article maps
   to our design: contracts assert OUTCOMES (tests/build/HTTP/JSON/files), not tool calls.
   Keep asserting outcomes; never gate individual commands. (Design rule, DONE)
4. **Subagent + MCP enforcement** (blocks dropped for subagents/MCP) → strengthens the case
   for ROADMAP S2 (tool allowlist per contract) and D10 (hook adapters beyond Claude Code);
   both moved up in priority. (ROADMAP)
5. **Stateless-or-external enforcement state** (state dies at compaction) → our ledger and
   lock live in `.steroids/` / `STEROIDS_HOME`, outside the session. Document this as a
   feature. (ROADMAP Z-docs item)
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
