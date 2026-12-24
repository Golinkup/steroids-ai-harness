/**
 * Memory Consolidation — Background pattern extraction and memory optimization
 * Clone from Mem0 + A-MEM: episodic→semantic, procedural learning, pruning
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';

// ---------- A04: importance scoring, update decisions, summarization ----------
//
// Adapted concepts from Mem0's ADD/UPDATE/DELETE/NOOP memory-manager decision
// and LangMem's summarize-on-merge behavior, reimplemented deterministically
// with word/token heuristics (Node stdlib only, no embeddings).

const IMPORTANT_MEMORY_TAGS = new Set([
  'important', 'critical', 'pinned', 'key', 'decision', 'security',
  'production', 'durable', 'canonical', 'required',
]);

const DECISION_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'has', 'have', 'had', 'not', 'but', 'you', 'your', 'its', 'our', 'their',
  'then', 'than', 'into', 'onto', 'over', 'under', 'about', 'after', 'before',
  'when', 'where', 'which', 'who', 'will', 'would', 'should', 'could', 'can',
  'may', 'might', 'must', 'also', 'just', 'very', 'really', 'some', 'any',
  'all', 'each', 'every', 'both', 'more', 'most', 'less', 'least', 'such',
  'only', 'own', 'same', 'too', 'so', 'if', 'or', 'as', 'at', 'by', 'in',
  'of', 'on', 'to', 'is', 'it', 'be', 'do', 'does', 'did', 'a', 'an',
]);

const PREDICATE_LEMMAS = new Map([
  ['uses', 'use'], ['use', 'use'],
  ['runs', 'run'], ['run', 'run'],
  ['requires', 'require'], ['require', 'require'],
  ['needs', 'need'], ['need', 'need'],
  ['likes', 'like'], ['like', 'like'],
  ['prefers', 'prefer'], ['prefer', 'prefer'],
  ['owns', 'own'], ['own', 'own'],
  ['has', 'have'], ['have', 'have'],
  ['is', 'be'], ['are', 'be'], ['was', 'be'], ['were', 'be'], ['be', 'be'],
  ['supports', 'support'], ['support', 'support'],
  ['serves', 'serve'], ['serve', 'serve'],
  ['stores', 'store'], ['store', 'store'],
  ['selects', 'select'], ['select', 'select'],
  ['chooses', 'choose'], ['choose', 'choose'],
  ['depends on', 'depend'], ['depends', 'depend'], ['depend on', 'depend'], ['depend', 'depend'],
  ['connects to', 'connect'], ['connects', 'connect'], ['connect to', 'connect'], ['connect', 'connect'],
  ['reports to', 'report'], ['reports', 'report'], ['report to', 'report'], ['report', 'report'],
  ['talks to', 'talk'], ['talks', 'talk'], ['talk to', 'talk'], ['talk', 'talk'],
]);

const PREDICATE_PATTERN = [
  'depends on', 'depend on', 'connects to', 'connect to', 'reports to', 'report to',
  'talks to', 'talk to', 'uses', 'use', 'runs', 'run', 'requires', 'require',
  'needs', 'need', 'likes', 'like', 'prefers', 'prefer', 'owns', 'own',
  'supports', 'support', 'serves', 'serve', 'stores', 'store', 'selects',
  'select', 'chooses', 'choose', 'depends', 'depend', 'connects', 'connect',
  'reports', 'report', 'talks', 'talk', 'has', 'have', 'is', 'are', 'was', 'were',
].sort((a, b) => b.length - a.length)
  .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

const NEGATION_PREFIX = '(?:does not|doesn\'t|do not|don\'t|did not|didn\'t|never|no longer|not)';
const PREDICATE_RE = new RegExp(
  `^(.+?)\\s+(?:(${NEGATION_PREFIX})\\s+)?(${PREDICATE_PATTERN})(?:\\s+(${NEGATION_PREFIX})\\s+|\\s+)(.+)$`,
  'i',
);

function clampUnit(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

function timestampMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveNowMs(now) {
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  const parsed = timestampMs(now);
  return parsed === null ? Date.now() : parsed;
}

function normalizeMemoryTags(tags) {
  if (Array.isArray(tags)) {
    return [...new Set(tags.map((tag) => String(tag).trim()).filter(Boolean))];
  }
  if (typeof tags === 'string' && tags.trim()) {
    return [...new Set(tags.split(',').map((tag) => tag.trim()).filter(Boolean))];
  }
  return [];
}

/**
 * Deterministic 0..1 importance score from recency, access/retrieval count,
 * explicit importance (or confidence fallback), tag boosts and a duplicate
 * penalty. Missing timestamps are neutral (0.5), never silently maximized.
 */
export function scoreMemoryImportance(entry, options = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 0;
  const nowMs = resolveNowMs(options.now);
  const explicit = entry.importance !== undefined && entry.importance !== null
    && Number.isFinite(Number(entry.importance))
    ? clampUnit(entry.importance)
    : null;
  const confidence = entry.confidence !== undefined && entry.confidence !== null
    && Number.isFinite(Number(entry.confidence))
    ? clampUnit(entry.confidence)
    : 0.5;
  const baseValue = explicit !== null ? explicit : confidence;

  const stamp = timestampMs(
    entry.updatedAt ?? entry.lastAccessed ?? entry.createdAt ?? entry.timestamp ?? entry.ts,
  );
  const ageDays = stamp === null ? null : Math.max(0, (nowMs - stamp) / 86400000);
  const recency = ageDays === null ? 0.5 : 1 / (1 + ageDays / 30);

  const rawAccess = entry.accessCount ?? entry.retrievalCount ?? 0;
  const accessCount = Number.isFinite(Number(rawAccess)) ? Math.max(0, Number(rawAccess)) : 0;
  const access = Math.min(1, accessCount / 5);

  const tags = normalizeMemoryTags(entry.tags);
  const importantCount = tags.filter((tag) => IMPORTANT_MEMORY_TAGS.has(tag.toLowerCase())).length;
  const tagScore = Math.min(
    1,
    (tags.length ? 0.25 : 0) + importantCount * 0.35 + Math.max(0, tags.length - 1) * 0.05,
  );

  let duplicatePenalty = 0;
  if (options.duplicatePenalty !== undefined && Number.isFinite(Number(options.duplicatePenalty))) {
    duplicatePenalty = Math.max(0, Number(options.duplicatePenalty));
  } else if (entry.duplicatePenalty !== undefined && Number.isFinite(Number(entry.duplicatePenalty))) {
    duplicatePenalty = Math.max(0, Number(entry.duplicatePenalty));
  } else if (Number.isFinite(Number(entry.duplicateCount)) && Number(entry.duplicateCount) > 0) {
    duplicatePenalty = Math.min(0.5, Number(entry.duplicateCount) * 0.1);
  }
  duplicatePenalty = Math.min(1, duplicatePenalty);

  const score = 0.45 * baseValue + 0.25 * recency + 0.15 * access + 0.15 * tagScore
    - duplicatePenalty;
  return clampUnit(score);
}

/** Normalize one memory entry's stored importance in place; returns the entry. */
export function normalizeMemoryImportance(entry, options = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const existing = entry.importance;
  const hasValid = existing !== undefined && existing !== null
    && Number.isFinite(Number(existing))
    && Number(existing) >= 0 && Number(existing) <= 1;
  if (!hasValid || options.recompute === true) {
    entry.importance = scoreMemoryImportance(entry, options);
  } else {
    entry.importance = clampUnit(existing);
  }
  return entry;
}

function decisionTokens(text) {
  const tokens = String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) || [];
  return tokens.filter((token) => token.length > 2 && !DECISION_STOPWORDS.has(token));
}

function tokenSetJaccard(setA, setB) {
  if (!setA.size && !setB.size) return 0;
  let intersection = 0;
  for (const token of setA) if (setB.has(token)) intersection += 1;
  return intersection / (setA.size + setB.size - intersection);
}

function tokenSets(text) {
  const tokens = decisionTokens(text);
  return {
    tokens,
    set: new Set(tokens),
    unique: new Set(tokens).size,
    count: tokens.length,
    chars: String(text ?? '').trim().length,
  };
}

function parsePredicateStatement(text) {
  const normalized = String(text ?? '').trim().replace(/\s+/g, ' ');
  if (!normalized) return null;
  const match = normalized.match(PREDICATE_RE);
  if (!match) return null;
  const subject = match[1].trim().toLowerCase();
  const negated = Boolean(match[2] || match[4]);
  const rawPredicate = match[3].trim().toLowerCase();
  const predicate = PREDICATE_LEMMAS.get(rawPredicate) || rawPredicate;
  const value = match[5].trim().toLowerCase();
  if (!subject || !predicate || !value) return null;
  return { subject, predicate, value, negated };
}

function detectPredicateConflict(newText, oldText) {
  const newPred = parsePredicateStatement(newText);
  const oldPred = parsePredicateStatement(oldText);
  if (!newPred || !oldPred) return null;
  if (newPred.subject !== oldPred.subject) return null;
  if (newPred.predicate !== oldPred.predicate) return null;

  const newValueTokens = new Set(decisionTokens(newPred.value));
  const oldValueTokens = new Set(decisionTokens(oldPred.value));
  if (!newValueTokens.size && !oldValueTokens.size) {
    // Short values like "on"/"off" still compare by raw text.
    if (newPred.value === oldPred.value) return null;
  }
  let overlap = 0;
  for (const token of newValueTokens) if (oldValueTokens.has(token)) overlap += 1;
  const sameValue = newPred.value === oldPred.value
    || (overlap > 0 && tokenSetJaccard(newValueTokens, oldValueTokens) >= 0.999);

  if (newPred.negated !== oldPred.negated) {
    if (sameValue || overlap > 0) {
      return {
        action: 'DELETE',
        reason: `contradiction: ${oldPred.predicate} ${oldPred.value} vs negated ${newPred.value}`,
      };
    }
    return {
      action: 'UPDATE',
      reason: `contradiction: ${oldPred.predicate} ${oldPred.value} vs ${newPred.value}`,
    };
  }
  if (!sameValue && overlap === 0) {
    return {
      action: 'UPDATE',
      reason: `contradiction: ${oldPred.predicate} ${oldPred.value} vs ${newPred.value}`,
    };
  }
  return null;
}

function informativeScore(content) {
  const info = tokenSets(content);
  return { unique: info.unique, count: info.count, chars: info.chars };
}

function isMoreInformative(a, b) {
  if (a.unique !== b.unique) return a.unique > b.unique;
  if (a.count !== b.count) return a.count > b.count;
  return a.chars > b.chars;
}

/**
 * Mem0-style extraction/update decision. Returns
 * { action: 'ADD'|'UPDATE'|'DELETE'|'NOOP', targetId, reason, ... } using
 * deterministic token similarity and simple predicate contradiction detection.
 */
export function decideMemoryUpdate(newContent, existingMemories = [], options = {}) {
  const newText = String(newContent ?? '').trim();
  const base = {
    action: 'NOOP',
    targetId: null,
    targetIndex: -1,
    reason: 'empty content',
    similarity: 0,
    conflict: false,
    content: newText,
  };
  if (!newText) return base;

  const rawList = Array.isArray(existingMemories)
    ? existingMemories
    : (existingMemories ? [existingMemories] : []);
  const list = [];
  rawList.forEach((entry, index) => {
    if (typeof entry === 'string') {
      const content = entry.trim();
      if (content) list.push({ id: null, content, index, raw: entry });
      return;
    }
    if (!entry || typeof entry !== 'object') return;
    const content = String(entry.content ?? entry.memory ?? entry.text ?? entry.note ?? '').trim();
    if (!content) return;
    list.push({ id: entry.id ?? null, content, index, raw: entry });
  });
  if (!list.length) {
    return {
      ...base,
      action: 'ADD',
      reason: 'no existing memories to compare',
      content: newText,
    };
  }

  const nearThreshold = Number.isFinite(Number(options.nearDuplicateThreshold))
    ? Number(options.nearDuplicateThreshold)
    : (Number.isFinite(Number(options.similarityThreshold))
      ? Number(options.similarityThreshold)
      : 0.8);

  const newSet = new Set(decisionTokens(newText));
  let bestNear = null;
  let bestConflict = null;
  for (const entry of list) {
    const sim = tokenSetJaccard(newSet, new Set(decisionTokens(entry.content)));
    const conflict = detectPredicateConflict(newText, entry.content);
    if (conflict) {
      if (!bestConflict || sim > bestConflict.similarity) {
        bestConflict = { ...conflict, entry, similarity: sim };
      }
      continue;
    }
    if (sim >= nearThreshold && (!bestNear || sim > bestNear.similarity)) {
      bestNear = { entry, similarity: sim };
    }
  }

  if (bestConflict) {
    const target = bestConflict.entry;
    return {
      action: bestConflict.action,
      targetId: target.id,
      targetIndex: target.index,
      reason: bestConflict.reason,
      similarity: Number(bestConflict.similarity.toFixed(4)),
      conflict: true,
      content: newText,
    };
  }

  if (bestNear) {
    const target = bestNear.entry;
    const newInfo = informativeScore(newText);
    const oldInfo = informativeScore(target.content);
    if (isMoreInformative(newInfo, oldInfo)) {
      return {
        action: 'UPDATE',
        targetId: target.id,
        targetIndex: target.index,
        reason: 'near-duplicate adds detail',
        similarity: Number(bestNear.similarity.toFixed(4)),
        conflict: false,
        content: newText,
      };
    }
    return {
      action: 'NOOP',
      targetId: target.id,
      targetIndex: target.index,
      reason: 'already present (near-duplicate)',
      similarity: Number(bestNear.similarity.toFixed(4)),
      conflict: false,
      content: target.content,
    };
  }

  let bestSimilarity = 0;
  for (const entry of list) {
    const sim = tokenSetJaccard(newSet, new Set(decisionTokens(entry.content)));
    if (sim > bestSimilarity) bestSimilarity = sim;
  }
  return {
    action: 'ADD',
    targetId: null,
    targetIndex: -1,
    reason: 'new information',
    similarity: Number(bestSimilarity.toFixed(4)),
    conflict: false,
    content: newText,
  };
}

/**
 * LangMem-style summarize-on-merge: keeps the most informative content
 * (token count, unique tokens, length; newest wins ties), merges tags,
 * metadata, mergedFrom provenance, max confidence/access and recomputes
 * importance for the merged memory.
 */
export function summarizeMergedMemory(entries, options = {}) {
  const list = (Array.isArray(entries) ? entries : (entries ? [entries] : []))
    .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry));
  if (!list.length) return {};

  const nowMs = resolveNowMs(options.now);
  const nowIso = new Date(nowMs).toISOString();
  const timeOf = (entry) => timestampMs(entry.updatedAt ?? entry.createdAt ?? entry.timestamp ?? entry.ts);

  let newest = list[0];
  let newestTime = timeOf(newest) ?? -Infinity;
  list.forEach((entry, index) => {
    const stamp = timeOf(entry) ?? -Infinity;
    if (stamp > newestTime || (stamp === newestTime && index > list.indexOf(newest))) {
      newest = entry;
      newestTime = stamp;
    }
  });

  let chosenContent;
  if (options.preferContent !== undefined && options.preferContent !== null) {
    chosenContent = String(options.preferContent);
  } else {
    let best = String(list[0].content ?? list[0].memory ?? list[0].text ?? '');
    let bestScore = informativeScore(best);
    for (let i = 1; i < list.length; i += 1) {
      const content = String(list[i].content ?? list[i].memory ?? list[i].text ?? '');
      const score = informativeScore(content);
      if (isMoreInformative(score, bestScore)) {
        best = content;
        bestScore = score;
      }
    }
    chosenContent = best;
  }

  const tags = [...new Set(list.flatMap((entry) => normalizeMemoryTags(entry.tags)))];
  const confidences = list
    .map((entry) => Number(entry.confidence))
    .filter((value) => Number.isFinite(value));
  const maxConfidence = confidences.length ? Math.max(...confidences) : undefined;
  const accessValues = list
    .map((entry) => entry.accessCount ?? entry.retrievalCount)
    .filter((value) => Number.isFinite(Number(value)))
    .map(Number);
  const accessTotal = accessValues.length
    ? accessValues.reduce((sum, value) => sum + Math.max(0, value), 0)
    : undefined;
  const retrievalValues = list
    .map((entry) => entry.retrievalCount)
    .filter((value) => Number.isFinite(Number(value)))
    .map(Number);
  const retrievalTotal = retrievalValues.length
    ? retrievalValues.reduce((sum, value) => sum + Math.max(0, value), 0)
    : undefined;
  const lastAccessed = list
    .map((entry) => entry.lastAccessed)
    .filter((value) => typeof value === 'string' && value.trim())
    .sort()
    .at(-1);

  const metadata = {};
  let hasMetadata = false;
  for (const entry of list) {
    if (entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata)) {
      Object.assign(metadata, entry.metadata);
      hasMetadata = true;
    }
  }

  const mergedFrom = [];
  for (const entry of list) {
    if (Array.isArray(entry.mergedFrom)) mergedFrom.push(...entry.mergedFrom.map(String));
    if (entry.id !== undefined && entry.id !== null && String(entry.id).trim()) {
      mergedFrom.push(String(entry.id));
    }
  }

  const candidate = { ...newest };
  delete candidate.importance;
  candidate.content = chosenContent;
  candidate.tags = tags;
  candidate.updatedAt = nowIso;
  if (maxConfidence !== undefined) candidate.confidence = maxConfidence;
  if (accessTotal !== undefined) candidate.accessCount = accessTotal;
  if (retrievalTotal !== undefined) candidate.retrievalCount = retrievalTotal;
  if (lastAccessed) candidate.lastAccessed = lastAccessed;
  if (hasMetadata) candidate.metadata = metadata;
  candidate.mergedFrom = [...new Set(mergedFrom)];

  const individualScores = list.map((entry) => scoreMemoryImportance(entry, { now: nowMs }));
  const mergedScore = scoreMemoryImportance(candidate, {
    now: nowMs,
    ...(options.duplicatePenalty !== undefined ? { duplicatePenalty: options.duplicatePenalty } : {}),
  });
  candidate.importance = clampUnit(Math.max(mergedScore, ...individualScores));
  if (options.id !== undefined) candidate.id = options.id;
  return candidate;
}

// Backwards/clarity alias: summarize a set of memory entries into one.
export const summarizeMemories = summarizeMergedMemory;

export class MemoryConsolidation {
  constructor(memory, options = {}) {
    this.memory = memory; // AgentMemory instance
    this.minPatternOccurrences = options.minPatternOccurrences || 3;
    this.minConfidence = options.minConfidence || 0.7;
    this.maxFactsPerConsolidation = options.maxFactsPerConsolidation || 50;
    this.maxWorkflowsPerConsolidation = options.maxWorkflowsPerConsolidation || 20;
    this.pruneThreshold = options.pruneThreshold || 0.3; // Confidence below this gets pruned
    this.lastConsolidation = null;
    this.consolidationCount = 0;
  }

  // Main consolidation entry point
  async consolidate(options = {}) {
    const {
      extractPatterns = true,
      buildProcedural = true,
      pruneLowConfidence = true,
      mergeSimilar = true,
      updateAccessTimes = true,
    } = options;

    const results = {
      patternsExtracted: 0,
      factsAdded: 0,
      workflowsBuilt: 0,
      workflowsUpdated: 0,
      factsPruned: 0,
      factsMerged: 0,
      startedAt: new Date().toISOString(),
    };

    for (const fact of this.memory.semantic.facts) normalizeMemoryImportance(fact);

    if (extractPatterns) {
      results.patternsExtracted = await this.extractAndStorePatterns();
    }

    if (buildProcedural) {
      const procedural = await this.buildProceduralWorkflows();
      results.workflowsBuilt = procedural.created;
      results.workflowsUpdated = procedural.updated;
    }

    if (pruneLowConfidence) {
      results.factsPruned = this.pruneLowConfidenceFacts();
    }

    if (mergeSimilar) {
      results.factsMerged = await this.mergeSimilarFacts();
    }

    if (updateAccessTimes) {
      this.updateAccessTimes();
    }

    this.lastConsolidation = new Date().toISOString();
    this.consolidationCount++;
    results.completedAt = new Date().toISOString();

    return results;
  }

  // Extract patterns from recent episodic events
  async extractAndStorePatterns() {
    const recentEvents = this.memory.episodic.events.slice(-500);
    if (recentEvents.length < this.minPatternOccurrences) return 0;

    const patterns = this.extractPatterns(recentEvents);
    let added = 0;

    for (const pattern of patterns) {
      if (pattern.confidence < this.minConfidence) continue;

      // Mem0-style decision against existing facts: near-duplicates update or
      // noop instead of piling up new rows; genuinely new patterns ADD.
      const decision = decideMemoryUpdate(pattern.content, this.memory.semantic.facts);
      if (decision.action === 'ADD') {
        const fact = {
          id: uuidv4(),
          content: pattern.content,
          source: 'consolidation',
          confidence: pattern.confidence,
          tags: ['pattern', 'auto-extracted', ...pattern.tags],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          accessCount: 0,
        };
        normalizeMemoryImportance(fact, { recompute: true });
        this.memory.semantic.facts.push(fact);
        added++;
      } else if (decision.action === 'UPDATE' && decision.targetId) {
        const existing = this.memory.semantic.facts.find((f) => f.id === decision.targetId);
        if (existing) {
          const merged = summarizeMergedMemory([existing, {
            content: pattern.content,
            confidence: pattern.confidence,
            tags: ['pattern', 'auto-extracted', ...pattern.tags],
          }], { now: Date.now() });
          const { id: _id, ...updates } = merged;
          existing.content = updates.content;
          existing.tags = [...new Set([...(existing.tags || []), ...(updates.tags || [])])];
          existing.confidence = Math.max(existing.confidence || 0, pattern.confidence);
          existing.updatedAt = new Date().toISOString();
          normalizeMemoryImportance(existing, { recompute: true });
        }
      }
    }

    // Trim if too many facts
    if (this.memory.semantic.facts.length > this.maxFactsPerConsolidation * 10) {
      this.trimSemanticFacts();
    }

    return added;
  }

  extractPatterns(events) {
    const patterns = [];
    const groups = {};

    // Group by type and step
    for (const event of events) {
      const key = `${event.type}:${event.step || 'unknown'}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(event);
    }

    for (const [key, group] of Object.entries(groups)) {
      if (group.length < this.minPatternOccurrences) continue;

      // Calculate success rate
      const successCount = group.filter(e => 
        e.type === 'step_complete' || 
        (e.payload && e.payload.success === true) ||
        (e.payload && e.payload.verdict === 'pass')
      ).length;
      const successRate = successCount / group.length;

      // Extract common payload elements
      const commonPayload = this.extractCommonPayload(group);
      const commonMetadata = this.extractCommonMetadata(group);

      patterns.push({
        content: `Pattern: ${key} - ${group.length} occurrences, ${(successRate * 100).toFixed(0)}% success. ${JSON.stringify(commonPayload)}`,
        confidence: successRate,
        tags: ['pattern', key.split(':')[0], ...Object.keys(commonPayload).slice(0, 3)],
        metadata: {
          key,
          occurrences: group.length,
          successRate,
          commonPayload,
          commonMetadata,
        },
      });
    }

    // Also extract tool usage patterns
    const toolPatterns = this.extractToolPatterns(events);
    patterns.push(...toolPatterns);

    // Extract error patterns
    const errorPatterns = this.extractErrorPatterns(events);
    patterns.push(...errorPatterns);

    return patterns;
  }

  extractCommonPayload(events) {
    if (!events.length) return {};
    const first = events[0].payload || {};
    const common = {};
    
    for (const key of Object.keys(first)) {
      const values = events.map(e => e.payload?.[key]).filter(v => v !== undefined);
      const unique = [...new Set(values.map(v => JSON.stringify(v)))];
      if (unique.length === 1) {
        common[key] = values[0];
      }
    }
    return common;
  }

  extractCommonMetadata(events) {
    if (!events.length) return {};
    const first = events[0].metadata || {};
    const common = {};
    
    for (const key of Object.keys(first)) {
      const values = events.map(e => e.metadata?.[key]).filter(v => v !== undefined);
      const unique = [...new Set(values.map(v => JSON.stringify(v)))];
      if (unique.length === 1) {
        common[key] = values[0];
      }
    }
    return common;
  }

  extractToolPatterns(events) {
    const patterns = [];
    const toolEvents = events.filter(e => e.type === 'tool_call' || e.type === 'tool_result');
    
    if (toolEvents.length < this.minPatternOccurrences) return patterns;

    // Group by tool name
    const byTool = {};
    for (const event of toolEvents) {
      const toolName = event.payload?.tool || event.payload?.name || 'unknown';
      if (!byTool[toolName]) byTool[toolName] = [];
      byTool[toolName].push(event);
    }

    for (const [toolName, group] of Object.entries(byTool)) {
      if (group.length < this.minPatternOccurrences) continue;

      const results = group.filter(e => e.type === 'tool_result');
      const successCount = results.filter(e => e.payload?.success !== false).length;
      // Success is only observable on results; dividing by every call+result
      // capped confidence below minConfidence, so tool patterns were never stored.
      const successRate = results.length ? successCount / results.length : 0;

      patterns.push({
        content: `Tool pattern: ${toolName} used ${group.length} times, ${(successRate * 100).toFixed(0)}% success`,
        confidence: Math.min(0.9, successRate * 0.8), // Slightly lower confidence for tool patterns
        tags: ['tool-pattern', toolName],
        metadata: { toolName, occurrences: group.length, successRate },
      });
    }

    return patterns;
  }

  extractErrorPatterns(events) {
    const patterns = [];
    const errorEvents = events.filter(e => e.type === 'step_failed' || e.payload?.error);
    
    if (errorEvents.length < 2) return patterns;

    // Group by error type
    const byError = {};
    for (const event of errorEvents) {
      const errorMsg = event.payload?.error?.message || event.payload?.error || 'unknown';
      const errorType = this.classifyError(errorMsg);
      if (!byError[errorType]) byError[errorType] = [];
      byError[errorType].push(event);
    }

    for (const [errorType, group] of Object.entries(byError)) {
      if (group.length < 2) continue;

      patterns.push({
        content: `Error pattern: ${errorType} occurred ${group.length} times`,
        confidence: Math.min(0.9, 0.5 + group.length * 0.1),
        tags: ['error-pattern', errorType],
        metadata: { errorType, occurrences: group.length, examples: group.slice(0, 3).map(e => e.payload?.error) },
      });
    }

    return patterns;
  }

  classifyError(msg) {
    const str = String(msg).toLowerCase();
    if (str.includes('timeout') || str.includes('timed out')) return 'timeout';
    if (str.includes('connection') || str.includes('econnrefused')) return 'connection';
    if (str.includes('permission') || str.includes('eacces')) return 'permission';
    if (str.includes('not found') || str.includes('enoent')) return 'not-found';
    if (str.includes('syntax') || str.includes('parse')) return 'syntax';
    if (str.includes('type') || str.includes('typescript')) return 'type';
    if (str.includes('memory') || str.includes('oom')) return 'memory';
    return 'other';
  }

  // Build procedural workflows from repeated sequences
  async buildProceduralWorkflows() {
    const sequences = this.extractSequences();
    let created = 0, updated = 0;

    for (const [seqKey, occurrences] of Object.entries(sequences)) {
      if (occurrences.length < this.minPatternOccurrences) continue;

      const workflowName = this.formatWorkflowName(seqKey);
      const existing = this.memory.procedural.workflows.find(w => w.name === workflowName);

      if (!existing) {
        const steps = this.buildStepsFromSequence(seqKey, occurrences);
        this.memory.procedural.workflows.push({
          id: uuidv4(),
          name: workflowName,
          steps,
          successCount: occurrences.length,
          failureCount: 0,
          lastRun: new Date().toISOString(),
          source: 'consolidation',
          tags: ['auto-learned'],
        });
        created++;
      } else {
        // extractSequences reads the whole log each run: recompute instead of
        // adding, or identical evidence inflates successCount on every pass.
        existing.successCount = occurrences.length;
        existing.lastRun = new Date().toISOString();
        updated++;
      }
    }

    // Trim if too many workflows
    if (this.memory.procedural.workflows.length > this.maxWorkflowsPerConsolidation * 5) {
      this.trimProceduralWorkflows();
    }

    return { created, updated };
  }

  extractSequences() {
    const sequences = {};
    const stepEvents = this.memory.episodic.events
      .filter(e => e.type === 'step_start' || e.type === 'step_complete')
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    // Extract n-grams (sequences of 2-5 steps)
    for (let n = 2; n <= 5; n++) {
      for (let i = 0; i <= stepEvents.length - n; i++) {
        const seq = stepEvents.slice(i, i + n)
          .map(e => e.payload?.node || e.payload?.action || e.type)
          .filter(Boolean)
          .join(' -> ');
        
        if (seq) {
          if (!sequences[seq]) sequences[seq] = [];
          sequences[seq].push(stepEvents[i]);
        }
      }
    }

    return sequences;
  }

  formatWorkflowName(seqKey) {
    return seqKey
      .replace(/ -> /g, '_')
      .replace(/[^a-zA-Z0-9_]/g, '')
      .substring(0, 80);
  }

  buildStepsFromSequence(seqKey, occurrences) {
    const steps = seqKey.split(' -> ').map((action, i) => ({
      order: i + 1,
      action: action.trim(),
      expectedOutcome: 'success',
      // Learn common arguments from occurrences
      commonArgs: this.extractCommonArgs(occurrences, i),
    }));
    return steps;
  }

  extractCommonArgs(occurrences, stepIndex) {
    // Would extract common arguments from the occurrences at this step position
    return {};
  }

  // Prune low-confidence semantic facts
  pruneLowConfidenceFacts() {
    const initialCount = this.memory.semantic.facts.length;
    
    this.memory.semantic.facts = this.memory.semantic.facts.filter(fact => {
      // Keep high confidence
      if (fact.confidence >= this.pruneThreshold) return true;
      
      // Keep recently accessed
      const lastAccess = fact.lastAccessed ? new Date(fact.lastAccessed).getTime() : 0;
      const daysSinceAccess = (Date.now() - lastAccess) / (1000 * 60 * 60 * 24);
      if (daysSinceAccess < 7) return true;
      
      // Keep manually created (not from consolidation)
      if (fact.source !== 'consolidation') return true;
      
      return false;
    });

    return initialCount - this.memory.semantic.facts.length;
  }

  // Merge similar facts (Jaccard > 0.9) or contradictions discovered by the
  // update decision. Keeps the most informative content, max confidence,
  // union tags/metadata and recomputed importance (LangMem-style summary).
  async mergeSimilarFacts() {
    const facts = this.memory.semantic.facts;
    let mergedCount = 0;
    const now = new Date().toISOString();

    for (let i = 0; i < facts.length; i++) {
      for (let j = i + 1; j < facts.length; j++) {
        const sim = this.similarity(facts[i].content, facts[j].content);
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

  // Trim semantic facts to max limit
  trimSemanticFacts() {
    const maxFacts = this.maxFactsPerConsolidation * 10;
    if (this.memory.semantic.facts.length <= maxFacts) return;

    // Sort by importance desc, then confidence/access/recency (honest tie-breaks)
    const now = Date.now();
    this.memory.semantic.facts.sort((a, b) => {
      const scoreA = scoreMemoryImportance(a, { now });
      const scoreB = scoreMemoryImportance(b, { now });
      if (scoreA !== scoreB) return scoreB - scoreA;
      const confA = Number(a.confidence) || 0;
      const confB = Number(b.confidence) || 0;
      if (confA !== confB) return confB - confA;
      return (Number(b.accessCount) || 0) - (Number(a.accessCount) || 0);
    });

    this.memory.semantic.facts = this.memory.semantic.facts.slice(0, maxFacts);
  }

  // Trim procedural workflows
  trimProceduralWorkflows() {
    const maxWorkflows = this.maxWorkflowsPerConsolidation * 5;
    if (this.memory.procedural.workflows.length <= maxWorkflows) return;

    this.memory.procedural.workflows.sort((a, b) => {
      const scoreA = (a.successCount || 0) * 10 - (a.failureCount || 0) * 5 + 
        (a.lastRun ? (Date.now() - new Date(a.lastRun).getTime()) / (1000 * 60 * 60 * 24) * -0.1 : 0);
      const scoreB = (b.successCount || 0) * 10 - (b.failureCount || 0) * 5 + 
        (b.lastRun ? (Date.now() - new Date(b.lastRun).getTime()) / (1000 * 60 * 60 * 24) * -0.1 : 0);
      return scoreB - scoreA;
    });

    this.memory.procedural.workflows = this.memory.procedural.workflows.slice(0, maxWorkflows);
  }

  // Update access times for facts
  updateAccessTimes() {
    for (const fact of this.memory.semantic.facts) {
      if (!fact.lastAccessed) {
        fact.lastAccessed = fact.createdAt || new Date().toISOString();
      }
      normalizeMemoryImportance(fact);
    }
  }

  // Record access to a fact (call when fact is retrieved)
  recordAccess(factId) {
    const fact = this.memory.semantic.facts.find(f => f.id === factId);
    if (fact) {
      fact.accessCount = (fact.accessCount || 0) + 1;
      fact.lastAccessed = new Date().toISOString();
      normalizeMemoryImportance(fact, { recompute: true });
    }
  }

  // Similarity calculation (Jaccard on words)
  similarity(a, b) {
    const wordsA = new Set(a.toLowerCase().split(/\s+/).filter(w => w.length > 2));
    const wordsB = new Set(b.toLowerCase().split(/\s+/).filter(w => w.length > 2));
    const intersection = [...wordsA].filter(x => wordsB.has(x)).length;
    const union = wordsA.size + wordsB.size - intersection;
    return union > 0 ? intersection / union : 0;
  }

  // Get consolidation stats
  getStats() {
    return {
      lastConsolidation: this.lastConsolidation,
      consolidationCount: this.consolidationCount,
      semanticFacts: this.memory.semantic.facts.length,
      proceduralWorkflows: this.memory.procedural.workflows.length,
      episodicEvents: this.memory.episodic.events.length,
      config: {
        minPatternOccurrences: this.minPatternOccurrences,
        minConfidence: this.minConfidence,
        pruneThreshold: this.pruneThreshold,
      },
    };
  }
}

// Factory
export function createConsolidation(memory, options = {}) {
  return new MemoryConsolidation(memory, options);
}