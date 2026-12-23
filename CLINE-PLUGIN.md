# Steroids AI Harness on Cline (CLI) — installation & plugin port

Date: 2026-12-04. Target: Cline CLI v3.0.76 (compiled `cline` binary, agent core `@cline/core`).
This makes the harness — the same one configured for OpenCode in
`~/.config/opencode/opencode.json` — work inside Cline.

## What OpenCode provided vs. the Cline equivalent

| OpenCode surface | File | Cline equivalent |
|---|---|---|
| `mcp.steroids` MCP server | `steroids-mcp.mjs` | `~/.cline/data/settings/cline_mcp_settings.json` (`mcpServers.steroids`, stdio) |
| 6 plugins (`plugins/opencode/*.js`) | context/enforce/advise/observe | one Agent-Extension: `~/.cline/plugins/steroids-harness.js` |
| primary agent `agents/steroids.md` | system rules | `~/.clinerules` + the plugin's `api.registerRule(...)` |
| CLI (`run.mjs`) | gate/check/evidence/browser | unchanged — Cline runs the same `node ~/.steroids/harness/run.mjs ...` |

## Files created on this host

- `~/.cline/data/settings/cline_mcp_settings.json` — registers the **steroids** MCP server
  (`steroids_memory_*` tools), same server OpenCode uses.
- `~/.cline/plugins/steroids-harness.js` — the ported plugin (default-export AgentExtension).
- `~/.clinerules` — workspace rules so Cline behaves as the steroids agent even if the plugin
  is disabled/unloaded.
- `~/steroids-ai-harness/CLINE-PLUGIN.md` — this file.

## Plugin contract (reverse-engineered from `@cline/core` / `@cline/shared`)

A Cline **AgentExtension** is a JS module (`.js`/`.ts`) whose **default export** is:
`{ name, manifest:{capabilities:[...]}, hooks:Partial<AgentRuntimeHooks>, setup(api, ctx) }`.
Discover paths: `<ws>/.cline/plugins`, `~/.cline/plugins`, `~/Documents/Cline/Plugins`.
Hooks: `beforeRun`/`beforeModel` (return `{appendContext, systemPrompt, messages}`),
`beforeTool` (`{skip:true, reason}` denies), `afterTool`/`afterRun`
(`{appendContext, result}`), `onEvent(event)` (observability firehose).
`setup` registers contributions: `api.registerRule({id,content})`, `api.registerMcpServer(...)`;
cleanup via `ctx.onDispose(...)`. Plugins run in a per-session worker
(import 4s / setup 4s / hook **3s**, `hookErrorMode` default `ignore`, auto-off after 5 failures).

## Mapping of the 6 OpenCode plugins (all ported except one, see below)

- `context-hygiene.js` → `setup()` `api.registerRule(...)` (always-on rule injected into the system prompt).
- `completion-loop.js` → rule (prove the gate before done) + `beforeRun()` injects a gate pointer.
  **Not ported:** the OpenCode auto-continue/settle/`ctx.session.wait()` loop. Cline exposes no
  equivalent queue here; continuation is handled by the existing `harness/cline-watcher.mjs` and
  the gate remains a command the agent runs. This matches the harness's own "ported limits" note.
- `laya-advisor.js` → `beforeRun()` (Vega "before" advisory via `:8766`, model `vega`, 0-LLM-token) + `onEvent('run-finished')`
  (Laya "after" classification). Best-effort: a single bounded POST (2s) to `127.0.0.1:8766/v1/systemone`;
  if Laya is down it degrades silently (advisory-only by design). Skill-body loading is skipped (paths differ).
- `enforcement.js` → `beforeTool()` denies read/edit/write of protected paths and secret-touching
  shell commands and `run.mjs gate`/`laya-rate` circular checks (denylist inlined from `harness/denylist.mjs`);
  `afterTool()` writes the audit row.
- `observability.js` → `onEvent()` + `afterTool()` append to `~/.cline-observability.jsonl`;
  Vega check-ins to `~/.laya-checkins.jsonl`.
- `laya-reasoner.js` → **intentionally omitted**: it served an HTTP `/v1/reason` tier that needs a
  model-generation API Cline plugins do not expose. The advisor already falls back to the router
  best-guess on low confidence (identical to the OpenCode advisor's behaviour). YAGNI.

## Verification (actually run)

- MCP: launching the exact configured command completes `initialize` (`steroids-ai-harness v0.0.1`),
  `tools/list` (all 7 `steroids_memory_*`), and `tools/call` (`isError:false`).
- Plugin: imported as ESM; shape asserted (name/manifest/hooks/setup); 26/26 hook tests pass —
  denylist denies `.env`, `.ssh`, `secrets.json`, `id_rsa`, secret shell, and circular `gate`;
  allows normal files, `.env.example`, and safe shells; `setup` registers the rule; `beforeRun`
  returns a gate `appendContext`; `onEvent` never throws. Live Laya (:8766) advisory captured
  (choice A, confidence ~0.76) and a `cline-auto-before` check-in was written.

## Apply / disable

- **Both the MCP tools and the plugin load at session start** — start a NEW `cline` session
  (restart) for them to attach. The current session predates these files.
- Disable the MCP: set `disabled:true` (or remove) in `cline_mcp_settings.json`.
- Disable the plugin: add its name/path to settings' disabled plugin list, or move
  `~/.cline/plugins/steroids-harness.js` aside. The `~/.clinerules` rules are independent.
- Known-limits: the VM/SSH gate (`~/vm-loop-status.json`) fails on host-key verification (unrelated
  to this port; `~/.ssh` is off-limits); Vega advisory server needs `node ~/steroids-ai-harness/laya-server.mjs`
  running on :8766 (the plugin does not auto-start it — advisory-only).