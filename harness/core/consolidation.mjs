/**
 * Memory Consolidation — Background pattern extraction and memory optimization
 * Clone from Mem0 + A-MEM: episodic→semantic, procedural learning, pruning
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';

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

      // Check if similar fact already exists
      const exists = this.memory.semantic.facts.some(f => 
        this.similarity(f.content, pattern.content) > 0.85
      );

      if (!exists) {
        this.memory.semantic.facts.push({
          id: uuidv4(),
          content: pattern.content,
          source: 'consolidation',
          confidence: pattern.confidence,
          tags: ['pattern', 'auto-extracted', ...pattern.tags],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          accessCount: 0,
        });
        added++;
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

  // Merge similar facts
  async mergeSimilarFacts() {
    const facts = this.memory.semantic.facts;
    let merged = 0;

    for (let i = 0; i < facts.length; i++) {
      for (let j = i + 1; j < facts.length; j++) {
        const sim = this.similarity(facts[i].content, facts[j].content);
        if (sim > 0.9) {
          // Merge j into i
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

  // Trim semantic facts to max limit
  trimSemanticFacts() {
    const maxFacts = this.maxFactsPerConsolidation * 10;
    if (this.memory.semantic.facts.length <= maxFacts) return;

    // Sort by: confidence (desc), access count (desc), recency (desc)
    this.memory.semantic.facts.sort((a, b) => {
      const scoreA = (a.confidence || 0) * 100 + (a.accessCount || 0) * 10 + 
        (Date.now() - new Date(a.updatedAt).getTime()) / (1000 * 60 * 60 * 24) * -0.1;
      const scoreB = (b.confidence || 0) * 100 + (b.accessCount || 0) * 10 + 
        (Date.now() - new Date(b.updatedAt).getTime()) / (1000 * 60 * 60 * 24) * -0.1;
      return scoreB - scoreA;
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
    const now = new Date().toISOString();
    for (const fact of this.memory.semantic.facts) {
      if (!fact.lastAccessed) {
        fact.lastAccessed = fact.createdAt;
      }
    }
  }

  // Record access to a fact (call when fact is retrieved)
  recordAccess(factId) {
    const fact = this.memory.semantic.facts.find(f => f.id === factId);
    if (fact) {
      fact.accessCount = (fact.accessCount || 0) + 1;
      fact.lastAccessed = new Date().toISOString();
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