# Repo wiring — Dec-2026 clone batch

Machine-readable source of truth: [repo-wiring.json](repo-wiring.json) (generated
from a live scan of `~/Projects` top-level dirs + `~/Projects/scout/*`; the
`~/Projects/scout` container itself is **not** a row). This digest must match the
JSON counts exactly — the test `evals/repo-wiring.test.mjs` asserts it.

## Totals

| Class | Count |
|-------|-------|
| **Total rows** | **66** |
| WIRED-JOIN | 2 |
| BLOCKED-KEY | 1 |
| OWNER | 3 |
| LOCAL | 2 |
| REFERENCE-ONLY | 58 |

Classes: **WIRED-JOIN** (2) — live MCP joins over the wire, never vendored;
**BLOCKED-KEY** (1) — joins blocked on a missing required env var; **OWNER** (3) —
owner-operated repos (this harness, the product, a web product); **LOCAL** (2) —
local no-git fixtures; **REFERENCE-ONLY** (58) — clones kept for reading/reference
only (concepts may inform clean-room work; do not vendor Python/external repos into
the Node harness — the zero-dep guard in [evals/deps.test.mjs](../evals/deps.test.mjs)
still enforces Node builtins only).

> Reference-only = clone-policy A18 ([clone-policy.md#stop-cloning-start-wiring](clone-policy.md#stop-cloning-start-wiring),
> "Stop cloning. Start wiring.") + the zero-dep guard. Never mark something
> WIRED-JOIN or BLOCKED-KEY without the matching evidence.

## Wired / blocked / owner / local rows

| Name | Class | Origin | License | Evidence |
|------|-------|--------|---------|----------|
| basic-memory | WIRED-JOIN | https://github.com/basicmachines-co/basic-memory.git | AGPL-3.0-or-later | `harness/core/mcp-client.mjs` resolved `/home/twigrapper/Projects/basic-memory/.venv/bin/basic-memory` (source: venv, status `ok:true`); `docs/mcp-join.md` + `evals/mcp-join.test.mjs` (A03 join) |
| playwright-mcp | WIRED-JOIN | https://github.com/microsoft/playwright-mcp.git | Apache-2.0 | `~/Projects/playwright-mcp/README.md` "Getting started": `npx @playwright/mcp@latest`; clone at `~/Projects/playwright-mcp` (microsoft/playwright-mcp) |
| brave-search-mcp-server | BLOCKED-KEY | https://github.com/brave/brave-search-mcp-server.git | MIT | `src/config.ts` + README require `BRAVE_API_KEY`; `process.env.BRAVE_API_KEY` unset at test time |
| steroids-ai-harness | OWNER | https://github.com/Golinkup/steroids-ai-harness | MIT | `package.json` (MIT) + `LICENSE` file present |
| steroids | OWNER | https://github.com/Golinkup/steroids.git | Apache-2.0 | `package.json` (private, Apache-2.0) + `LICENSE`; monorepo docs/, apps/, lanes/ |
| swikhulu-holdings | OWNER | https://github.com/Golinkup/swikhulu-holdings.git | NOASSERTION | `package.json` `private:true`, no license field; LICENSE absent |
| steroids-claude-live-test | LOCAL | local/none | NOASSERTION | no `.git`; `app.js`, `test.js`, `package.json`, logs, `steroids.contract.json` |
| steroids-zai-chat-clone | LOCAL | local/none | UNKNOWN | no `.git`; `README.md`, `body.txt`, `zai_chat.json`, `zai_visible.txt` |

## Reference-only (58 repos)

The 58 REFERENCE-ONLY rows are the remaining clones: 56 top-level git clones + 6
`~/Projects/scout/*` clones, minus the 3 wired/blocked rows above and the 3 owner
repos. Full per-row data (purpose, reason, evidence) is in
[repo-wiring.json](repo-wiring.json). Concrete notable cases:

- `~/Projects/scout/goose` is an **empty, broken clone** (`.git` only, no commits);
  origin `https://github.com/aaif-goose/goose.git`, license UNKNOWN.
- `~/Projects/mcp-servers`, `mcp-servers-official`, `mcp-servers-ref` are three
  clones of the same upstream (`modelcontextprotocol/servers`); all REFERENCE-ONLY.
- `~/Projects/letta-ai` and `~/Projects/scout/letta` are the same upstream
  (`letta-ai/letta`); `~/Projects/cline` and `~/Projects/scout/cline`, and
  `~/Projects/langgraph` and `~/Projects/scout/langgraph`, are duplicate clones of
  the same repositories. All REFERENCE-ONLY.
- `~/Projects/claude-code` (Anthropic) carries no license grant — reference-only,
  never copy code.

## Counts

- WIRED-JOIN: 2 (basic-memory, playwright-mcp)
- BLOCKED-KEY: 1 (brave-search-mcp-server)
- OWNER: 3 (steroids-ai-harness, steroids, swikhulu-holdings)
- LOCAL: 2 (steroids-claude-live-test, steroids-zai-chat-clone)
- REFERENCE-ONLY: 58
- Total: 66

Generated `generatedAt` and per-row evidence are recorded in
[repo-wiring.json](repo-wiring.json). Do not edit the JSON by hand; regenerate.
