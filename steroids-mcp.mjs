#!/usr/bin/env node
// steroids-mcp.mjs — expose SIM memory (CRSI ledger) plus durable,
// file-backed memory as an MCP stdio server.
//
// Existing SIM tools wrap `sim-ledger.mjs` and keep their names/outputs.
// New tools read/write the local AgentMemory state file, the cross-project
// JSONL memory log, and the JSONL knowledge graph (see docs/memory-tools.md).
// Graph semantics adapted from the official MCP memory server
// (modelcontextprotocol/servers, commit 27190e1, Apache-2.0/MIT) and
// consolidation semantics from Mem0 (Apache-2.0); reimplemented here with
// Node builtins only, no vendored code.
//
// Importing this module has no side effects (stdio loop only starts when run
// directly), so tests can import `tools`/`callTool`/`handleRequest`.

import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { NODE } from './node-bin.mjs';
import {
  AgentMemory,
  appendGlobalMemory,
  consolidateGlobalMemory,
  createMemoryGraphEntities,
  createMemoryGraphRelations,
  addMemoryGraphObservations,
  decideMemoryUpdate,
  defaultProject,
  globalMemoryPath,
  invalidateMemoryGraphRelation,
  memoryGraphPath,
  memoryStatePath,
  MemoryBlocks,
  normalizeTags,
  openMemoryGraph,
  readGlobalMemoryRows,
  readMemoryGraph,
  relationHistory,
  searchMemoryGraph,
} from './harness/core/memory.mjs';
import { MemoryRetrieval } from './harness/core/retrieval.mjs';
import { MemoryConsolidation } from './harness/core/consolidation.mjs';
import { recallGlobal, recallMemories } from './memory-recall.mjs';

const SIM = fileURLToPath(new URL('./sim-ledger.mjs', import.meta.url));

const obj = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
});

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const strArray = (description) => ({
  type: 'array',
  items: { type: 'string' },
  description,
});

export const tools = [
  // ---- Existing SIM (CRSI) tools — names and behavior unchanged ----
  {
    name: 'steroids_memory_report',
    description: 'SIM memory status: open problems, stale attempts, pending notes.',
    inputSchema: obj(),
  },
  {
    name: 'steroids_memory_list',
    description: 'List SIM problems with attempt counts.',
    inputSchema: obj(),
  },
  {
    name: 'steroids_memory_inbox',
    description: 'List pending SIM notes not yet promoted to problems.',
    inputSchema: obj(),
  },
  {
    name: 'steroids_memory_note',
    description: 'Write a note into the SIM inbox.',
    inputSchema: obj({ text: str('Note text') }, ['text']),
  },
  {
    name: 'steroids_memory_propose',
    description: 'Commit a prediction BEFORE its outcome (the CRSI step that makes SIM memory).',
    inputSchema: obj({
      problem: str('Problem id or description'),
      what: str('What will be tried'),
      predict: str('Predicted outcome'),
      targetKind: str('Optional target kind'),
      target: str('Optional target'),
      file: str('Optional file reference'),
      evidence: str('Optional evidence'),
    }, ['problem', 'what', 'predict']),
  },
  {
    name: 'steroids_memory_record',
    description: 'Record the observed outcome of a proposed attempt.',
    inputSchema: obj({
      attempt: str('Attempt id, e.g. A1'),
      fixed: str('What was fixed'),
      missed: str('What was missed'),
      accepted: { type: 'boolean', description: 'Mark accepted' },
      rejected: { type: 'boolean', description: 'Mark rejected' },
    }, ['attempt']),
  },
  {
    name: 'steroids_memory_audit',
    description: 'Full SIM audit: problems, predictions and observations.',
    inputSchema: obj(),
  },

  // ---- Durable file-backed memory tools ----
  {
    name: 'steroids_memory_recall',
    description: 'Recall durable memories from the local ledgers and/or cross-project store (~/.steroids/memory.jsonl). Missing files return [].',
    inputSchema: obj({
      query: str('Search query'),
      limit: num('Max results (default 3, max 10)'),
      scope: { type: 'string', enum: ['local', 'global', 'all'], description: 'Which store to read (default local)' },
      global: { type: 'boolean', description: 'Shorthand for scope=global' },
      project: str('Project namespace filter (global store)'),
      tags: { ...strArray('Require all of these tags (global store)') },
    }),
  },
  {
    name: 'steroids_memory_search',
    description: 'Budget-aware semantic/episodic/procedural retrieval from the persisted AgentMemory state file (~/.steroids/memory-state.json).',
    inputSchema: obj({
      query: str('What to search for'),
      limit: num('Max items before token packing'),
      maxTokens: num('Token budget (4 chars ~ 1 token); non-fitting items are dropped'),
      types: strArray('Layers to search: semantic, episodic, procedural, working'),
      minScore: num('Minimum score (default 0.3)'),
    }, ['query']),
  },
  {
    name: 'steroids_memory_store',
    description: 'Persist one memory entry atomically to the AgentMemory state file and append it to the cross-project log.',
    inputSchema: obj({
      content: str('Memory text'),
      type: { type: 'string', enum: ['semantic', 'episodic', 'working', 'procedural'], description: 'Memory layer (default semantic)' },
      tags: { ...strArray('Tags'), },
      confidence: num('Confidence 0..1 (semantic)'),
      importance: num('Explicit importance 0..1 (semantic; default computed from recency/access/tags)'),
      project: str('Project namespace (defaults to STEROIDS_PROJECT or cwd basename)'),
      name: str('Workflow name (procedural only)'),
      steps: strArray('Workflow steps (procedural only)'),
    }, ['content']),
  },
  {
    name: 'steroids_memory_consolidate',
    description: 'Consolidate persisted memories: merge near-duplicates in the AgentMemory state file and in the cross-project log (Jaccard > threshold).',
    inputSchema: obj({
      threshold: num('Near-duplicate Jaccard threshold for global log (default 0.9)'),
      project: str('Limit global consolidation to one project namespace'),
    }),
  },
  {
    name: 'steroids_memory_global_record',
    description: 'Append a project-namespaced entry to the cross-project memory log (~/.steroids/memory.jsonl).',
    inputSchema: obj({
      content: str('Entry text'),
      type: str('Entry type (default semantic)'),
      tags: strArray('Entry tags'),
      project: str('Project namespace (defaults to STEROIDS_PROJECT or cwd basename)'),
      confidence: num('Optional confidence 0..1'),
      importance: num('Optional explicit importance 0..1'),
    }, ['content']),
  },
  {
    name: 'steroids_memory_global_recall',
    description: 'Cross-project recall from ~/.steroids/memory.jsonl with optional project and tag filters. Zero hits => [].',
    inputSchema: obj({
      query: str('Search query'),
      limit: num('Max results (default 3, max 10)'),
      project: str('Project namespace filter'),
      tags: strArray('Require all of these tags'),
    }),
  },
  {
    name: 'steroids_memory_global_consolidate',
    description: 'Merge near-duplicate rows in the cross-project memory log only (Jaccard > threshold, per project; unreadable lines preserved).',
    inputSchema: obj({
      threshold: num('Near-duplicate Jaccard threshold (default 0.9)'),
      project: str('Limit consolidation to one project namespace'),
    }),
  },
  {
    name: 'steroids_memory_stats',
    description: 'Report storage paths and honest counts for the state file, cross-project log and knowledge graph (no fabricated data).',
    inputSchema: obj(),
  },

  // ---- Knowledge graph tools (adapted from MCP memory server) ----
  {
    name: 'steroids_memory_graph_create_entities',
    description: 'Create graph entities with observations (deduped by project::name); existing names are skipped.',
    inputSchema: obj({
      entities: {
        type: 'array',
        items: obj({
          name: str('Entity name'),
          entityType: str('Entity type'),
          observations: strArray('Observations'),
        }, ['name']),
      },
      project: str('Project namespace'),
    }, ['entities']),
  },
  {
    name: 'steroids_memory_graph_add_observations',
    description: 'Add observations to existing graph entities; missing entities are reported, not created.',
    inputSchema: obj({
      observations: {
        type: 'array',
        items: obj({
          entityName: str('Entity name'),
          contents: strArray('Observations to add'),
        }, ['entityName', 'contents']),
      },
      project: str('Project namespace'),
    }, ['observations']),
  },
  {
    name: 'steroids_memory_graph_create_relations',
    description: 'Create directed relations between graph entities; timeline-aware duplicates are skipped and validAt/invalidAt are preserved.',
    inputSchema: obj({
      relations: {
        type: 'array',
        items: obj({
          from: str('Source entity name'),
          to: str('Target entity name'),
          relationType: str('Relation type'),
          validAt: str('ISO timestamp when the edge becomes valid (aliases: valid_at; default now)'),
          invalidAt: str('ISO timestamp when the edge stops being valid (alias: invalid_at; default null)'),
        }, ['from', 'to', 'relationType']),
      },
      project: str('Project namespace'),
    }, ['relations']),
  },
  {
    name: 'steroids_memory_graph_search',
    description: 'Search graph entities by name/type/observation and include relations valid at asOf (default now).',
    inputSchema: obj({
      query: str('Search text'),
      limit: num('Max entities (default 20)'),
      project: str('Project namespace filter'),
      asOf: str('ISO timestamp to evaluate relation validity at (default now)'),
    }, ['query']),
  },
  {
    name: 'steroids_memory_graph_open',
    description: 'Open named graph entities and the relations touching them valid at asOf (default now).',
    inputSchema: obj({
      names: strArray('Entity names'),
      project: str('Project namespace filter'),
      asOf: str('ISO timestamp to evaluate relation validity at (default now)'),
    }, ['names']),
  },
  {
    name: 'steroids_memory_graph_read',
    description: 'Read the whole graph (optionally filtered by project) with unreadable-line count.',
    inputSchema: obj({
      project: str('Project namespace filter'),
      asOf: str('ISO timestamp to evaluate relation validity at (default now)'),
      includeInvalidated: { type: 'boolean', description: 'Include expired/invalidated relations' },
    }),
  },
  {
    name: 'steroids_memory_graph_invalidate_relation',
    description: 'Close one relation validity window (sets invalidAt) without deleting its history.',
    inputSchema: obj({
      from: str('Source entity name'),
      to: str('Target entity name'),
      relationType: str('Relation type'),
      at: str('ISO timestamp for invalidAt (default now)'),
      reason: str('Optional invalidation reason'),
      project: str('Project namespace filter'),
    }, ['from', 'to', 'relationType']),
  },
  {
    name: 'steroids_memory_graph_relation_history',
    description: 'List relation history including invalidated edges, optionally filtered by asOf/project/endpoints.',
    inputSchema: obj({
      project: str('Project namespace filter'),
      from: str('Source entity filter'),
      to: str('Target entity filter'),
      relationType: str('Relation type filter'),
      asOf: str('Only relations valid at this ISO timestamp'),
    }),
  },

  // ---- Letta-style memory blocks + visible MemFS layout ----
  {
    name: 'steroids_memory_blocks_create',
    description: 'Create a named memory block (blocks/<label>.md + JSON metadata, mirrored to memfs/<label>.md).',
    inputSchema: obj({
      label: str('Block label (alphanumeric, dots, dashes, underscores)'),
      value: str('Block text value'),
      description: str('Block description'),
      limit: num('Max characters (default 2000)'),
      read_only: { type: 'boolean', description: 'Refuse append/rewrite when true' },
    }, ['label']),
  },
  {
    name: 'steroids_memory_blocks_read',
    description: 'Read a memory block (reconciles external edits to blocks/ or memfs/ files).',
    inputSchema: obj({ label: str('Block label') }, ['label']),
  },
  {
    name: 'steroids_memory_blocks_append',
    description: 'Append text to a writable memory block; refuses over-limit writes.',
    inputSchema: obj({
      label: str('Block label'),
      text: str('Text to append'),
    }, ['label', 'text']),
  },
  {
    name: 'steroids_memory_blocks_rewrite',
    description: 'Replace a writable memory block value; refuses over-limit writes.',
    inputSchema: obj({
      label: str('Block label'),
      value: str('Replacement text'),
    }, ['label', 'value']),
  },
  {
    name: 'steroids_memory_blocks_list',
    description: 'List all memory blocks and their visible memfs paths.',
    inputSchema: obj(),
  },

  // ---- mem0/LangMem-style update decision ----
  {
    name: 'steroids_memory_decide_update',
    description: 'Decide ADD/UPDATE/DELETE/NOOP for new content against existing memories (or state semantic facts).',
    inputSchema: obj({
      content: str('New memory content'),
      existing: {
        type: 'array',
        description: 'Optional existing memories (strings or objects with id/content)',
      },
    }, ['content']),
  },
];

function runSim(args) {
  const out = spawnSync(NODE, [SIM, ...args], { encoding: 'utf8', timeout: 15000 });
  const text = String(out.stdout || '').trimEnd() || String(out.stderr || '').trimEnd();
  return { ok: out.status === 0, text: text || '(no output)' };
}

function loadStateMemory() {
  const file = memoryStatePath();
  const memory = new AgentMemory();
  const loaded = memory.loadFromFile(file);
  return { memory, file, loaded };
}

function tagsArg(value) {
  return normalizeTags(Array.isArray(value) ? value : (value ? String(value).split(',') : []));
}

async function handleMemorySearch(a) {
  const { memory, file, loaded } = loadStateMemory();
  const retrieval = new MemoryRetrieval(memory, { maxTokens: Number(a.maxTokens) || 4000 });
  const types = Array.isArray(a.types)
    ? a.types.map(String)
    : (a.types ? String(a.types).split(',').map((s) => s.trim()).filter(Boolean) : undefined);
  const result = await retrieval.retrieve(String(a.query ?? ''), {
    limit: Math.max(1, Number(a.limit) || 10),
    minScore: a.minScore !== undefined && Number.isFinite(Number(a.minScore)) ? Number(a.minScore) : 0.3,
    ...(Number.isFinite(Number(a.maxTokens)) && Number(a.maxTokens) > 0 ? { maxTokens: Number(a.maxTokens) } : {}),
    ...(types && types.length ? { types } : {}),
    useCache: false,
  });
  return {
    ok: true,
    text: JSON.stringify({ ...result, stateFile: file, stateLoaded: loaded }, null, 2),
  };
}

async function handleMemoryStore(a) {
  const content = String(a.content ?? '').trim();
  if (!content) return { ok: false, text: 'content is required' };
  const type = String(a.type || 'semantic');
  if (!['semantic', 'episodic', 'working', 'procedural'].includes(type)) {
    return { ok: false, text: `unknown memory type: ${type}` };
  }
  const { memory, file, loaded } = loadStateMemory();
  const tags = tagsArg(a.tags);
  const project = String(a.project || defaultProject());
  const payload = { type, content };
  if (type === 'semantic') {
    payload.tags = tags;
    if (a.confidence !== undefined && Number.isFinite(Number(a.confidence))) payload.confidence = Number(a.confidence);
    if (a.importance !== undefined && Number.isFinite(Number(a.importance))) payload.importance = Number(a.importance);
  } else if (type === 'episodic') {
    payload.metadata = { project, ...(tags.length ? { tags } : {}) };
  } else if (type === 'procedural') {
    payload.name = String(a.name || content);
    payload.steps = Array.isArray(a.steps) ? a.steps.map(String) : [];
  }
  const accepted = await memory.record(payload);
  if (accepted.status !== 'accepted') return { ok: false, text: `store rejected: ${accepted.reason || 'unknown reason'}` };
  await memory.processWriteQueue();
  memory.saveToFile(file);
  const row = appendGlobalMemory({
    content,
    type,
    tags,
    project,
    source: 'mcp-store',
    ...(a.confidence !== undefined && Number.isFinite(Number(a.confidence)) ? { confidence: Number(a.confidence) } : {}),
    ...(a.importance !== undefined && Number.isFinite(Number(a.importance)) ? { importance: Number(a.importance) } : {}),
  });
  return {
    ok: true,
    text: JSON.stringify({
      stored: true,
      type,
      project,
      id: row.id,
      stateFile: file,
      stateLoaded: loaded,
      globalFile: globalMemoryPath(),
    }, null, 2),
  };
}

async function handleMemoryConsolidate(a) {
  const { memory, file, loaded } = loadStateMemory();
  let state;
  if (loaded) {
    const consolidation = new MemoryConsolidation(memory);
    state = await consolidation.consolidate();
    memory.saveToFile(file);
  } else {
    state = { skipped: true, reason: 'no memory state file', file };
  }
  const global = consolidateGlobalMemory({
    threshold: Number.isFinite(Number(a.threshold)) ? Number(a.threshold) : 0.9,
    ...(a.project ? { project: String(a.project) } : {}),
  });
  return {
    ok: true,
    text: JSON.stringify({ state, stateFile: file, stateLoaded: loaded, global }, null, 2),
  };
}

function handleMemoryStats() {
  const { memory, file, loaded } = loadStateMemory();
  const globalRows = readGlobalMemoryRows();
  const graph = readMemoryGraph();
  return {
    ok: true,
    text: JSON.stringify({
      paths: {
        state: file,
        global: globalMemoryPath(),
        graph: memoryGraphPath(),
      },
      stateLoaded: loaded,
      state: memory.getStats(),
      global: {
        entries: globalRows.length,
        projects: [...new Set(globalRows.map((r) => r.project || 'default'))].sort(),
      },
      graph: {
        entities: graph.entities.length,
        relations: graph.relations.length,
        unreadableLines: graph.unreadableLines,
      },
    }, null, 2),
  };
}

export async function callTool(name, a = {}) {
  switch (name) {
    // Existing SIM tools (unchanged behavior).
    case 'steroids_memory_report': return runSim(['report']);
    case 'steroids_memory_list': return runSim(['list']);
    case 'steroids_memory_inbox': return runSim(['inbox']);
    case 'steroids_memory_audit': return runSim(['audit']);
    case 'steroids_memory_note': return runSim(['note', String(a.text ?? '')]);
    case 'steroids_memory_propose': {
      const args = ['propose', '--problem', String(a.problem ?? ''),
        '--what', String(a.what ?? ''), '--predict', String(a.predict ?? '')];
      for (const [flag, value] of [
        ['--target-kind', a.targetKind], ['--target', a.target],
        ['--file', a.file], ['--evidence', a.evidence],
      ]) if (value !== undefined && value !== '') args.push(flag, String(value));
      return runSim(args);
    }
    case 'steroids_memory_record': {
      const args = ['record', String(a.attempt ?? '')];
      if (a.fixed) args.push('--fixed', String(a.fixed));
      if (a.missed) args.push('--missed', String(a.missed));
      if (a.accepted) args.push('--accepted');
      if (a.rejected) args.push('--rejected');
      return runSim(args);
    }

    // Durable memory tools.
    case 'steroids_memory_recall':
    case 'steroids_memory_global_recall': {
      try {
        if (name === 'steroids_memory_global_recall') {
          const rows = recallGlobal({
            query: String(a.query ?? ''),
            limit: Number(a.limit) || 3,
            ...(a.project ? { project: String(a.project) } : {}),
            ...(a.tags !== undefined ? { tags: a.tags } : {}),
          });
          return { ok: true, text: JSON.stringify(rows, null, 2) };
        }
        const rows = recallMemories({
          query: String(a.query ?? ''),
          limit: Number(a.limit) || 3,
          scope: a.scope ? String(a.scope) : 'local',
          global: a.global === true,
          ...(a.project ? { project: String(a.project) } : {}),
          ...(a.tags !== undefined ? { tags: a.tags } : {}),
        });
        return { ok: true, text: JSON.stringify(rows, null, 2) };
      } catch (error) {
        return { ok: false, text: `recall failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    case 'steroids_memory_search':
      try { return await handleMemorySearch(a); } catch (error) {
        return { ok: false, text: `search failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_store':
      try { return await handleMemoryStore(a); } catch (error) {
        return { ok: false, text: `store failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_consolidate':
      try { return await handleMemoryConsolidate(a); } catch (error) {
        return { ok: false, text: `consolidate failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_global_record': {
      try {
        const row = appendGlobalMemory({
          content: a.content,
          ...(a.type ? { type: String(a.type) } : {}),
          ...(a.tags !== undefined ? { tags: a.tags } : {}),
          ...(a.project ? { project: String(a.project) } : {}),
          ...(a.confidence !== undefined ? { confidence: a.confidence } : {}),
          ...(a.importance !== undefined ? { importance: a.importance } : {}),
          source: 'mcp',
        });
        return { ok: true, text: JSON.stringify(row, null, 2) };
      } catch (error) {
        return { ok: false, text: `global record failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    case 'steroids_memory_global_consolidate': {
      try {
        const global = consolidateGlobalMemory({
          threshold: Number.isFinite(Number(a.threshold)) ? Number(a.threshold) : 0.9,
          ...(a.project ? { project: String(a.project) } : {}),
        });
        return { ok: true, text: JSON.stringify(global, null, 2) };
      } catch (error) {
        return { ok: false, text: `global consolidate failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    case 'steroids_memory_stats':
      try { return handleMemoryStats(); } catch (error) {
        return { ok: false, text: `stats failed: ${error instanceof Error ? error.message : String(error)}` };
      }

    // Knowledge graph tools.
    case 'steroids_memory_graph_create_entities':
      try {
        const result = createMemoryGraphEntities(a.entities, a.project ? { project: String(a.project) } : {});
        return { ok: true, text: JSON.stringify(result, null, 2) };
      } catch (error) {
        return { ok: false, text: `graph create_entities failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_graph_add_observations':
      try {
        const result = addMemoryGraphObservations(a.observations, a.project ? { project: String(a.project) } : {});
        return { ok: true, text: JSON.stringify(result, null, 2) };
      } catch (error) {
        return { ok: false, text: `graph add_observations failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_graph_create_relations':
      try {
        const result = createMemoryGraphRelations(a.relations, a.project ? { project: String(a.project) } : {});
        return { ok: true, text: JSON.stringify(result, null, 2) };
      } catch (error) {
        return { ok: false, text: `graph create_relations failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_graph_search':
      try {
        const result = searchMemoryGraph(String(a.query ?? ''), {
          ...(a.limit !== undefined ? { limit: Number(a.limit) } : {}),
          ...(a.project ? { project: String(a.project) } : {}),
          ...(a.asOf !== undefined ? { asOf: String(a.asOf) } : {}),
        });
        return { ok: true, text: JSON.stringify(result, null, 2) };
      } catch (error) {
        return { ok: false, text: `graph search failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_graph_open':
      try {
        const result = openMemoryGraph(Array.isArray(a.names) ? a.names : [], {
          ...(a.project ? { project: String(a.project) } : {}),
          ...(a.asOf !== undefined ? { asOf: String(a.asOf) } : {}),
        });
        return { ok: true, text: JSON.stringify(result, null, 2) };
      } catch (error) {
        return { ok: false, text: `graph open failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_graph_read':
      try {
        const result = readMemoryGraph({
          ...(a.project ? { project: String(a.project) } : {}),
          ...(a.asOf !== undefined ? { asOf: String(a.asOf) } : {}),
          ...(a.includeInvalidated === true ? { includeInvalidated: true } : {}),
        });
        return { ok: true, text: JSON.stringify(result, null, 2) };
      } catch (error) {
        return { ok: false, text: `graph read failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_graph_invalidate_relation':
      try {
        const result = invalidateMemoryGraphRelation({
          from: String(a.from ?? ''),
          to: String(a.to ?? ''),
          relationType: String(a.relationType ?? ''),
          ...(a.at !== undefined ? { at: String(a.at) } : {}),
          ...(a.reason !== undefined ? { reason: String(a.reason) } : {}),
        }, a.project ? { project: String(a.project) } : {});
        return { ok: true, text: JSON.stringify(result, null, 2) };
      } catch (error) {
        return { ok: false, text: `graph invalidate failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    case 'steroids_memory_graph_relation_history':
      try {
        const result = relationHistory({
          ...(a.project ? { project: String(a.project) } : {}),
          ...(a.from !== undefined ? { from: String(a.from) } : {}),
          ...(a.to !== undefined ? { to: String(a.to) } : {}),
          ...(a.relationType !== undefined ? { relationType: String(a.relationType) } : {}),
          ...(a.asOf !== undefined ? { asOf: String(a.asOf) } : {}),
        });
        return { ok: true, text: JSON.stringify({ relations: result, file: result.file, exists: result.exists }, null, 2) };
      } catch (error) {
        return { ok: false, text: `graph history failed: ${error instanceof Error ? error.message : String(error)}` };
      }

    // Memory block tools.
    case 'steroids_memory_blocks_create': {
      try {
        const blocks = new MemoryBlocks();
        const block = blocks.create({
          label: a.label,
          ...(a.value !== undefined ? { value: String(a.value) } : {}),
          ...(a.description !== undefined ? { description: String(a.description) } : {}),
          ...(a.limit !== undefined ? { limit: a.limit } : {}),
          ...(a.read_only !== undefined ? { read_only: a.read_only } : {}),
        });
        return { ok: true, text: JSON.stringify({ block, paths: blocks.paths(block.label) }, null, 2) };
      } catch (error) {
        return { ok: false, text: `blocks create failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    case 'steroids_memory_blocks_read': {
      try {
        const blocks = new MemoryBlocks();
        const block = blocks.read(String(a.label ?? ''));
        return { ok: true, text: JSON.stringify({ block, paths: blocks.paths(block.label) }, null, 2) };
      } catch (error) {
        return { ok: false, text: `blocks read failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    case 'steroids_memory_blocks_append': {
      try {
        const blocks = new MemoryBlocks();
        const block = blocks.append(String(a.label ?? ''), String(a.text ?? ''));
        return { ok: true, text: JSON.stringify({ block, paths: blocks.paths(block.label) }, null, 2) };
      } catch (error) {
        return { ok: false, text: `blocks append failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    case 'steroids_memory_blocks_rewrite': {
      try {
        const blocks = new MemoryBlocks();
        const block = blocks.rewrite(String(a.label ?? ''), String(a.value ?? ''));
        return { ok: true, text: JSON.stringify({ block, paths: blocks.paths(block.label) }, null, 2) };
      } catch (error) {
        return { ok: false, text: `blocks rewrite failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    case 'steroids_memory_blocks_list': {
      try {
        const blocks = new MemoryBlocks();
        return { ok: true, text: JSON.stringify(blocks.list(), null, 2) };
      } catch (error) {
        return { ok: false, text: `blocks list failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }

    case 'steroids_memory_decide_update': {
      try {
        let existing = a.existing;
        if (!Array.isArray(existing)) {
          const { memory } = loadStateMemory();
          existing = memory.semantic.facts.map((fact) => ({ id: fact.id, content: fact.content }));
        }
        const decision = decideMemoryUpdate(String(a.content ?? ''), existing);
        return { ok: true, text: JSON.stringify(decision, null, 2) };
      } catch (error) {
        return { ok: false, text: `decide update failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }

    default:
      return { ok: false, text: `unknown tool ${name}` };
  }
}

/** Handle one JSON-RPC message; returns the reply object or null (notifications). */
export async function handleRequest(request) {
  if (!request || typeof request !== 'object') return null;
  const { id, method, params = {} } = request;
  // Notifications (no id, or notifications/*) never get a reply.
  if (id === undefined || String(method || '').startsWith('notifications/')) return null;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'steroids-ai-harness', version: '0.0.1' },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
  if (method === 'tools/call') {
    const { ok, text } = await callTool(params.name, params.arguments || {});
    return {
      jsonrpc: '2.0', id,
      result: { content: [{ type: 'text', text }], isError: !ok },
    };
  }
  return {
    jsonrpc: '2.0', id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function startStdio() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    chain = chain.then(async () => {
      const response = await handleRequest(request);
      if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    }).catch(() => { /* keep serving */ });
  });
}

const invokedDirectly = (() => {
  try {
    if (!process.argv[1]) return false;
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) startStdio();
