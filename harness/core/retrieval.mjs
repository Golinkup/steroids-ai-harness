/**
 * Memory Retrieval — Selective, ranked retrieval across 4 memory layers
 * Clone from Mem0 + A-MEM: vector search, keyword search, hybrid retrieval
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';
import { scoreMemoryImportance } from './consolidation.mjs';

export class MemoryRetrieval {
  constructor(memory, options = {}) {
    this.memory = memory; // AgentMemory instance
    this.maxTokens = options.maxTokens || 4000;
    this.itemTokenEstimate = options.itemTokenEstimate || 200;
    this.embeddingFn = options.embeddingFn || null; // Optional embedding function
    this.cache = new Map();
    this.cacheTTL = options.cacheTTL || 60000; // 1 minute
  }

  // Main retrieval entry point
  async retrieve(query, options = {}) {
    const {
      types = ['semantic', 'episodic', 'procedural'],
      limit = 20,
      minScore = 0.3,
      useCache = true,
      rerank = true,
      maxTokens,
    } = options;
    const budgetTokens = Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0
      ? Number(maxTokens)
      : this.maxTokens;

    const cacheKey = `${query}:${JSON.stringify(options)}`;
    if (useCache && this.cache.has(cacheKey)) {
      const cached = this.cache.get(cacheKey);
      if (Date.now() - cached.timestamp < this.cacheTTL) {
        return cached.results;
      }
    }

    const results = {
      semantic: [],
      episodic: [],
      procedural: [],
      working: [],
    };

    // Parallel retrieval from each layer
    const promises = [];
    if (types.includes('semantic')) {
      promises.push(this.retrieveSemantic(query, limit * 2).then(r => { results.semantic = r; }));
    }
    if (types.includes('episodic')) {
      promises.push(this.retrieveEpisodic(query, limit * 2).then(r => { results.episodic = r; }));
    }
    if (types.includes('procedural')) {
      promises.push(this.retrieveProcedural(query, limit * 2).then(r => { results.procedural = r; }));
    }
    if (types.includes('working')) {
      promises.push(this.retrieveWorking(query, limit).then(r => { results.working = r; }));
    }

    await Promise.all(promises);

    // Merge and rank
    let merged = this.mergeAndRank(results, query);

    // Apply score threshold
    merged = merged.filter(r => r.score >= minScore);
    const candidates = merged.length;

    // Limit to token budget using the actual text size (4 chars ~ 1 token)
    // instead of a fixed item count, so callers can pass a real budget.
    const packed = this.packToBudget(merged, budgetTokens);
    merged = packed.items;

    // Rerank if requested
    if (rerank && this.embeddingFn) {
      merged = await this.rerankWithEmbeddings(query, merged);
    }

    const finalResults = {
      items: merged,
      total: merged.length,
      candidates,
      layers: {
        semantic: results.semantic.length,
        episodic: results.episodic.length,
        procedural: results.procedural.length,
        working: results.working.length,
      },
      query,
      timestamp: new Date().toISOString(),
      budget: {
        maxTokens: budgetTokens,
        usedTokens: packed.usedTokens,
        dropped: packed.dropped,
        estimated: true,
      },
    };

    if (useCache) {
      this.cache.set(cacheKey, { results: finalResults, timestamp: Date.now() });
    }

    return finalResults;
  }

  // Semantic memory: fact-based retrieval
  async retrieveSemantic(query, limit) {
    const keywords = this.extractKeywords(query);
    const facts = this.memory.semantic.facts || [];

    const scored = facts.map(fact => {
      let score = 0;
      const contentLower = fact.content.toLowerCase();
      const tagsLower = (fact.tags || []).map(t => t.toLowerCase());

      for (const kw of keywords) {
        if (contentLower.includes(kw)) score += 2;
        if (tagsLower.some(t => t.includes(kw))) score += 3;
      }

      // Boost by confidence and stored/computed importance (A04)
      const importance = Number.isFinite(Number(fact.importance))
        ? Math.max(0, Math.min(1, Number(fact.importance)))
        : scoreMemoryImportance(fact);
      score *= (fact.confidence || 0.5) * (0.6 + importance * 0.8);

      // Recency boost
      const age = Date.now() - new Date(fact.updatedAt || fact.createdAt).getTime();
      const days = age / (1000 * 60 * 60 * 24);
      if (days < 1) score *= 1.2;
      else if (days < 7) score *= 1.1;

      return { ...fact, layer: 'semantic', importance, score };
    });

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  // Episodic memory: event-based retrieval
  async retrieveEpisodic(query, limit) {
    const keywords = this.extractKeywords(query);
    const events = this.memory.episodic.events || [];

    const scored = events.map(event => {
      let score = 0;
      const payloadStr = JSON.stringify(event.payload ?? {}).toLowerCase();
      const metaStr = JSON.stringify(event.metadata ?? {}).toLowerCase();
      // record()-shaped events carry top-level `content` only — score it too.
      const contentStr = String(event.content ?? '').toLowerCase();

      for (const kw of keywords) {
        if (payloadStr.includes(kw)) score += 1.5;
        if (contentStr.includes(kw)) score += 1.5;
        if (metaStr.includes(kw)) score += 1;
      }

      // Boost by event type importance
      const typeWeights = {
        'step_complete': 1.5,
        'verification': 2,
        'gate': 2,
        'human_approval': 2,
        'step_failed': 1.5,
        'tool_call': 1,
        'tool_result': 1,
      };
      score *= typeWeights[event.type] || 1;

      // Recency is critical for episodic
      const age = Date.now() - new Date(event.timestamp).getTime();
      const hours = age / (1000 * 60 * 60);
      if (hours < 1) score *= 2;
      else if (hours < 24) score *= 1.5;
      else if (hours < 168) score *= 1.1; // 1 week

      return { ...event, layer: 'episodic', score };
    });

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  // Procedural memory: workflow-based retrieval
  async retrieveProcedural(query, limit) {
    const keywords = this.extractKeywords(query);
    const workflows = this.memory.procedural.workflows || [];

    const scored = workflows.map(workflow => {
      let score = 0;
      const nameLower = String(workflow.name || '').toLowerCase();
      const stepsStr = JSON.stringify(workflow.steps || []).toLowerCase();

      for (const kw of keywords) {
        if (nameLower.includes(kw)) score += 3;
        if (stepsStr.includes(kw)) score += 2;
      }

      // Boost by success rate
      const total = (workflow.successCount || 0) + (workflow.failureCount || 0);
      if (total > 0) {
        const successRate = workflow.successCount / total;
        score *= (0.5 + successRate); // 0.5 to 1.5
      }

      // Boost by recent use
      if (workflow.lastRun) {
        const age = Date.now() - new Date(workflow.lastRun).getTime();
        const days = age / (1000 * 60 * 60 * 24);
        if (days < 7) score *= 1.3;
      }

      return { ...workflow, layer: 'procedural', score };
    });

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  // Working memory: current context window
  async retrieveWorking(query, limit) {
    const keywords = this.extractKeywords(query);
    const window = this.memory.working.contextWindow || [];

    const scored = window.map((item, index) => {
      let score = 0;
      // contextWindow items are any[]: strings are legitimate entries, and
      // spreading one into an object would return per-character keys.
      const isPlainObject = item !== null && typeof item === 'object' && !Array.isArray(item);
      const str = (typeof item === 'string' ? item : JSON.stringify(item ?? '')).toLowerCase();

      for (const kw of keywords) {
        if (str.includes(kw)) score += 1;
      }

      // Recency: later items more relevant
      const recencyBoost = (index + 1) / window.length;
      score *= (0.5 + recencyBoost);

      const base = isPlainObject ? item : { content: item };
      return { ...base, layer: 'working', score, index };
    });

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  // Merge results from all layers with layer weights
  mergeAndRank(results, query) {
    const layerWeights = {
      semantic: 1.0,
      episodic: 0.8,
      procedural: 0.7,
      working: 0.6,
    };

    const all = [];
    for (const [layer, items] of Object.entries(results)) {
      const weight = layerWeights[layer] || 0.5;
      for (const item of items) {
        all.push({
          ...item,
          layer,
          finalScore: item.score * weight,
        });
      }
    }

    // Sort by final score
    all.sort((a, b) => b.finalScore - a.finalScore);
    return all;
  }

  /** Approximate token cost of one memory item (4 chars ~ 1 token). */
  estimateTokens(item) {
    const text = typeof item === 'string'
      ? item
      : (item && item.content !== undefined && item.content !== null ? String(item.content) : this.getItemText(item));
    return Math.max(1, Math.ceil(String(text ?? '').length / 4));
  }

  /**
   * M5: pack ranked items into a token budget using their real text size.
   * Items that do not fit are dropped (reported in `dropped`) rather than
   * letting a long item blow the budget. Order is preserved.
   */
  packToBudget(items = [], maxTokens = this.maxTokens) {
    const limit = Math.max(0, Number(maxTokens) || 0);
    const kept = [];
    let usedTokens = 0;
    for (const item of items) {
      const tokens = this.estimateTokens(item);
      if (usedTokens + tokens > limit) continue;
      kept.push(item);
      usedTokens += tokens;
    }
    return { items: kept, usedTokens, dropped: items.length - kept.length };
  }

  // Truncate to token budget (backwards-compatible wrapper around packToBudget)
  truncateToTokenBudget(items, maxTokens = this.maxTokens) {
    return this.packToBudget(items, maxTokens).items;
  }

  /** M5: retrieve and pack to an explicit token budget in one call. */
  async retrieveBudgeted(query, options = {}) {
    const maxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0
      ? Number(options.maxTokens)
      : this.maxTokens;
    return this.retrieve(query, { ...options, maxTokens });
  }

  // Rerank using embeddings (if available)
  async rerankWithEmbeddings(query, items) {
    if (!this.embeddingFn || items.length === 0) return items;

    try {
      const queryEmbedding = await this.embeddingFn(query);
      const itemEmbeddings = await Promise.all(
        items.map(item => this.embeddingFn(this.getItemText(item)))
      );

      const scored = items.map((item, i) => ({
        ...item,
        embeddingScore: this.cosineSimilarity(queryEmbedding, itemEmbeddings[i]),
      }));

      // Blend with existing score
      for (const item of scored) {
        item.finalScore = item.finalScore * 0.7 + item.embeddingScore * 0.3 * 100;
      }

      scored.sort((a, b) => b.finalScore - a.finalScore);
      return scored;
    } catch (error) {
      // Fall back to keyword scores
      return items;
    }
  }

  getItemText(item) {
    if (item.content) return item.content;
    if (item.payload) return JSON.stringify(item.payload);
    if (item.steps) return JSON.stringify(item.steps);
    return JSON.stringify(item);
  }

  cosineSimilarity(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    return (normA && normB) ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
  }

  extractKeywords(text) {
    return text.toLowerCase()
      .split(/[\s_\-.:()[\]{},]+/)
      .filter(w => w.length > 2)
      .slice(0, 15);
  }

  // Clear cache
  clearCache() {
    this.cache.clear();
  }

  // Get retrieval stats
  getStats() {
    return {
      cacheSize: this.cache.size,
      cacheTTL: this.cacheTTL,
      maxTokens: this.maxTokens,
      itemTokenEstimate: this.itemTokenEstimate,
      hasEmbeddings: !!this.embeddingFn,
    };
  }
}

// Factory for creating retrieval with default config
export function createRetrieval(memory, options = {}) {
  return new MemoryRetrieval(memory, options);
}

function matchesGoldExpected(item, expected) {
  const id = String(item?.id ?? '').toLowerCase();
  const hay = [
    id,
    item?.content ?? '',
    item?.name ?? '',
    JSON.stringify(item?.payload ?? {}),
    JSON.stringify(item?.steps ?? []),
  ].join(' ').toLowerCase();
  if (Array.isArray(expected)) return expected.every((exp) => matchesGoldExpected(item, exp));
  const needle = String(expected ?? '').trim().toLowerCase();
  if (!needle) return false;
  return id === needle || hay.includes(needle);
}

/**
 * M6: score a retrieval gold set of { query, expected, topK?, types? } pairs.
 * `expected` is a substring/id (or array of them, all required) that must
 * appear in the top-K returned items. Returns per-case ranks plus the overall
 * pass rate; an empty gold set scores null (never a fabricated 1.0).
 */
export async function scoreRetrievalGold(retrieval, gold = [], options = {}) {
  const results = [];
  const defaultTopK = Math.max(1, Number(options.topK) || 3);
  for (const entry of Array.isArray(gold) ? gold : []) {
    const query = String(entry?.query ?? '');
    const expected = entry?.expected;
    const topK = Math.max(1, Number(entry?.topK) || defaultTopK);
    const retrieveOptions = {
      minScore: 0,
      ...entry?.options,
      limit: Math.max(topK * 2, Number(entry?.options?.limit) || 0),
      useCache: false,
    };
    if (entry?.types) retrieveOptions.types = entry.types;
    const res = await retrieval.retrieve(query, retrieveOptions);
    const items = (res.items || []).slice(0, topK);
    const passed = Array.isArray(expected)
      ? expected.length > 0 && expected.every((exp) => items.some((item) => matchesGoldExpected(item, exp)))
      : items.some((item) => matchesGoldExpected(item, expected));
    const firstMatch = expected === undefined
      ? -1
      : Array.isArray(expected)
        ? Math.min(...expected.map((exp) => items.findIndex((item) => matchesGoldExpected(item, exp))))
        : items.findIndex((item) => matchesGoldExpected(item, expected));
    results.push({
      name: entry?.name ?? null,
      query,
      expected: expected ?? null,
      passed,
      rank: firstMatch,
      top: items.map((item) => ({
        id: item.id ?? null,
        layer: item.layer ?? null,
        content: item.content ?? item.name ?? '',
        score: item.finalScore ?? item.score ?? 0,
      })),
    });
  }
  const total = results.length;
  const passedCount = results.filter((r) => r.passed).length;
  return {
    total,
    passed: passedCount,
    failed: total - passedCount,
    score: total ? passedCount / total : null,
    results,
  };
}