# Memory tools (durable, cross-project, budget-aware)

The harness exposes durable file-backed memory through the CLI (`memory-recall.mjs`),
the MCP stdio server (`steroids-mcp.mjs`), and the core modules
(`harness/core/memory.mjs`, `harness/core/retrieval.mjs`,
`harness/core/consolidation.mjs`). No new dependencies: Node builtins only.

## Storage paths and overrides

| Data | Default path | Override |
| --- | --- | --- |
| Cross-project memory log (JSONL, project-namespaced) | `~/.steroids/memory.jsonl` | `STEROIDS_GLOBAL_MEMORY` |
| Local AgentMemory state (atomic JSON snapshot) | `~/.steroids/memory-state.json` | `STEROIDS_MEMORY_STATE` |
| Knowledge graph (JSONL entities + relations) | `~/.steroids/memory-graph.jsonl` | `STEROIDS_MEMORY_GRAPH` |
| Default project namespace | basename of cwd | `STEROIDS_PROJECT` |
| Local recall ledgers (unchanged) | `~/.harness-completion.jsonl`, `~/.laya-checkins.jsonl`, `~/.opencode-audit.jsonl`, `~/harness-ratings.jsonl` | — |

All writes are durable across process restarts. State snapshots are written via
temp file + rename. The JSONL stores are append-only; consolidation rewrites them
atomically only when at least one row actually merged.

## CLI: `memory-recall.mjs`

Default behavior is unchanged: reads the local ledgers and prints
`[{ "createdAt", "content" }]` (last 400 lines per ledger, `--limit` clamped 1..10,
default 3).

```sh
# Local recall (existing contract)
node memory-recall.mjs --query "deploy pm2" --limit 3

# Record a namespaced cross-project entry
node memory-recall.mjs --record "billing uses postgres" --project billing --tag db --confidence 0.9

# Cross-project recall with optional project/tag filters
node memory-recall.mjs --global --query "postgres" --project billing --tag db --limit 5

# Score a retrieval gold-set fixture (M6); prints JSON, exit 1 on any failure
node memory-recall.mjs --gold /tmp/gold.json
```

Gold-set fixture format: an array of test cases.

```json
[
  {
    "name": "finds deploy fact",
    "memories": [
      { "type": "semantic", "content": "deploy uses pm2 on the staging vm", "tags": ["ops"] },
      { "type": "semantic", "content": "checkout page caches fonts", "tags": ["web"] }
    ],
    "query": "deploy pm2",
    "expected": "pm2",
    "topK": 2
  }
]
```

`expected` may be a string or an array (all required); `topK` defaults to 3.
An empty gold set scores `null`, never a fabricated `1.0`.

## MCP tools (`steroids-mcp.mjs`)

The stdio server keeps the 7 existing SIM (CRSI) tools unchanged and adds durable
memory + graph tools. Notifications produce no reply; unknown methods return
JSON-RPC `-32601`; tool failures set `isError: true` with a text reason.

| Tool | Purpose |
| --- | --- |
| `steroids_memory_report`, `steroids_memory_list`, `steroids_memory_inbox`, `steroids_memory_note`, `steroids_memory_propose`, `steroids_memory_record`, `steroids_memory_audit` | Existing SIM ledger tools (unchanged wrappers over `sim-ledger.mjs`). |
| `steroids_memory_recall` | Recall from local ledgers, global log, or both (`scope`: `local`/`global`/`all`, optional `project`, `tags`). |
| `steroids_memory_global_recall` | Cross-project log recall with `query`, `limit`, `project`, `tags`. |
| `steroids_memory_global_record` | Append a project-namespaced entry to the cross-project JSONL log. |
| `steroids_memory_store` | Persist one entry to the AgentMemory state file (semantic/episodic/working/procedural) and append it to the global log. |
| `steroids_memory_search` | Budget-aware retrieval over the state file: `query`, `limit`, `maxTokens`, `types`, `minScore`. Reports `candidates`, `budget.usedTokens`, `budget.dropped`. |
| `steroids_memory_consolidate` | Merge near-duplicates in the state file and the global log (per project, word Jaccard > `threshold`, default 0.9). |
| `steroids_memory_global_consolidate` | Merge near-duplicates in the cross-project log only; unreadable lines preserved. |
| `steroids_memory_stats` | Storage paths plus honest counts for state, global log, and graph. |
| `steroids_memory_graph_create_entities` | Create graph entities with observations (`project::name` dedupe; duplicates skipped, never overwritten). |
| `steroids_memory_graph_add_observations` | Add observations to existing entities; missing entities are reported, not created. |
| `steroids_memory_graph_create_relations` | Create directed `from`/`to`/`relationType` relations; duplicates skipped, invalid rows reported. |
| `steroids_memory_graph_search` | Substring search over entity name/type/observations, including relations touching matched entities. |
| `steroids_memory_graph_open` | Return named entities and their relations. |
| `steroids_memory_graph_read` | Read the graph (optional `project`) with unreadable-line count. |

Example JSON-RPC exchange over stdin/stdout:

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"steroids_memory_store","arguments":{"content":"billing uses postgres","tags":["db"],"project":"billing"}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"steroids_memory_search","arguments":{"query":"postgres","maxTokens":200}}}
```

## Merged semantics

- **Global memory log** (`~/.steroids/memory.jsonl`): each row has `id`,
  `createdAt`, `project`, `type`, `content`, `tags`, `source`, optional `confidence`.
  Empty content is rejected rather than stored. Missing file reads as `[]`;
  an unreadable file surfaces as an error in CLI/MCP recall instead of silently
  returning empty.
- **Budget-aware retrieval**: `MemoryRetrieval.packToBudget` estimates `4 chars ≈ 1
  token` per item, keeps ranked order, skips items that do not fit, and reports
  `budget.maxTokens`, `budget.usedTokens`, `budget.dropped`, `budget.estimated`.
  `retrieveBudgeted(query, { maxTokens })` and `scoreRetrievalGold(retrieval, gold)`
  are exported from `harness/core/retrieval.mjs`.
- **Consolidation**: rows in the same project whose content word Jaccard exceeds
  the threshold merge into one row: newest content timestamp/content kept, max
  confidence, union of tags, and `mergedFrom` ids recorded. Unparseable or
  foreign JSONL lines are preserved verbatim on rewrite. No rewrite occurs when
  `merged === 0`. Missing log reports `existed: false`.
- **Knowledge graph** (`~/.steroids/memory-graph.jsonl`): records are
  `{type:"entity", name, entityType, observations, project, createdAt, updatedAt}`
  and `{type:"relation", from, to, relationType, project, createdAt}`. Writes are
  atomic rewrites that put unreadable lines back verbatim.

## Honesty rules

1. Missing files never produce fake results: state load returns `false`, global
   recall returns `[]`, stats reports `stateLoaded: false` and zero counts.
2. Corrupt state files throw a clear `corrupt memory state file ...` error; they
   are not silently reset.
3. A query with zero matching tokens returns `[]` (no unrelated fallback rows).
4. `steroids_memory_consolidate` only claims merges it actually performed.
5. Gold-set scoring counts real top-K membership; empty gold sets return
   `score: null` and the CLI exits 1 when any case fails.

## Attribution (adapted, not vendored)

Reference repositories were cloned outside this repo under `~/Projects` and read
only for design. No third-party source code or dependencies are included here.

- **Official MCP memory server** (`modelcontextprotocol/servers`, commit
  `27190e1`, Apache-2.0 / MIT transition): JSONL entity/relation records,
  search returning relations that touch matched entities, and atomic rewrites
  that preserve unreadable lines. Reimplemented in `harness/core/memory.mjs`.
- **Mem0** (`mem0ai/mem0`, commit `01e7109`, Apache-2.0): near-duplicate
  consolidation decision (merge near-identical facts instead of piling up new
  rows). Reimplemented as word-Jaccard merging in `consolidateGlobalMemory` and
  `MemoryConsolidation.mergeSimilarFacts`.
- **basic-memory** (commit `1dfd148a`, AGPL-3.0): concepts only (project/tag
  namespacing); no code copied.
- **Letta** (commit `c6a522a6e`, Apache-2.0): file-backed memory concepts only;
  no code copied.
- **Graphiti** (`graphiti-core`, commit `cdb6ff9`, Apache-2.0): reference only;
  no code copied.

## Remaining gaps

- Token budgets use the 4-chars-per-token heuristic, not a real model tokenizer.
- Semantic reranking still requires a caller-supplied embedding function; there
  is no built-in embedding model (zero-deps rule).
- Graph tools are additive only: no entity/relation deletion or observation
  editing/removal yet.
- Graph search is case-insensitive substring matching, not fuzzy/vector search.
- Consolidation dedupe is lexical (word Jaccard), not embedding-based.
- The cross-project log is read whole into memory during recall; no compaction
  of superseded rows beyond duplicate merging.
- MCP server exposes tools only (no `resources/*` or `prompts/*` endpoints).
- Doctor probes the server for tool presence only, not round-trip store/search.
