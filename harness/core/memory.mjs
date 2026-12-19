/**
 * Multi-Layer Memory — Working + Episodic + Semantic + Procedural
 * Clone from Mem0 + A-MEM + MongoDB: selective retrieval, async writes, consolidation
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';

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