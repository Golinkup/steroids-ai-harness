/**
 * Multi-Layer Memory — Working + Episodic + Semantic + Procedural
 * Clone from Mem0 + A-MEM + MongoDB: selective retrieval, async writes, consolidation
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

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
    const out = rows.map((row) => ({ ...row, tags: normalizeTags(row.tags) }));
    for (let i = 0; i < out.length; i += 1) {
      for (let j = i + 1; j < out.length; j += 1) {
        if (jaccardWords(out[i].content, out[j].content) <= threshold) continue;
        const a = out[i];
        const b = out[j];
        const aTime = Date.parse(a.createdAt || '') || 0;
        const bTime = Date.parse(b.createdAt || '') || 0;
        const newest = bTime >= aTime ? b : a;
        const older = newest === b ? a : b;
        out[i] = {
          ...older,
          ...newest,
          id: older.id || newest.id,
          content: newest.content,
          createdAt: newest.createdAt,
          updatedAt: now,
          confidence: Math.max(Number(a.confidence ?? 0), Number(b.confidence ?? 0)) || undefined,
          tags: [...new Set([...(a.tags || []), ...(b.tags || [])])],
          mergedFrom: [...new Set([...(older.mergedFrom || []), older.id, newest.id, ...(newest.mergedFrom || [])].filter(Boolean))],
        };
        if (out[i].confidence === undefined) delete out[i].confidence;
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
      .sort((a, b) => (b.confidence || 0) - (a.confidence || 0))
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
    const all = [
      ...results.semantic.map(f => ({ ...f, layer: 'semantic', score: f.confidence || 0.8 })),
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
        this.semantic.facts.push({
          id: uuidv4(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          confidence: 1,
          tags: [],
          ...memory,
        });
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
    // record() appends forever: collapse near-duplicate semantic facts first,
    // then extract patterns against the deduped set.
    this.mergeSimilarFacts();

    // Extract patterns from episodic → semantic
    const recentEvents = this.episodic.events.slice(-100);
    const patterns = this.extractPatterns(recentEvents);
    
    for (const pattern of patterns) {
      // Check if similar fact exists
      const exists = this.semantic.facts.some(f => 
        this.similarity(f.content, pattern.content) > 0.8
      );
      if (!exists) {
        this.semantic.facts.push({
          id: uuidv4(),
          content: pattern.content,
          source: 'consolidation',
          confidence: pattern.confidence,
          tags: pattern.tags,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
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
  // keep max confidence, union the tags, refresh updatedAt. Mirrors
  // MemoryConsolidation.mergeSimilarFacts so both paths dedupe identically.
  mergeSimilarFacts() {
    const facts = this.semantic.facts;
    let merged = 0;

    for (let i = 0; i < facts.length; i++) {
      for (let j = i + 1; j < facts.length; j++) {
        const sim = this.similarity(String(facts[i].content ?? ''), String(facts[j].content ?? ''));
        if (sim > 0.9) {
          facts[i].confidence = Math.max(facts[i].confidence || 0, facts[j].confidence || 0);
          facts[i].tags = [...new Set([...(facts[i].tags || []), ...(facts[j].tags || [])])];
          facts[i].updatedAt = new Date().toISOString();

          // Remove j
          facts.splice(j, 1);
          j--;
          merged++;
        }
      }
    }

    return merged;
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

function normalizeRelationRecord(row, { project, now = new Date().toISOString() } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const from = String(row.from ?? '').trim();
  const to = String(row.to ?? '').trim();
  const relationType = String(row.relationType || row.relation_type || row.type_of || '').trim();
  if (!from || !to || !relationType) return null;
  const namespace = String(row.project ?? row.namespace ?? project ?? defaultProject());
  return {
    type: 'relation',
    from,
    to,
    relationType,
    project: namespace || 'default',
    createdAt: row.createdAt || now,
  };
}

function readGraphLedger(file) {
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
      const entity = normalizeEntityRecord(parsed, { project: typeof parsed.project === 'string' ? parsed.project : 'default' });
      if (entity) entities.push(entity); else unreadable.push(line);
    } else if (parsed.type === 'relation') {
      const relation = normalizeRelationRecord(parsed, { project: typeof parsed.project === 'string' ? parsed.project : 'default' });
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

export function readMemoryGraph({ home, file, project } = {}) {
  const target = file || memoryGraphPath(home);
  const ledger = readGraphLedger(target);
  const entities = project ? ledger.entities.filter((e) => e.project === project) : ledger.entities;
  const relations = project ? ledger.relations.filter((r) => r.project === project) : ledger.relations;
  return { file: target, exists: ledger.exists, entities, relations, unreadableLines: ledger.unreadable.length };
}

export function createMemoryGraphEntities(entities, { home, file, project, cwd } = {}) {
  const target = file || memoryGraphPath(home);
  const ledger = readGraphLedger(target);
  const now = new Date().toISOString();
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
  const ledger = readGraphLedger(target);
  const now = new Date().toISOString();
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
  const ledger = readGraphLedger(target);
  const now = new Date().toISOString();
  const known = new Set(ledger.relations.map((r) => `${r.project || 'default'}::${r.from}::${r.to}::${r.relationType}`));
  const created = [];
  const skipped = [];
  for (const raw of Array.isArray(relations) ? relations : []) {
    const relation = normalizeRelationRecord(raw, {
      project: raw?.project ?? raw?.namespace ?? project ?? defaultProject(cwd),
      now,
    });
    if (!relation) { skipped.push({ relation: raw, reason: 'from, to and relationType are required' }); continue; }
    const key = `${relation.project}::${relation.from}::${relation.to}::${relation.relationType}`;
    if (known.has(key)) { skipped.push({ from: relation.from, to: relation.to, relationType: relation.relationType, reason: 'exists' }); continue; }
    known.add(key);
    ledger.relations.push(relation);
    created.push(relation);
  }
  if (created.length) writeGraphLedger(target, ledger);
  return { file: target, created, skipped };
}

export function searchMemoryGraph(query, { home, file, project, limit = 20 } = {}) {
  const target = file || memoryGraphPath(home);
  const ledger = readGraphLedger(target);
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
    return keys.has(`${relation.project || 'default'}::${relation.from}`)
      || keys.has(`${relation.project || 'default'}::${relation.to}`);
  });
  return { file: target, entities: matched, relations };
}

export function openMemoryGraph(names, { home, file, project } = {}) {
  const target = file || memoryGraphPath(home);
  const ledger = readGraphLedger(target);
  const wanted = new Set((Array.isArray(names) ? names : []).map(String));
  const entities = ledger.entities.filter((entity) => wanted.has(entity.name) && (!project || entity.project === project));
  const keys = new Set(entities.map(graphEntityKey));
  const relations = ledger.relations.filter((relation) => {
    if (project && relation.project !== project) return false;
    return keys.has(`${relation.project || 'default'}::${relation.from}`)
      || keys.has(`${relation.project || 'default'}::${relation.to}`);
  });
  return { file: target, entities, relations };
}
