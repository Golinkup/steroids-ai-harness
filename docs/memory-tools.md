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
| `steroids_memory_store` | Persist one entry to the AgentMemory state file (semantic/episodic/working/procedural) and append it to the global log; optional `importance` 0..1. |
| `steroids_memory_search` | Budget-aware retrieval over the state file: `query`, `limit`, `maxTokens`, `types`, `minScore`. Ranks semantic facts by confidence and importance; reports `candidates`, `budget.usedTokens`, `budget.dropped`. |
| `steroids_memory_consolidate` | Merge near-duplicates in the state file and the global log (per project, word Jaccard > `threshold`, default 0.9); applies update decisions and merge summaries, and normalizes missing importance. |
| `steroids_memory_global_consolidate` | Merge near-duplicates in the cross-project log only; unreadable lines preserved. |
| `steroids_memory_decide_update` | Run the deterministic memory update decision (`ADD`/`UPDATE`/`DELETE`/`NOOP`, `targetId`, `reason`) for new content against supplied `existing` memories or state semantic facts. |
| `steroids_memory_stats` | Storage paths plus honest counts for state, global log, and graph. |
| `steroids_memory_graph_create_entities` | Create graph entities with observations (`project::name` dedupe; duplicates skipped, never overwritten). |
| `steroids_memory_graph_add_observations` | Add observations to existing entities; missing entities are reported, not created. |
| `steroids_memory_graph_create_relations` | Create directed `from`/`to`/`relationType` relations with optional `validAt`/`invalidAt` (aliases `valid_at`/`invalid_at`); active duplicates skipped, invalid rows reported. |
| `steroids_memory_graph_search` | Substring search over entity name/type/observations, including relations touching matched entities and valid at `asOf` (default now). |
| `steroids_memory_graph_open` | Return named entities and their relations valid at `asOf` (default now). |
| `steroids_memory_graph_read` | Read the graph (optional `project`, `asOf`, `includeInvalidated`) with unreadable-line count. |
| `steroids_memory_graph_invalidate_relation` | Close one relation's validity window by setting `invalidAt` (default now) with optional reason; history is preserved. |
| `steroids_memory_graph_relation_history` | List full relation history including invalidated edges, with optional `project`/`from`/`to`/`relationType`/`asOf` filters. |
| `steroids_memory_blocks_create` | Create a named memory block (label, value, description, limit, read_only) under `blocks/` and mirror it to `memfs/`. |
| `steroids_memory_blocks_read` | Read a memory block, reconciling external edits to `blocks/` or `memfs/`. |
| `steroids_memory_blocks_append` | Append text to a writable block; refuses over-limit and read-only writes. |
| `steroids_memory_blocks_rewrite` | Replace a writable block's value; refuses over-limit and read-only writes. |
| `steroids_memory_blocks_list` | List blocks (label, description, value, limit, read_only). |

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
  and `{type:"relation", from, to, relationType, project, createdAt, validAt,
  invalidAt}`. Writes are atomic rewrites that put unreadable lines back
  verbatim.
- **Importance scoring (A04)**: `scoreMemoryImportance(entry, { now })` returns
  a bounded 0..1 score combining explicit `importance` (or `confidence`
  fallback), recency (30-day half-weight curve over `updatedAt`/`lastAccessed`/
  `createdAt`), access/retrieval count (`accessCount`/`retrievalCount`),
  important-tag boosts (`important`, `critical`, `pinned`, `key`, `decision`,
  `security`, `production`, `durable`, `canonical`, `required`, plus general tag
  contribution), and a duplicate penalty (`duplicatePenalty`/`duplicateCount`).
  `normalizeMemoryImportance` clamps stored values and computes missing scores;
  `normalizeGlobalMemoryRow` and state load/consolidation normalize old rows so
  legacy data without `importance` gets a stored 0..1 score. Retrieval
  (`MemoryRetrieval.retrieveSemantic` and `AgentMemory.rankAndTruncate`)
  multiplies confidence by a 0.6+0.8*importance factor when ranking.
- **Update decisions (A04)**: `decideMemoryUpdate(newContent, existingMemories)`
  returns `{ action: 'ADD'|'UPDATE'|'DELETE'|'NOOP', targetId, targetIndex,
  reason, similarity, conflict }`. Deterministic token-Jaccard similarity
  detects near-duplicates (a near-duplicate with more informative tokens ->
  `UPDATE`; otherwise `NOOP`), simple predicate contradiction detection (`X
  uses A` vs `X uses B` -> `UPDATE`, `X uses A` vs `X does not use A` ->
  `DELETE`), and genuinely new content -> `ADD`. Consolidation uses this
  decision instead of piling up contradictory rows.
- **Merge summarization (A04)**: `summarizeMergedMemory(entries, { now })`
  (alias `summarizeMemories`) merges a group keeping the most informative
  content (unique tokens, token count, length; newest wins ties), union tags,
  merged `metadata`, `mergedFrom` provenance, max confidence, summed
  access/retrieval counts, latest `lastAccessed`, and recomputed importance
  (at least the max individual score). `MemoryConsolidation.mergeSimilarFacts`
  and `consolidateGlobalMemory` use it for Jaccard > threshold merges and
  contradiction updates; trimming sorts by importance and confidence.
- **Memory blocks + MemFS (A05)**: `MemoryBlocks` (also `createMemoryBlocks`)
  from `harness/core/memory.mjs` manages named blocks. Each label `<label>.md`
  holds the plain value at `~/.steroids/memory/blocks/<label>.md`, with a
  `~/.steroids/memory/blocks/<label>.json` sidecar storing `label`,
  `description`, `limit`, `read_only`, timestamps and the last synced content
  hash, and a visible mirror at `~/.steroids/memory/memfs/<label>.md`. Inject
  `{ home }` or `{ file }` (plus optional `blocksDir`/`memfsDir`) for tests.
  Operations: `create`/`createBlock`, `read`/`readBlock`/`get`, `append`/
  `appendBlock`, `rewrite`/`rewriteBlock`/`write`/`update`, `list`/
  `listBlocks`, `exists`, `paths`/`blockPath`/`metaPath`/`memfsPath`. Limits
  (default 2000 chars) are enforced on create/append/rewrite and on external
  edits with honest refusal errors and no partial writes; `read_only` blocks
  refuse append/rewrite. External edits to either the canonical block file or
  the memfs mirror are reconciled on read (hash + mtime wins) and mirrored
  back.
- **Temporal edges (A06)**: relations accept `validAt`/`invalidAt` (or
  `valid_at`/`invalid_at`); new relations default `validAt` to now and
  `invalidAt` to null. `normalizeRelationRecord` is exported and legacy rows
  without timestamps load with `validAt: null`, `invalidAt: null` and are
  treated as always valid. Deduplication is window-aware: overlapping active
  windows are skipped, while an expired/invalidated edge can be re-added as a
  new valid edge. `readMemoryGraph`, `searchMemoryGraph`, and `openMemoryGraph`
  accept `asOf` (default now) and exclude edges with `validAt > asOf` or
  `invalidAt <= asOf`; `readMemoryGraph` accepts `includeInvalidated: true` to
  show all history. `invalidateMemoryGraphRelation` sets `invalidAt` (default
  now, optional `reason`) without deleting the row, and `relationHistory`
  returns the full sorted history (including invalidated edges) with optional
  `project`/`from`/`to`/`relationType`/`asOf` filters.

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
- **Mem0** (`mem0ai/mem0`, commit `01e7109`, Apache-2.0): update-decision
  concept (`ADD`/`UPDATE`/`DELETE`/`NOOP` guidelines) and importance scoring
  concepts (recency/access/tag signals, normalization); reimplemented
  deterministically in `harness/core/consolidation.mjs` and applied by
  `consolidateGlobalMemory` and `MemoryConsolidation`. Near-duplicate merging
  uses word Jaccard.
- **LangMem** (concepts only): summarization-on-merge — keep the most
  informative content, union metadata/tags and recompute importance in
  `summarizeMergedMemory`.
- **basic-memory** (commit `1dfd148a`, AGPL-3.0): concepts only (project/tag
  namespacing); no code copied.
- **Letta** (commit `c6a522a6e`, Apache-2.0): memory-block concepts
  (label/value/description/limit/read_only + frontmatter-style metadata) and
  the visible MemFS file layout (`.letta` memory files); reimplemented in
  `MemoryBlocks` with a `.json` metadata sidecar and `blocks/` + `memfs/`
  directories under `~/.steroids/memory`. No code copied.
- **Graphiti** (`graphiti-core`, commit `cdb6ff9`, Apache-2.0): temporal edge
  concepts (`valid_at`/`invalid_at`, point-in-time filtering, invalidation
  preserving history); reimplemented as `validAt`/`invalidAt` and `asOf`
  filters in `harness/core/memory.mjs`. No code copied.

## Remaining gaps

- Token budgets use the 4-chars-per-token heuristic, not a real model tokenizer.
- Semantic reranking still requires a caller-supplied embedding function; there
  is no built-in embedding model (zero-deps rule).
- Graph tools are additive only: no entity/relation deletion or observation
  editing/removal yet.
- Graph search is case-insensitive substring matching, not fuzzy/vector search.
- Consolidation dedupe is lexical (word Jaccard), not embedding-based.
- Importance scoring and update decisions are deterministic token/predicate
  heuristics, not LLM/embedding calls; contradiction detection only recognizes
  the documented predicate list and simple negation.
- Memory blocks store plain text with a JSON metadata sidecar, not MDX
  frontmatter; there is no block deletion operation.
- Temporal graph history is append/rewrite JSONL with no graph-level snapshot
  query at a past `asOf` for entities/observations (only relations filter by
  validity); there is no relation deletion endpoint (invalidate instead).
- The cross-project log is read whole into memory during recall; no compaction
  of superseded rows beyond duplicate merging.
- MCP server exposes tools only (no `resources/*` or `prompts/*` endpoints).
- Doctor probes the server for tool presence only, not round-trip store/search.
