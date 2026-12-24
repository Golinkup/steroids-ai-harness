/**
 * Multi-Layer Memory — Working + Episodic + Semantic + Procedural
 * Clone from Mem0 + A-MEM + MongoDB: selective retrieval, async writes, consolidation
 * No external dependencies - uses stdlib only
 */
import { createHash, randomUUID as uuidv4 } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  decideMemoryUpdate,
  normalizeMemoryImportance,
  scoreMemoryImportance,
  summarizeMergedMemory,
  summarizeMemories,
} from './consolidation.mjs';

export {
  decideMemoryUpdate,
  normalizeMemoryImportance,
  scoreMemoryImportance,
  summarizeMergedMemory,
  summarizeMemories,
};

/**
 * WorkingMemory - Live context window
 * @typedef {Object} WorkingMemory
 * @property {any[]} contextWindow - Recent turns/reasoning/tool outputs
 * @property {number} maxTokens - Max tokens in context
 */

/**
 * EpisodicMemory - Events, decisions, errors (time-indexed)
 * @typedef {Object} EpisodicMemory
 * @property {EpisodicEvent[]} events
 */

/**
 * EpisodicEvent - Single episodic event
 * @typedef {Object} EpisodicEvent
 * @property {string} id
 * @property {string} timestamp
 * @property {'step_start'|'step_complete'|'step_failed'|'tool_call'|'tool_result'|'verification'|'gate'|'human_approval'} type
 * @property {number} step
 * @property {unknown} payload
 * @property {Object} metadata
 */

/**
 * SemanticMemory - Facts, preferences, domain knowledge (vector)
 * @typedef {Object} SemanticMemory
 * @property {SemanticFact[]} facts
 */

/**
 * SemanticFact - Single semantic fact
 * @typedef {Object} SemanticFact
 * @property {string} id
 * @property {string} content
 * @property {string} source
 * @property {number} confidence
 * @property {string[]} tags
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * ProceduralMemory - Routines, workflows, decision trees (graph)
 * @typedef {Object} ProceduralMemory
 * @property {ProceduralWorkflow[]} workflows
 */

/**
 * ProceduralWorkflow - Learned workflow
 * @typedef {Object} ProceduralWorkflow
 * @property {string} id
 * @property {string} name
 * @property {WorkflowStep[]} steps
 * @property {number} successCount
 * @property {number} failureCount
 * @property {string} [lastRun]
 */

/**
 * WorkflowStep - Step in learned workflow
 * @typedef {Object} WorkflowStep
 * @property {string} action
 * @property {string} [condition]
 * @property {string} expectedOutcome
 */

/**
 * MemoryRetrievalResult - Retrieval result
 * @typedef {Object} MemoryRetrievalResult
 * @property {EpisodicEvent[]} episodic
 * @property {SemanticFact[]} semantic
 * @property {ProceduralWorkflow[]} procedural
 */

// ========== Persistent memory files (stdlib only, honest on missing) ==========
//
// File-backed stores shared by the CLI, MCP server and tests:
//   ~/.steroids/memory-state.json  — atomic 4-layer AgentMemory snapshot
//   ~/.steroids/memory.jsonl       — append-only cross-project log, one row per
//                                    memory with a `project` namespace
//   ~/.steroids/memory-graph.jsonl — knowledge graph (entities/relations/
//                                    observations), adapted from the official
//                                    MCP memory server (modelcontextprotocol/
//                                    servers, Apache-2.0/MIT): JSONL records,
//                                    searchNodes relation lookup, and rewrites
//                                    that preserve unreadable lines.
// Paths resolve at call time so tests can point HOME (or env overrides) at a
// temp dir. A missing file is empty memory, never invented rows.

export const MEMORY_LAYERS = ['working', 'episodic', 'semantic', 'procedural'];

const homeDir = (home) => home || process.env.HOME || '/home/TWIG';

export function globalMemoryPath(home) {
  return process.env.STEROIDS_GLOBAL_MEMORY || path.join(homeDir(home), '.steroids', 'memory.jsonl');
}

export function memoryStatePath(home) {
  return process.env.STEROIDS_MEMORY_STATE || path.join(homeDir(home), '.steroids', 'memory-state.json');
}

export function memoryGraphPath(home) {
  return process.env.STEROIDS_MEMORY_GRAPH || path.join(homeDir(home), '.steroids', 'memory-graph.jsonl');
}

/** Default project namespace: explicit env > basename of cwd (stable, no git dep). */
export function defaultProject(cwd = process.cwd()) {
  const explicit = String(process.env.STEROIDS_PROJECT || '').trim();
  if (explicit) return explicit;
  return path.basename(path.resolve(cwd || '.')) || 'default';
}

export function normalizeTags(tags) {
  if (Array.isArray(tags)) return [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))];
  if (typeof tags === 'string' && tags.trim()) {
    return [...new Set(tags.split(',').map((t) => t.trim()).filter(Boolean))];
  }
  return [];
}

/** Normalize one cross-project memory row; rejects empty content instead of faking it. */
export function normalizeGlobalMemoryRow(row, { project, now = new Date().toISOString() } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error('memory row must be an object');
  }
  const content = String(row.content ?? row.note ?? row.text ?? row.message ?? '').trim();
  if (!content) throw new Error('memory content is required');
  const namespace = row.project ?? row.namespace ?? project ?? defaultProject();
  const out = {
    id: row.id || uuidv4(),
    createdAt: row.createdAt || row.ts || now,
    project: String(namespace || 'default'),
    type: String(row.type || 'semantic'),
    content,
    tags: normalizeTags(row.tags),
    source: row.source || 'memory',
  };
  if (row.updatedAt) out.updatedAt = row.updatedAt;
  if (row.confidence !== undefined && row.confidence !== null && Number.isFinite(Number(row.confidence))) {
    out.confidence = Number(row.confidence);
  }
  if (row.accessCount !== undefined && Number.isFinite(Number(row.accessCount))) {
    out.accessCount = Math.max(0, Number(row.accessCount));
  }
  if (row.retrievalCount !== undefined && Number.isFinite(Number(row.retrievalCount))) {
    out.retrievalCount = Math.max(0, Number(row.retrievalCount));
  }
  if (row.lastAccessed) out.lastAccessed = String(row.lastAccessed);
  if (row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)) {
    out.metadata = { ...row.metadata };
  }
  if (Array.isArray(row.mergedFrom) && row.mergedFrom.length) {
    out.mergedFrom = [...new Set(row.mergedFrom.map(String).filter(Boolean))];
  }
  if (row.duplicatePenalty !== undefined && Number.isFinite(Number(row.duplicatePenalty))) {
    out.duplicatePenalty = Math.max(0, Number(row.duplicatePenalty));
  }
  if (row.importance !== undefined && row.importance !== null && Number.isFinite(Number(row.importance))) {
    out.importance = Number(row.importance);
  }
  if (row.duplicateCount !== undefined && Number.isFinite(Number(row.duplicateCount))) {
    out.duplicateCount = Math.max(0, Number(row.duplicateCount));
  }
  // Old rows without a stored score are normalized honestly from their fields.
  normalizeMemoryImportance(out, { now: now });
  return out;
}

// Read the JSONL log while keeping malformed/foreign lines so a rewrite can
// put them back verbatim (adapted from MCP memory server saveGraph honesty).
function readGlobalMemoryLedger(file) {
  if (!file) return { exists: false, rows: [], unreadable: [] };
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, rows: [], unreadable: [] };
    throw error;
  }
  const rows = [];
  const unreadable = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { unreadable.push(line); continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { unreadable.push(line); continue; }
    try {
      const fallbackProject = typeof parsed.project === 'string'
        ? parsed.project
        : (typeof parsed.namespace === 'string' ? parsed.namespace : 'default');
      const normalized = normalizeGlobalMemoryRow(parsed, { project: fallbackProject });
      rows.push({ ...parsed, ...normalized });
    } catch {
      unreadable.push(line);
    }
  }
  return { exists: true, rows, unreadable };
}

/** Read ~/.steroids/memory.jsonl tolerantly. Missing file => [] (never fake rows). */
export function readGlobalMemoryRows(file = globalMemoryPath()) {
  return readGlobalMemoryLedger(file).rows;
}

/** Append one entry to the cross-project memory log, stamped with a project namespace. */
export function appendGlobalMemory(entry, { home, file, cwd, project } = {}) {
  const target = file || globalMemoryPath(home);
  const row = normalizeGlobalMemoryRow(entry, {
    project: project ?? entry?.project ?? entry?.namespace ?? defaultProject(cwd),
  });
  mkdirSync(path.dirname(target), { recursive: true });
  appendFileSync(target, `${JSON.stringify(row)}\n`);
  return row;
}

function atomicWrite(file, body) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, file);
  return file;
}

function jaccardWords(a, b) {
  const wordsA = new Set(String(a ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 2));
  const wordsB = new Set(String(b ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 2));
  const intersection = [...wordsA].filter((x) => wordsB.has(x)).length;
  const union = wordsA.size + wordsB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * Consolidate the cross-project JSONL log, adapted from Mem0's add/update
 * decision (near-duplicate facts update the existing entry instead of piling
 * up): per project, merge rows whose content Jaccard > 0.9, keeping the newest
 * content/timestamp, max confidence and union of tags. Atomic rewrite; every
 * malformed/foreign line is written back verbatim so nothing is silently lost.
 */
export function consolidateGlobalMemory({ home, file, project, threshold = 0.9 } = {}) {
  const target = file || globalMemoryPath(home);
  const ledger = readGlobalMemoryLedger(target);
  if (!ledger.exists) {
    return { file: target, existed: false, before: 0, after: 0, merged: 0, preserved: ledger.unreadable.length };
  }
  const before = ledger.rows.length;
  const now = new Date().toISOString();
  const groups = new Map();
  for (const row of ledger.rows) {
    const key = row.project || 'default';
    if (project && key !== project) {
      // Untouched projects stay in place below.
      groups.set(`keep:${key}:${row.id || groups.size}`, [row]);
      continue;
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const kept = [];
  let merged = 0;
  for (const [key, rows] of groups) {
    if (key.startsWith('keep:')) { kept.push(...rows); continue; }
    const out = rows.map((row) => ({
      ...normalizeMemoryImportance({ ...row, tags: normalizeTags(row.tags) }),
    }));
    for (let i = 0; i < out.length; i += 1) {
      for (let j = i + 1; j < out.length; j += 1) {
        const a = out[i];
        const b = out[j];
        const sim = jaccardWords(a.content, b.content);
        const aTime = Date.parse(a.createdAt || '') || 0;
        const bTime = Date.parse(b.createdAt || '') || 0;
        const newest = bTime >= aTime ? b : a;
        const older = newest === b ? a : b;
        const decision = decideMemoryUpdate(String(newest.content ?? ''), [older]);
        // Merge literal near-duplicates and UPDATE decisions (detail added,
        // or a corrected/contradicting fact) instead of accumulating copies.
        if (sim <= threshold && decision.action !== 'UPDATE' && !(decision.action === 'DELETE' && decision.conflict)) continue;
        const summary = summarizeMergedMemory([a, b], {
          now,
          ...(decision.conflict ? { preferContent: newest.content } : {}),
        });
        const next = {
          ...older,
          ...newest,
          ...summary,
          id: older.id || newest.id,
          content: summary.content,
          createdAt: newest.createdAt || older.createdAt,
          updatedAt: now,
          tags: [...new Set([...(a.tags || []), ...(b.tags || [])])],
          mergedFrom: [...new Set([
            ...(older.mergedFrom || []), older.id, newest.id, ...(newest.mergedFrom || []),
          ].filter(Boolean))],
        };
        const confidence = Math.max(Number(a.confidence ?? 0), Number(b.confidence ?? 0)) || undefined;
        if (confidence === undefined) delete next.confidence;
        else next.confidence = confidence;
        out[i] = next;
        out.splice(j, 1);
        j -= 1;
        merged += 1;
      }
    }
    kept.push(...out);
  }
  if (merged === 0) {
    return { file: target, existed: true, before, after: before, merged: 0, preserved: ledger.unreadable.length };
  }
  const body = [
    ...kept.map((row) => JSON.stringify(row)),
    ...ledger.unreadable,
  ].join('\n') + '\n';
  atomicWrite(target, body);
  return { file: target, existed: true, before, after: kept.length, merged, preserved: ledger.unreadable.length };
}

export class AgentMemory {
  constructor() {
    this.working = {
      contextWindow: [],
      maxTokens: 8000,
    };
    this.episodic = {
      events: [],
    };
    this.semantic = {
      facts: [],
    };
    this.procedural = {
      workflows: [],
    };
  }

  // ---------- File-backed persistence (survives process restarts) ----------

  toJSON() {
    return {
      version: 1,
      working: this.working,
      episodic: this.episodic,
      semantic: this.semantic,
      procedural: this.procedural,
    };
  }

  /** Replace layers from parsed state; throws on malformed shape instead of guessing. */
  loadState(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('invalid memory state: expected an object');
    }
    const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
    const asArray = (value, name) => {
      if (value === undefined) return [];
      if (!Array.isArray(value)) throw new Error(`invalid memory state: ${name} must be an array`);
      return value;
    };
    const working = asObject(data.working);
    const episodic = asObject(data.episodic);
    const semantic = asObject(data.semantic);
    const procedural = asObject(data.procedural);
    this.working = {
      ...working,
      contextWindow: asArray(working.contextWindow, 'working.contextWindow'),
      maxTokens: Number(working.maxTokens) || 8000,
    };
    this.episodic = { ...episodic, events: asArray(episodic.events, 'episodic.events') };
    this.semantic = { ...semantic, facts: asArray(semantic.facts, 'semantic.facts') };
    for (const fact of this.semantic.facts) normalizeMemoryImportance(fact);
    this.procedural = { ...procedural, workflows: asArray(procedural.workflows, 'procedural.workflows') };
    return this;
  }

  static fromJSON(data) {
    return new AgentMemory().loadState(data);
  }

  /** Load a state file. Missing file => false (empty memory); corrupt file throws. */
  loadFromFile(file) {
    if (!file) throw new Error('memory state file path required');
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
    if (!raw.trim()) throw new Error(`corrupt memory state file ${file}: empty file`);
    let data;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      throw new Error(`corrupt memory state file ${file}: ${error.message}`);
    }
    this.loadState(data);
    return true;
  }

  /** Atomic save (write temp + rename) so a crash never leaves half a state file. */
  saveToFile(file) {
    if (!file) throw new Error('memory state file path required');
    atomicWrite(file, `${JSON.stringify(this.toJSON(), null, 2)}\n`);
    return file;
  }

  // Retrieval: selective, not full-context
  async retrieve(query, types = ['episodic', 'semantic', 'procedural']) {
    const results = { episodic: [], semantic: [], procedural: [] };

    if (types.includes('episodic')) {
      results.episodic = this.searchEpisodic(query);
    }
    if (types.includes('semantic')) {
      results.semantic = this.searchSemantic(query);
    }
    if (types.includes('procedural')) {
      results.procedural = this.searchProcedural(query);
    }

    return this.rankAndTruncate(results);
  }

  searchEpisodic(query) {
    const keywords = this.extractKeywords(query);
    return this.episodic.events
      .filter(e => keywords.some(k =>
        // Events recorded via record() carry top-level `content` (no
        // payload/metadata) — searching only those two fields made every
        // CLI-recorded fact unfindable.
        String(e.content ?? '').toLowerCase().includes(k) ||
        JSON.stringify(e.payload ?? {}).toLowerCase().includes(k) ||
        JSON.stringify(e.metadata ?? {}).toLowerCase().includes(k)
      ))
      .slice(-20); // Last 20 relevant events
  }

  searchSemantic(query) {
    const keywords = this.extractKeywords(query);
    return this.semantic.facts
      .filter(f => keywords.some(k => 
        String(f.content || '').toLowerCase().includes(k) ||
        (f.tags || []).some(t => String(t).toLowerCase().includes(k))
      ))
      .sort((a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0)
        || scoreMemoryImportance(b) - scoreMemoryImportance(a))
      .slice(0, 10);
  }

  searchProcedural(query) {
    const keywords = this.extractKeywords(query);
    return this.procedural.workflows
      .filter(w => keywords.some(k => 
        String(w.name || '').toLowerCase().includes(k) ||
        (w.steps || []).some(s => String(s?.action || '').toLowerCase().includes(k))
      ))
      .slice(0, 5);
  }

  extractKeywords(text) {
    return text.toLowerCase()
      .split(/[\s_\-.:()[\]{},]+/)
      .filter(w => w.length > 2)
      .slice(0, 15);
  }

  rankAndTruncate(results) {
    // Simple ranking: semantic > episodic > procedural for relevance
    // (importance is a weighted input for semantic facts).
    const all = [
      ...results.semantic.map((f) => {
        const importance = Number.isFinite(Number(f.importance))
          ? Math.max(0, Math.min(1, Number(f.importance)))
          : scoreMemoryImportance(f);
        return {
          ...f,
          layer: 'semantic',
          importance,
          score: (f.confidence || 0.8) * (0.6 + importance * 0.8),
        };
      }),
      ...results.episodic.map(e => ({ ...e, layer: 'episodic', score: 0.6 })),
      ...results.procedural.map(p => ({ ...p, layer: 'procedural', score: 0.5 })),
    ];

    // Sort by score descending
    all.sort((a, b) => b.score - a.score);

    // Truncate to token budget (rough estimate: 1 item ≈ 200 tokens)
    const maxItems = Math.floor(4000 / 200); // ~20 items for 4000 tokens
    return all.slice(0, maxItems);
  }

  // Async writes (never block agent response)
  async record(memory) {
    const known = ['episodic', 'semantic', 'procedural', 'working'];
    if (!known.includes(memory?.type)) {
      // Reporting 'accepted' for a write processWriteQueue drops loses data silently.
      return { status: 'rejected', reason: `unknown memory type: ${memory?.type}` };
    }
    // Fire-and-forget with queue
    this.writeQueue = this.writeQueue || [];
    this.writeQueue.push(memory);
    return { status: 'accepted' };
  }

  // Process write queue (call periodically)
  async processWriteQueue() {
    if (!this.writeQueue || this.writeQueue.length === 0) return;
    
    const queue = this.writeQueue;
    this.writeQueue = [];
    
    for (const memory of queue) {
      if (memory.type === 'episodic') {
        this.episodic.events.push({
          id: uuidv4(),
          timestamp: new Date().toISOString(),
          ...memory,
        });
      } else if (memory.type === 'semantic') {
        const fact = {
          id: uuidv4(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          confidence: 1,
          tags: [],
          accessCount: 0,
          ...memory,
        };
        normalizeMemoryImportance(fact, { recompute: true });
        this.semantic.facts.push(fact);
      } else if (memory.type === 'procedural') {
        this.procedural.workflows.push({
          id: uuidv4(),
          successCount: 0,
          failureCount: 0,
          ...memory,
        });
      } else if (memory.type === 'working') {
        this.working.contextWindow.push(memory.content ?? memory);
      }
    }
  }

  // Consolidation (background)
  async consolidate() {
    // Normalize old rows missing importance before ranking/deduping.
    for (const fact of this.semantic.facts) normalizeMemoryImportance(fact);

    // record() appends forever: collapse near-duplicate semantic facts first,
    // then extract patterns against the deduped set.
    this.mergeSimilarFacts();

    // Extract patterns from episodic → semantic
    const recentEvents = this.episodic.events.slice(-100);
    const patterns = this.extractPatterns(recentEvents);
    
    for (const pattern of patterns) {
      const decision = decideMemoryUpdate(pattern.content, this.semantic.facts);
      if (decision.action === 'ADD') {
        const fact = {
          id: uuidv4(),
          content: pattern.content,
          source: 'consolidation',
          confidence: pattern.confidence,
          tags: pattern.tags,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          accessCount: 0,
        };
        normalizeMemoryImportance(fact, { recompute: true });
        this.semantic.facts.push(fact);
      } else if (decision.action === 'UPDATE' && decision.targetId) {
        const target = this.semantic.facts.find((f) => f.id === decision.targetId);
        if (target) {
          const summary = summarizeMergedMemory([target, {
            content: pattern.content,
            confidence: pattern.confidence,
            tags: pattern.tags,
          }], { now: Date.now() });
          target.content = summary.content;
          target.tags = [...new Set([...(target.tags || []), ...(summary.tags || [])])];
          target.confidence = Math.max(Number(target.confidence) || 0, Number(pattern.confidence) || 0);
          target.updatedAt = new Date().toISOString();
          normalizeMemoryImportance(target, { recompute: true });
        }
      }
    }

    // Build procedural from repeated workflows
    await this.buildProceduralFromEpisodic();
  }

  extractPatterns(events) {
    // Simple pattern extraction: group by step type and outcome
    const groups = {};
    for (const event of events) {
      const key = `${event.type}:${event.step}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(event);
    }

    const patterns = [];
    for (const [key, group] of Object.entries(groups)) {
      if (group.length >= 3) { // At least 3 occurrences
        const successRate = group.filter(e => 
          e.type === 'step_complete' || (e.payload && e.payload.success)
        ).length / group.length;
        
        patterns.push({
          content: `Pattern: ${key} - ${group.length} occurrences, ${(successRate * 100).toFixed(0)}% success`,
          confidence: successRate,
          tags: ['pattern', key.split(':')[0]],
        });
      }
    }
    return patterns;
  }

  async buildProceduralFromEpisodic() {
    // Group by step sequences
    const sequences = this.extractSequences();
    
    for (const [seqKey, occurrences] of Object.entries(sequences)) {
      if (occurrences.length >= 3) {
        const workflowName = seqKey.replace(/_/g, ' ');
        const existing = this.procedural.workflows.find(w => w.name === workflowName);
        
        if (!existing) {
          const steps = seqKey.split('_').map(action => ({ action, expectedOutcome: 'success' }));
          this.procedural.workflows.push({
            id: uuidv4(),
            name: workflowName,
            steps,
            successCount: occurrences.length,
            failureCount: 0,
            lastRun: new Date().toISOString(),
          });
        } else {
          existing.successCount += occurrences.length;
          existing.lastRun = new Date().toISOString();
        }
      }
    }
  }

  extractSequences() {
    // Extract step sequences from episodic events
    const stepEvents = this.episodic.events.filter(e => e.type === 'step_start');
    const sequences = {};
    
    for (let i = 0; i < stepEvents.length - 1; i++) {
      const seq = [stepEvents[i].payload?.node, stepEvents[i + 1].payload?.node]
        .filter(Boolean)
        .join('_');
      if (seq) {
        if (!sequences[seq]) sequences[seq] = [];
        sequences[seq].push(stepEvents[i]);
      }
    }
    
    return sequences;
  }

  // Merge near-duplicate semantic facts (Jaccard > 0.9 on words) into one:
  // keep the most informative content, max confidence, union tags, recompute
  // importance. Mirrors MemoryConsolidation.mergeSimilarFacts so both paths
  // dedupe identically (mem0 update decision + LangMem-style summary).
  mergeSimilarFacts() {
    const facts = this.semantic.facts;
    let mergedCount = 0;
    const now = new Date().toISOString();

    for (let i = 0; i < facts.length; i++) {
      for (let j = i + 1; j < facts.length; j++) {
        const sim = this.similarity(String(facts[i].content ?? ''), String(facts[j].content ?? ''));
        const a = facts[i];
        const b = facts[j];
        const aTime = Date.parse(a.updatedAt || a.createdAt || '') || 0;
        const bTime = Date.parse(b.updatedAt || b.createdAt || '') || 0;
        const newest = bTime >= aTime ? b : a;
        const older = newest === b ? a : b;
        const decision = decideMemoryUpdate(String(newest.content ?? ''), [older]);
        // Merge literal near-duplicates and UPDATE decisions (detail added,
        // or a corrected/contradicting fact) instead of accumulating copies.
        if (sim <= 0.9 && decision.action !== 'UPDATE' && !(decision.action === 'DELETE' && decision.conflict)) continue;

        const summary = summarizeMergedMemory([a, b], {
          now,
          ...(decision.conflict ? { preferContent: String(newest.content ?? '') } : {}),
        });
        const next = { ...summary };
        if (a.id !== undefined) next.id = a.id;
        if (!Array.isArray(next.tags)) next.tags = [];
        facts[i] = next;
        facts.splice(j, 1);
        j--;
        mergedCount++;
      }
    }

    return mergedCount;
  }

  similarity(a, b) {
    // Simple Jaccard similarity on words
    const wordsA = new Set(a.toLowerCase().split(/\s+/));
    const wordsB = new Set(b.toLowerCase().split(/\s+/));
    const intersection = [...wordsA].filter(x => wordsB.has(x)).length;
    const union = wordsA.size + wordsB.size - intersection;
    return union > 0 ? intersection / union : 0;
  }

  // Get stats
  getStats() {
    return {
      working: { 
        tokens: this.working.contextWindow.length, 
        max: this.working.maxTokens 
      },
      episodic: { events: this.episodic.events.length },
      semantic: { facts: this.semantic.facts.length },
      procedural: { workflows: this.procedural.workflows.length },
    };
  }
}
// ========== A05: Letta-style memory blocks + visible MemFS layout ==========
//
// Each named block lives at <root>/blocks/<label>.md (plain value) with a
// <label>.json metadata sidecar (label, description, limit, read_only, ...)
// and is mirrored to <root>/memfs/<label>.md for inspection/editing. Reads
// reconcile external edits to either file (hash + mtime), enforce the char
// limit and refuse writes to read_only blocks. Adapted from Letta's memory
// blocks/MemFS layout (Apache-2.0), reimplemented with Node builtins.

export const MEMORY_BLOCK_DEFAULT_LIMIT = 2000;

const BLOCK_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function normalizeBlockLabel(label) {
  const value = String(label ?? '').trim();
  if (!BLOCK_LABEL_RE.test(value)) {
    throw new Error(`invalid memory block label: ${String(label ?? '')}`);
  }
  return value;
}

function charLength(value) {
  return [...String(value ?? '')].length;
}

function normalizeBlockLimit(limit) {
  if (limit === undefined || limit === null || limit === '') return MEMORY_BLOCK_DEFAULT_LIMIT;
  const num = Number(limit);
  if (!Number.isFinite(num) || num < 1) {
    throw new Error(`invalid memory block limit: ${String(limit)}`);
  }
  return Math.floor(num);
}

function sha256(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function statMtimeNs(file) {
  try {
    return statSync(file, { bigint: true }).mtimeNs;
  } catch {
    return null;
  }
}

function listMarkdownStems(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith('.md'))
      .map((name) => name.slice(0, -3))
      .filter((label) => BLOCK_LABEL_RE.test(label));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function blockView(meta) {
  const now = new Date().toISOString();
  const createdAt = meta.createdAt || meta.created_at || now;
  const updatedAt = meta.updatedAt || meta.updated_at || createdAt;
  return {
    label: meta.label,
    description: meta.description ?? '',
    value: meta.value ?? '',
    limit: meta.limit,
    readOnly: Boolean(meta.readOnly ?? meta.read_only ?? false),
    read_only: Boolean(meta.readOnly ?? meta.read_only ?? false),
    createdAt,
    updatedAt,
  };
}

export class MemoryBlocks {
  constructor(options = {}) {
    if (typeof options === 'string') options = { home: options };
    this.options = options;
    const rawFile = options.file ? path.resolve(String(options.file)) : null;
    let blocksDir = options.blocksDir || options.dir || null;
    if (!blocksDir && rawFile) {
      blocksDir = /\.(md|json)$/i.test(rawFile) ? path.dirname(rawFile) : rawFile;
    }
    if (!blocksDir) {
      blocksDir = process.env.STEROIDS_MEMORY_BLOCKS
        || path.join(homeDir(options.home), '.steroids', 'memory', 'blocks');
    }
    this.blocksDir = path.resolve(String(blocksDir));

    let memfsDir = options.memfsDir || null;
    if (!memfsDir && !rawFile && process.env.STEROIDS_MEMORY_MEMFS) {
      memfsDir = process.env.STEROIDS_MEMORY_MEMFS;
    }
    if (!memfsDir) {
      const base = path.basename(this.blocksDir);
      memfsDir = base === 'memory'
        ? path.join(this.blocksDir, 'memfs')
        : path.join(path.dirname(this.blocksDir), 'memfs');
    }
    this.memfsDir = path.resolve(String(memfsDir));
  }

  /** Paths for one label (usable for tests/inspection). */
  paths(label) {
    const safe = normalizeBlockLabel(label);
    return {
      block: path.join(this.blocksDir, `${safe}.md`),
      meta: path.join(this.blocksDir, `${safe}.json`),
      memfs: path.join(this.memfsDir, `${safe}.md`),
    };
  }

  blockPath(label) { return this.paths(label).block; }
  metaPath(label) { return this.paths(label).meta; }
  memfsPath(label) { return this.paths(label).memfs; }

  _readMeta(label, metaFile) {
    let raw;
    try {
      raw = readFileSync(metaFile, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`corrupt memory block metadata ${metaFile}: ${error.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`corrupt memory block metadata ${metaFile}: expected an object`);
    }
    return parsed;
  }

  _persist({ label, description, value, limit, readOnly, createdAt, updatedAt }) {
    const paths = this.paths(label);
    mkdirSync(this.blocksDir, { recursive: true });
    mkdirSync(this.memfsDir, { recursive: true });
    const meta = {
      label,
      description: description ?? '',
      limit,
      read_only: Boolean(readOnly),
      created_at: createdAt,
      updated_at: updatedAt,
      synced_sha256: sha256(value),
    };
    atomicWrite(paths.block, value);
    atomicWrite(paths.memfs, value);
    atomicWrite(paths.meta, `${JSON.stringify(meta, null, 2)}\n`);
    return blockView({ ...meta, readOnly: Boolean(readOnly), value });
  }

  _load(label) {
    const safe = normalizeBlockLabel(label);
    const paths = this.paths(safe);
    const storedMeta = this._readMeta(safe, paths.meta);
    let blockRaw = null;
    let memfsRaw = null;
    try { blockRaw = readFileSync(paths.block, 'utf8'); } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    try { memfsRaw = readFileSync(paths.memfs, 'utf8'); } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (blockRaw === null && memfsRaw === null && !storedMeta) {
      throw new Error(`memory block not found: ${safe}`);
    }

    const now = new Date().toISOString();
    const limit = normalizeBlockLimit(storedMeta?.limit);
    const readOnly = Boolean(storedMeta?.read_only ?? storedMeta?.readOnly ?? false);
    const description = String(storedMeta?.description ?? '');
    const createdAt = storedMeta?.created_at || storedMeta?.createdAt || now;
    let updatedAt = storedMeta?.updated_at || storedMeta?.updatedAt || createdAt;
    const syncedHash = storedMeta?.synced_sha256 || null;

    let value = blockRaw ?? memfsRaw ?? '';
    let reconcile = blockRaw === null || memfsRaw === null || !storedMeta;
    if (blockRaw !== null && memfsRaw !== null && blockRaw !== memfsRaw) {
      const blockHash = sha256(blockRaw);
      const memfsHash = sha256(memfsRaw);
      let chooseBlock;
      if (syncedHash && (blockHash === syncedHash) !== (memfsHash === syncedHash)) {
        // The file that no longer matches the last synced hash was edited.
        chooseBlock = blockHash !== syncedHash;
      } else {
        const blockNs = statMtimeNs(paths.block);
        const memfsNs = statMtimeNs(paths.memfs);
        chooseBlock = blockNs !== null && (memfsNs === null || blockNs > memfsNs);
      }
      value = chooseBlock ? blockRaw : memfsRaw;
      reconcile = true;
    } else if (blockRaw !== null && memfsRaw !== null && blockRaw === memfsRaw) {
      value = blockRaw;
    }

    const length = charLength(value);
    if (length > limit) {
      throw new Error(`memory block ${safe} exceeds limit: ${length} > ${limit} chars`);
    }

    if (reconcile) {
      updatedAt = now;
      this._persist({
        label: safe,
        description,
        value,
        limit,
        readOnly,
        createdAt,
        updatedAt,
      });
    }

    const block = blockView({
      label: safe,
      description,
      value,
      limit,
      readOnly,
      createdAt,
      updatedAt,
    });
    return { block, paths, limit, readOnly, description, createdAt, updatedAt };
  }

  create(input, options = {}) {
    const spec = typeof input === 'string'
      ? { ...options, label: input }
      : { ...input, ...options };
    const label = normalizeBlockLabel(spec.label);
    const limit = normalizeBlockLimit(spec.limit);
    const readOnly = Boolean(spec.read_only ?? spec.readOnly ?? false);
    const description = String(spec.description ?? '');
    const value = String(spec.value ?? spec.content ?? '');
    const length = charLength(value);
    if (length > limit) {
      throw new Error(`memory block ${label} exceeds limit: ${length} > ${limit} chars`);
    }
    const { block, meta, memfs } = this.paths(label);
    if (existsSync(block) || existsSync(meta) || existsSync(memfs)) {
      throw new Error(`memory block already exists: ${label}`);
    }
    const now = new Date().toISOString();
    return this._persist({
      label,
      description,
      value,
      limit,
      readOnly,
      createdAt: now,
      updatedAt: now,
    });
  }

  createBlock(input, options = {}) { return this.create(input, options); }

  read(label) {
    return this._load(label).block;
  }

  readBlock(label) { return this.read(label); }

  get(label) { return this.read(label); }

  exists(label) {
    try {
      const safe = normalizeBlockLabel(label);
      const paths = this.paths(safe);
      return existsSync(paths.block) || existsSync(paths.memfs) || existsSync(paths.meta);
    } catch {
      return false;
    }
  }

  append(label, text) {
    const loaded = this._load(label);
    const safe = loaded.block.label;
    if (loaded.readOnly) {
      throw new Error(`memory block ${safe} is read_only: append refused`);
    }
    const addition = String(text ?? '');
    const nextValue = `${loaded.block.value}${addition}`;
    const length = charLength(nextValue);
    if (length > loaded.limit) {
      throw new Error(`memory block ${safe} exceeds limit: ${length} > ${loaded.limit} chars`);
    }
    return this._persist({
      label: safe,
      description: loaded.description,
      value: nextValue,
      limit: loaded.limit,
      readOnly: loaded.readOnly,
      createdAt: loaded.createdAt,
      updatedAt: new Date().toISOString(),
    });
  }

  rewrite(label, value) {
    const loaded = this._load(label);
    const safe = loaded.block.label;
    if (loaded.readOnly) {
      throw new Error(`memory block ${safe} is read_only: rewrite refused`);
    }
    const nextValue = String(value ?? '');
    const length = charLength(nextValue);
    if (length > loaded.limit) {
      throw new Error(`memory block ${safe} exceeds limit: ${length} > ${loaded.limit} chars`);
    }
    return this._persist({
      label: safe,
      description: loaded.description,
      value: nextValue,
      limit: loaded.limit,
      readOnly: loaded.readOnly,
      createdAt: loaded.createdAt,
      updatedAt: new Date().toISOString(),
    });
  }

  write(label, value) { return this.rewrite(label, value); }
  update(label, value) { return this.rewrite(label, value); }
  rewriteBlock(label, value) { return this.rewrite(label, value); }
  appendBlock(label, text) { return this.append(label, text); }

  list() {
    const labels = new Set([
      ...listMarkdownStems(this.blocksDir),
      ...listMarkdownStems(this.memfsDir),
    ]);
    try {
      for (const name of readdirSync(this.blocksDir)) {
        if (name.toLowerCase().endsWith('.json')) {
          const label = name.slice(0, -5);
          if (BLOCK_LABEL_RE.test(label)) labels.add(label);
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return [...labels]
      .sort()
      .map((label) => this._load(label).block);
  }

  listBlocks() { return this.list(); }
}

export function createMemoryBlocks(options = {}) {
  return new MemoryBlocks(options);
}

// ========== Cross-project knowledge graph ==========
//
// Adapted from the official MCP memory server:
//   https://github.com/modelcontextprotocol/servers (src/memory/index.ts)
//   commit 27190e1, Apache-2.0 / MIT licensing transition.
// Reimplemented with Node stdlib only: JSONL records for entities and
// relations, searchNodes returning relations touching matched entities, and
// atomic rewrites that put unreadable lines back verbatim.

function normalizeObservations(observations) {
  if (!Array.isArray(observations)) return [];
  return [...new Set(observations.map((o) => String(o ?? '').trim()).filter(Boolean))];
}

function normalizeEntityRecord(row, { project, now = new Date().toISOString() } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const name = String(row.name ?? '').trim();
  if (!name) return null;
  const namespace = String(row.project ?? row.namespace ?? project ?? defaultProject());
  return {
    type: 'entity',
    name,
    entityType: String(row.entityType || row.entity_type || 'entity').trim() || 'entity',
    observations: normalizeObservations(row.observations),
    project: namespace || 'default',
    createdAt: row.createdAt || now,
    updatedAt: row.updatedAt || row.createdAt || now,
  };
}

function parseRelationTime(value) {
  if (value === undefined || value === null || value === '') return { empty: true };
  const parsed = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(parsed)) return { invalid: true };
  return { value: new Date(parsed).toISOString(), ms: parsed };
}

/**
 * Normalize one relation row. Temporal fields accept validAt/valid_at and
 * invalidAt/invalid_at; new rows default validAt=now (invalidAt=null).
 * Legacy rows read from disk without any timestamp are preserved with
 * validAt=null (treated as always valid) instead of inventing an expiry.
 */
export function normalizeRelationRecord(row, { project, now = new Date().toISOString(), preserveLegacy = false } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const from = String(row.from ?? '').trim();
  const to = String(row.to ?? '').trim();
  const relationType = String(row.relationType || row.relation_type || row.type_of || '').trim();
  if (!from || !to || !relationType) return null;
  const namespace = String(row.project ?? row.namespace ?? project ?? defaultProject());

  const rawValid = row.validAt ?? row.valid_at;
  const rawInvalid = row.invalidAt ?? row.invalid_at;
  let valid;
  if (rawValid !== undefined && rawValid !== null && rawValid !== '') {
    const parsed = parseRelationTime(rawValid);
    if (parsed.invalid) return null;
    valid = parsed.value;
  } else if (preserveLegacy) {
    if (row.createdAt) {
      const parsed = parseRelationTime(row.createdAt);
      valid = parsed.invalid || parsed.empty ? null : parsed.value;
    } else {
      valid = null;
    }
  } else {
    const parsed = parseRelationTime(now);
    valid = parsed.value;
  }

  let invalidAt = null;
  if (rawInvalid !== undefined && rawInvalid !== null && rawInvalid !== '') {
    const parsed = parseRelationTime(rawInvalid);
    if (parsed.invalid) return null;
    invalidAt = parsed.value;
  }

  return {
    type: 'relation',
    from,
    to,
    relationType,
    project: namespace || 'default',
    createdAt: row.createdAt || now,
    validAt: valid,
    invalidAt,
  };
}

function relationValidMs(relation) {
  if (!relation || relation.validAt === undefined || relation.validAt === null || relation.validAt === '') {
    return -Infinity;
  }
  const parsed = Date.parse(String(relation.validAt));
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function relationInvalidMs(relation) {
  if (!relation || relation.invalidAt === undefined || relation.invalidAt === null || relation.invalidAt === '') {
    return null;
  }
  const parsed = Date.parse(String(relation.invalidAt));
  return Number.isFinite(parsed) ? parsed : null;
}

function relationIsValidAt(relation, asOfMs) {
  if (relationValidMs(relation) > asOfMs) return false;
  const invalid = relationInvalidMs(relation);
  if (invalid !== null && invalid <= asOfMs) return false;
  return true;
}

function relationWindowsOverlap(a, b) {
  const aStart = relationValidMs(a);
  const bStart = relationValidMs(b);
  const aEnd = relationInvalidMs(a) ?? Infinity;
  const bEnd = relationInvalidMs(b) ?? Infinity;
  return aStart < bEnd && bStart < aEnd;
}

function resolveGraphAsOf(asOf, nowIso) {
  if (asOf === undefined) return Date.parse(nowIso);
  if (asOf === null) return Infinity;
  const parsed = typeof asOf === 'number' ? asOf : Date.parse(String(asOf));
  if (!Number.isFinite(parsed)) throw new Error(`invalid asOf timestamp: ${String(asOf)}`);
  return parsed;
}

function readGraphLedger(file, { now = new Date().toISOString() } = {}) {
  if (!file) return { exists: false, entities: [], relations: [], unreadable: [] };
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, entities: [], relations: [], unreadable: [] };
    throw error;
  }
  const entities = [];
  const relations = [];
  const unreadable = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { unreadable.push(line); continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { unreadable.push(line); continue; }
    if (parsed.type === 'entity') {
      const entity = normalizeEntityRecord(parsed, {
        project: typeof parsed.project === 'string' ? parsed.project : 'default',
        now,
      });
      if (entity) entities.push(entity); else unreadable.push(line);
    } else if (parsed.type === 'relation') {
      const relation = normalizeRelationRecord(parsed, {
        project: typeof parsed.project === 'string' ? parsed.project : 'default',
        now,
        preserveLegacy: true,
      });
      if (relation) relations.push(relation); else unreadable.push(line);
    } else {
      unreadable.push(line);
    }
  }
  return { exists: true, entities, relations, unreadable };
}

function writeGraphLedger(file, { entities, relations, unreadable }) {
  const lines = [
    ...entities.map((entity) => JSON.stringify({ type: 'entity', ...entity })),
    ...relations.map((relation) => JSON.stringify({ type: 'relation', ...relation })),
    ...(unreadable || []),
  ];
  atomicWrite(file, lines.length ? `${lines.join('\n')}\n` : '');
  return file;
}

const graphEntityKey = (entity) => `${entity.project || 'default'}::${entity.name}`;

export function readMemoryGraph({ home, file, project, asOf, includeInvalidated = false } = {}) {
  const target = file || memoryGraphPath(home);
  const now = new Date().toISOString();
  const ledger = readGraphLedger(target, { now });
  const asOfMs = resolveGraphAsOf(asOf, now);
  const entities = project ? ledger.entities.filter((e) => e.project === project) : ledger.entities;
  const relations = ledger.relations.filter((relation) => {
    if (project && relation.project !== project) return false;
    if (includeInvalidated) return true;
    return relationIsValidAt(relation, asOfMs);
  });
  return { file: target, exists: ledger.exists, entities, relations, unreadableLines: ledger.unreadable.length };
}

export function createMemoryGraphEntities(entities, { home, file, project, cwd } = {}) {
  const target = file || memoryGraphPath(home);
  const now = new Date().toISOString();
  const ledger = readGraphLedger(target, { now });
  const known = new Set(ledger.entities.map(graphEntityKey));
  const created = [];
  const skipped = [];
  for (const raw of Array.isArray(entities) ? entities : []) {
    const entity = normalizeEntityRecord(raw, {
      project: raw?.project ?? raw?.namespace ?? project ?? defaultProject(cwd),
      now,
    });
    if (!entity) { skipped.push({ name: String(raw?.name ?? ''), reason: 'invalid entity' }); continue; }
    const key = graphEntityKey(entity);
    if (known.has(key)) { skipped.push({ name: entity.name, reason: 'exists' }); continue; }
    known.add(key);
    ledger.entities.push(entity);
    created.push(entity);
  }
  if (created.length) writeGraphLedger(target, ledger);
  return { file: target, created, skipped };
}

export function addMemoryGraphObservations(observations, { home, file, project, cwd } = {}) {
  const target = file || memoryGraphPath(home);
  const now = new Date().toISOString();
  const ledger = readGraphLedger(target, { now });
  const results = [];
  const missing = [];
  let changed = false;
  for (const item of Array.isArray(observations) ? observations : []) {
    const name = String(item?.entityName ?? item?.name ?? '').trim();
    const contents = normalizeObservations(item?.contents);
    if (!name) { missing.push({ entityName: '', reason: 'entityName is required' }); continue; }
    let entity = ledger.entities.find((e) => e.name === name && (!project || e.project === project));
    if (!entity && !project) {
      const matches = ledger.entities.filter((e) => e.name === name);
      if (matches.length === 1) entity = matches[0];
    }
    if (!entity) { missing.push({ entityName: name, reason: 'not found' }); continue; }
    const existing = new Set(entity.observations);
    const added = [];
    for (const content of contents) {
      if (existing.has(content)) continue;
      existing.add(content);
      entity.observations.push(content);
      added.push(content);
    }
    if (added.length) {
      entity.updatedAt = now;
      changed = true;
    }
    results.push({ entityName: entity.name, project: entity.project, addedObservations: added });
  }
  if (changed) writeGraphLedger(target, ledger);
  return { file: target, results, missing };
}

export function createMemoryGraphRelations(relations, { home, file, project, cwd } = {}) {
  const target = file || memoryGraphPath(home);
  const now = new Date().toISOString();
  const ledger = readGraphLedger(target, { now });
  const created = [];
  const skipped = [];
  for (const raw of Array.isArray(relations) ? relations : []) {
    const relation = normalizeRelationRecord(raw, {
      project: raw?.project ?? raw?.namespace ?? project ?? defaultProject(cwd),
      now,
    });
    if (!relation) { skipped.push({ relation: raw, reason: 'from, to and relationType are required' }); continue; }
    // Time-aware duplicate detection: an active/overlapping edge is skipped,
    // while an expired/invalidated edge may be re-added as a new valid edge.
    const duplicate = ledger.relations.some((existing) => (
      existing.project === relation.project
      && existing.from === relation.from
      && existing.to === relation.to
      && existing.relationType === relation.relationType
      && relationWindowsOverlap(existing, relation)
    ));
    if (duplicate) {
      skipped.push({
        from: relation.from, to: relation.to, relationType: relation.relationType, reason: 'exists',
      });
      continue;
    }
    ledger.relations.push(relation);
    created.push(relation);
  }
  if (created.length) writeGraphLedger(target, ledger);
  return { file: target, created, skipped };
}

/**
 * Close one relation's validity window (set invalidAt) without deleting its
 * history. Non-matching/expired rows are reported honestly as 0 invalidated.
 */
export function invalidateMemoryGraphRelation(relation = {}, options = {}) {
  const spec = typeof relation === 'string'
    ? { ...options, from: relation }
    : { ...(relation && typeof relation === 'object' ? relation : {}), ...options };
  const from = String(spec.from ?? '').trim();
  const to = String(spec.to ?? '').trim();
  const relationType = String(spec.relationType || spec.relation_type || spec.type_of || '').trim();
  if (!from || !to || !relationType) {
    throw new Error('invalidateMemoryGraphRelation requires from, to and relationType');
  }
  const target = spec.file || memoryGraphPath(spec.home);
  const now = new Date().toISOString();
  const atRaw = spec.at ?? spec.invalid_at ?? spec.invalidAt ?? now;
  const parsedAt = parseRelationTime(atRaw);
  if (parsedAt.invalid || parsedAt.empty) {
    throw new Error(`invalid invalidAt timestamp: ${String(atRaw)}`);
  }
  const invalidIso = parsedAt.value;
  const ledger = readGraphLedger(target, { now });
  const updated = [];
  for (const rel of ledger.relations) {
    if (rel.from !== from || rel.to !== to || rel.relationType !== relationType) continue;
    if (spec.project !== undefined && rel.project !== String(spec.project)) continue;
    if (rel.invalidAt) continue;
    if (relationValidMs(rel) > parsedAt.ms) {
      throw new Error(`invalidAt ${invalidIso} precedes validAt ${rel.validAt}`);
    }
    rel.invalidAt = invalidIso;
    if (spec.reason !== undefined && spec.reason !== null && String(spec.reason).trim()) {
      rel.invalidReason = String(spec.reason).trim();
    }
    updated.push(rel);
  }
  if (updated.length) writeGraphLedger(target, ledger);
  return {
    file: target,
    invalidated: updated.length,
    matched: updated.length,
    updated: updated.length,
    relations: updated,
  };
}

/**
 * Return the full relation revision history (including invalidated/expired
 * edges) sorted by validAt/createdAt. Optional project/from/to/relationType
 * filters and asOf validity filter. Returns an array that also exposes
 * non-enumerable .relations (self), .file, .exists and .unreadableLines.
 */
export function relationHistory(filter = {}, options = {}) {
  const spec = {
    ...(filter && typeof filter === 'object' && !Array.isArray(filter) ? filter : {}),
    ...(options && typeof options === 'object' && !Array.isArray(options) ? options : {}),
  };
  const target = spec.file || memoryGraphPath(spec.home);
  const now = new Date().toISOString();
  const ledger = readGraphLedger(target, { now });
  let relations = ledger.relations;
  if (spec.project !== undefined) relations = relations.filter((r) => r.project === String(spec.project));
  if (spec.from !== undefined) relations = relations.filter((r) => r.from === String(spec.from));
  if (spec.to !== undefined) relations = relations.filter((r) => r.to === String(spec.to));
  if (spec.relationType !== undefined) {
    relations = relations.filter((r) => r.relationType === String(spec.relationType));
  }
  if (spec.asOf !== undefined) {
    const asOfMs = resolveGraphAsOf(spec.asOf, now);
    relations = relations.filter((relation) => relationIsValidAt(relation, asOfMs));
  }
  relations = [...relations].sort((a, b) => {
    const validDiff = relationValidMs(a) - relationValidMs(b);
    if (validDiff !== 0) return validDiff;
    return (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0);
  });
  Object.defineProperty(relations, 'file', { value: target, enumerable: false });
  Object.defineProperty(relations, 'exists', { value: ledger.exists, enumerable: false });
  Object.defineProperty(relations, 'unreadableLines', { value: ledger.unreadable.length, enumerable: false });
  Object.defineProperty(relations, 'relations', { value: relations, enumerable: false });
  return relations;
}

export function searchMemoryGraph(query, { home, file, project, limit = 20, asOf } = {}) {
  const target = file || memoryGraphPath(home);
  const now = new Date().toISOString();
  const asOfMs = resolveGraphAsOf(asOf, now);
  const ledger = readGraphLedger(target, { now });
  const needle = String(query ?? '').toLowerCase();
  const max = Math.max(1, Number(limit) || 20);
  const inScope = project ? ledger.entities.filter((e) => e.project === project) : ledger.entities;
  const matched = inScope
    .filter((entity) => !needle
      || entity.name.toLowerCase().includes(needle)
      || entity.entityType.toLowerCase().includes(needle)
      || entity.observations.some((o) => o.toLowerCase().includes(needle)))
    .slice(0, max);
  const keys = new Set(matched.map(graphEntityKey));
  const relations = ledger.relations.filter((relation) => {
    if (project && relation.project !== project) return false;
    if (!relationIsValidAt(relation, asOfMs)) return false;
    return keys.has(`${relation.project || 'default'}::${relation.from}`)
      || keys.has(`${relation.project || 'default'}::${relation.to}`);
  });
  return { file: target, entities: matched, relations };
}

export function openMemoryGraph(names, { home, file, project, asOf } = {}) {
  const target = file || memoryGraphPath(home);
  const now = new Date().toISOString();
  const asOfMs = resolveGraphAsOf(asOf, now);
  const ledger = readGraphLedger(target, { now });
  const wanted = new Set((Array.isArray(names) ? names : []).map(String));
  const entities = ledger.entities.filter((entity) => wanted.has(entity.name) && (!project || entity.project === project));
  const keys = new Set(entities.map(graphEntityKey));
  const relations = ledger.relations.filter((relation) => {
    if (project && relation.project !== project) return false;
    if (!relationIsValidAt(relation, asOfMs)) return false;
    return keys.has(`${relation.project || 'default'}::${relation.from}`)
      || keys.has(`${relation.project || 'default'}::${relation.to}`);
  });
  return { file: target, entities, relations };
}
