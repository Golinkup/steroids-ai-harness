/**
 * Graph Engine — LangGraph-style state machine orchestration
 * Clone from LangGraph: explicit nodes, edges, checkpoints, human-in-loop
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInitialState, validateState, migrateState } from './state-schema.mjs';
import { CheckpointStore } from './checkpoint.mjs';
import { describeCheckFailure, runNodeChecks, summarizeCheckReport } from './graph-checks.mjs';
import { normalizeHumanAnswer, readQuestionAnswer, writeQuestionFile, markQuestionResolved } from './human-in-loop.mjs';
import { estimatePlan, estimatePlanBudget, formatPlanEstimate, nodeTimeoutMs } from './graph-plan.mjs';

export { estimatePlan, estimatePlanBudget, formatPlanEstimate };

const DEFAULT_HUMAN_OPTIONS = [
  { label: 'Approve', value: 'approve', recommended: true },
  { label: 'Reject', value: 'reject' },
  { label: 'Skip', value: 'skip' },
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Merge nested partial updates without dropping sibling fields. The old
// one-level merge made a node returning {memory:{working:{contextWindow}}}
// erase working.maxTokens.
function deepMerge(base, update) {
  const out = { ...base };
  for (const [key, value] of Object.entries(update)) {
    out[key] = isPlainObject(value) && isPlainObject(base?.[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Each attempt runs against an isolated copy so a failing node/check can never
// leave half-advanced plan state behind (G1 refuses to advance on DONE_FAIL).
function cloneState(state) {
  if (typeof structuredClone === 'function') {
    try { return structuredClone(state); } catch { /* fall through to JSON */ }
  }
  return JSON.parse(JSON.stringify(state));
}

/**
 * Normalize per-node retry policy (G3). Accepts:
 *   retry: 3                                  (total attempts)
 *   retry: { attempts, backoffMs, factor, maxBackoffMs, fallback }
 *   retry: { maxRetries: 2, backoff_ms: 50, fallbackNode: 'recover' }
 *   retry: { retry_delay_ms: 10, max_retries: 1 }
 * `fallback` is either a registered node name or a function.
 */
export function normalizeRetryPolicy(raw) {
  const base = {
    attempts: 1,
    backoffMs: 0,
    factor: 2,
    maxBackoffMs: 60000,
    fallback: null,
    configured: false,
  };
  if (raw === undefined || raw === null || raw === false) return base;
  if (raw === true) return { ...base, attempts: 3, configured: true };
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { ...base, attempts: Math.min(50, Math.max(1, Math.trunc(raw))), configured: true };
  }
  if (typeof raw === 'string') {
    return raw.trim() ? { ...base, fallback: raw, configured: true } : base;
  }
  if (!isPlainObject(raw)) return base;

  let attempts;
  if (raw.attempts !== undefined) attempts = Number(raw.attempts);
  else if (raw.maxAttempts !== undefined) attempts = Number(raw.maxAttempts);
  else if (raw.retries !== undefined) attempts = Number(raw.retries) + 1;
  else if (raw.maxRetries !== undefined) attempts = Number(raw.maxRetries) + 1;
  else if (raw.max_retries !== undefined) attempts = Number(raw.max_retries) + 1;
  else attempts = 1;
  if (!Number.isFinite(attempts) || attempts < 1) attempts = 1;
  attempts = Math.min(50, Math.trunc(attempts));

  const backoffObj = isPlainObject(raw.backoff) ? raw.backoff : null;
  let backoffMs = raw.backoffMs ?? raw.backoff_ms ?? raw.retryDelayMs ?? raw.retry_delay_ms
    ?? raw.delayMs ?? raw.initialDelayMs ?? raw.initial_delay_ms
    ?? (typeof raw.backoff === 'number' || typeof raw.backoff === 'string' ? raw.backoff : null)
    ?? backoffObj?.initialMs ?? backoffObj?.initial_ms ?? backoffObj?.ms ?? backoffObj?.delayMs ?? backoffObj?.baseMs
    ?? 0;
  backoffMs = Number(backoffMs);
  if (!Number.isFinite(backoffMs) || backoffMs < 0) backoffMs = 0;
  backoffMs = Math.min(backoffMs, 3600000);

  let factor = raw.backoffFactor ?? raw.backoff_factor ?? raw.factor ?? raw.multiplier
    ?? backoffObj?.factor ?? backoffObj?.multiplier ?? 2;
  factor = Number(factor);
  if (!Number.isFinite(factor) || factor < 1) factor = 1;
  factor = Math.min(factor, 10);

  let maxBackoffMs = raw.maxBackoffMs ?? raw.max_backoff_ms ?? raw.maxDelayMs ?? raw.max_delay_ms
    ?? backoffObj?.maxMs ?? backoffObj?.max_ms ?? 60000;
  maxBackoffMs = Number(maxBackoffMs);
  if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < 0) maxBackoffMs = 60000;
  maxBackoffMs = Math.min(maxBackoffMs, 3600000);

  let fallback = raw.fallback ?? raw.fallbackNode ?? raw.fallback_node
    ?? raw.onFailure ?? raw.on_failure ?? raw.fallbackTo ?? null;
  if (isPlainObject(fallback)) fallback = fallback.node ?? fallback.name ?? fallback.fn ?? null;
  if (fallback === '') fallback = null;

  return { attempts, backoffMs, factor, maxBackoffMs, fallback, configured: true };
}

/** Delay before retry number `retryIndex` (1-based) for a normalized policy. */
export function computeBackoff(policy, retryIndex = 1) {
  const p = normalizeRetryPolicy(policy);
  const exponent = Math.max(0, Math.trunc(Number(retryIndex) || 1) - 1);
  const raw = p.backoffMs * (p.factor ** exponent);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.max(0, Math.round(Math.min(p.maxBackoffMs, raw)));
}

export class GraphEngine {
  constructor(checkpointStore, options = {}) {
    this.nodes = new Map();
    this.nodeSpecs = new Map();
    this.edges = new Map();
    this.entryPoint = null;
    this.checkpointStore = checkpointStore || new CheckpointStore();
    this.options = isPlainObject(options) ? options : {};
    this.state = null;
    this.lastStepNode = null;
    this.lastCheckReport = null;
    this.paused = false;
    this.pendingQuestion = null;
  }

  // Register a node. Backward compatible with addNode(name, fn); accepts a
  // spec object as the second argument or options as the third:
  //   addNode(name, fn, { checks, retry, timeoutMs })
  //   addNode(name, { fn, checks, retry, timeoutMs, type: 'human', question })
  addNode(name, fnOrSpec, options = {}) {
    if (typeof name !== 'string' || !name) throw new Error('addNode: name is required');
    let specRaw = {};
    let fn = null;
    if (typeof fnOrSpec === 'function') {
      fn = fnOrSpec;
    } else if (typeof fnOrSpec === 'string' && fnOrSpec === 'human') {
      specRaw = { type: 'human' };
    } else if (isPlainObject(fnOrSpec)) {
      specRaw = { ...fnOrSpec };
      if (typeof specRaw.fn === 'function') fn = specRaw.fn;
      else if (typeof specRaw.run === 'function') fn = specRaw.run;
      else if (typeof specRaw.execute === 'function') fn = specRaw.execute;
      else if (typeof specRaw.handler === 'function') fn = specRaw.handler;
      else if (specRaw.fn !== undefined) fn = specRaw.fn;
    } else if (fnOrSpec != null) {
      throw new Error(`addNode: node "${name}" must be a function or spec object`);
    }
    if (isPlainObject(options)) {
      specRaw = {
        ...specRaw,
        ...options,
        ...(options.retry !== undefined ? { retry: options.retry } : {}),
        ...(options.checks !== undefined ? { checks: options.checks } : {}),
      };
    }
    if (typeof options === 'function') fn = options;

    const spec = this._normalizeNodeSpec(name, specRaw, fn);
    this.nodeSpecs.set(name, spec);
    this.nodes.set(name, spec.fn);
    if (!this.edges.has(name)) this.edges.set(name, []);
    return this;
  }

  // Convenience for G4: a human node pauses the run and writes a question file.
  addHumanNode(name, spec = {}) {
    if (typeof spec === 'function') return this.addNode(name, { fn: spec, type: 'human' });
    if (typeof spec === 'string') return this.addNode(name, { question: spec, type: 'human' });
    return this.addNode(name, { ...(isPlainObject(spec) ? spec : {}), type: 'human' });
  }

  _normalizeNodeSpec(name, raw = {}, explicitFn = null) {
    const specRaw = isPlainObject(raw) ? raw : {};
    const typeText = specRaw.type ?? specRaw.kind ?? (specRaw.human ? 'human' : 'node');
    const type = String(typeText).toLowerCase() === 'human' ? 'human' : 'node';

    let fn = explicitFn;
    if (typeof fn !== 'function') {
      fn = typeof specRaw.fn === 'function' ? specRaw.fn
        : typeof specRaw.run === 'function' ? specRaw.run
        : typeof specRaw.execute === 'function' ? specRaw.execute
        : typeof specRaw.handler === 'function' ? specRaw.handler
        : null;
    }
    if (!fn && type !== 'human') fn = async () => ({});

    let checks = specRaw.checks ?? specRaw.nodeChecks ?? specRaw.checksContract;
    if (checks === undefined && isPlainObject(specRaw.contract)) checks = specRaw.contract;

    const hasInlineRetry = ['attempts', 'maxAttempts', 'retries', 'maxRetries', 'max_retries',
      'backoffMs', 'backoff_ms', 'backoffFactor', 'backoff', 'fallback', 'fallbackNode']
      .some((key) => specRaw[key] !== undefined);
    const retrySource = specRaw.retry ?? specRaw.retryPolicy ?? (hasInlineRetry ? specRaw : null);
    const retry = normalizeRetryPolicy(retrySource);
    retry.configured = specRaw.retry !== undefined || specRaw.retryPolicy !== undefined || hasInlineRetry;

    const timeoutMs = nodeTimeoutMs(specRaw, null);
    const opts = specRaw.options ?? specRaw.choices ?? specRaw.humanOptions ?? null;
    const question = specRaw.question ?? specRaw.prompt ?? specRaw.reason ?? specRaw.message ?? null;
    const questionFile = specRaw.questionFile ?? specRaw.question_file ?? specRaw.file ?? null;
    const root = specRaw.root ?? specRaw.cwd ?? null;
    const context = specRaw.context ?? specRaw.humanContext ?? null;
    const approvalTimeoutMs = specRaw.approvalTimeoutMs ?? specRaw.humanTimeoutMs ?? specRaw.expiresMs ?? null;

    return {
      ...specRaw,
      name,
      type,
      fn: type === 'human' ? fn : (typeof fn === 'function' ? fn : async () => ({})),
      checks,
      retry,
      timeoutMs,
      question,
      options: opts,
      questionFile,
      context,
      approvalTimeoutMs,
      root,
    };
  }

  // Attach/replace checks on an already registered (or new) node.
  setNodeChecks(name, checks) {
    const spec = this.nodeSpecs.get(name);
    if (spec) {
      spec.checks = checks;
      return this;
    }
    return this.addNode(name, { checks });
  }

  addNodeChecks(name, check) {
    const spec = this.nodeSpecs.get(name);
    if (!spec) return this.addNode(name, { checks: Array.isArray(check) ? check : [check] });
    if (spec.checks == null) spec.checks = Array.isArray(check) ? [...check] : [check];
    else if (Array.isArray(spec.checks)) spec.checks = [...spec.checks, ...(Array.isArray(check) ? check : [check])];
    else if (typeof spec.checks === 'function') {
      const prev = spec.checks;
      spec.checks = async (state) => {
        const prior = await prev(state);
        const list = Array.isArray(prior) ? prior : prior ? [prior] : [];
        return [...list, ...(Array.isArray(check) ? check : [check])];
      };
    } else spec.checks = [spec.checks, ...(Array.isArray(check) ? check : [check])];
    return this;
  }

  setNodeRetry(name, retry) {
    const spec = this.nodeSpecs.get(name);
    if (!spec) throw new Error(`setNodeRetry: node "${name}" not found`);
    spec.retry = normalizeRetryPolicy(retry);
    spec.retry.configured = true;
    return this;
  }

  setNodeTimeout(name, timeout) {
    const spec = this.nodeSpecs.get(name);
    if (!spec) throw new Error(`setNodeTimeout: node "${name}" not found`);
    spec.timeoutMs = nodeTimeoutMs({ timeoutMs: timeout }, null);
    return this;
  }

  getNodeSpec(name) {
    return this.nodeSpecs.get(name) || null;
  }

  getNodeNames() {
    return [...this.nodeSpecs.keys()];
  }

  // Register an edge (with optional condition)
  addEdge(from, to, condition) {
    const edges = this.edges.get(from) || [];
    edges.push({ target: to, condition });
    this.edges.set(from, edges);
    return this;
  }

  // Set entry point
  setEntryPoint(name) {
    this.entryPoint = name;
    return this;
  }

  // Get current state
  getState() {
    return this.state;
  }

  isPaused() {
    return this.paused;
  }

  getPendingQuestion() {
    if (this.pendingQuestion) return this.pendingQuestion;
    const approval = (this.state?.approvals || []).find((a) => a.status === 'pending' && a.node && a.questionFile);
    if (!approval) return null;
    return this._questionInfo(approval, this.nodeSpecs.get(approval.node) || {}, approval.questionFile);
  }

  // B6: sum node timeout budgets for a plan before the run starts.
  estimatePlan(plan = null, opts = {}) {
    const entries = Array.isArray(plan) ? plan : (this.state?.task?.plan || []);
    return estimatePlanBudget(entries, {
      engine: this,
      defaultTimeoutMs: this.options.defaultTimeoutMs,
      config: this.state?.config,
      ...opts,
    });
  }

  // Nodes where the run can END: nodes with no outgoing edges (dead end) or
  // only conditional edges (all conditions may fail). A node with at least one
  // unconditional edge always continues — it can never end the run itself.
  // The invariant this exists to enforce: the verifier gate is the ONLY
  // stop-capable node, so a worker has no path to END. Tested in
  // evals/queue-state.test.mjs.
  stopCapableNodes() {
    const stops = [];
    for (const [name, edges] of this.edges) {
      if (!this.nodes.has(name)) continue;
      // every() on an empty edge list is true — a dead-end node stops the run too
      if (edges.every((e) => e.condition)) stops.push(name);
    }
    return stops.sort();
  }

  // Initialize state for new task
  initialize(sessionId, taskId, description) {
    this.state = createInitialState(sessionId, taskId, description);
    this.paused = false;
    this.pendingQuestion = null;
    this.lastStepNode = null;
    this.lastCheckReport = null;
    return this.state;
  }

  // Resume from checkpoint
  async resume(checkpointId) {
    const checkpoint = await this.checkpointStore.get(checkpointId);
    if (!checkpoint) throw new Error(`Checkpoint ${checkpointId} not found`);
    // Old checkpoints predate fields the engine now assumes (approvals,
    // memory...); migrate before validating, or a v1 state resumes broken.
    this.state = validateState(migrateState(checkpoint.state));
    this.paused = false;
    this.pendingQuestion = null;
    this.lastStepNode = null;
    this.lastCheckReport = null;
    return this.state;
  }

  // Execute single step (one node)
  async step(nodeName) {
    if (!this.state) throw new Error('State not initialized. Call initialize() or resume() first.');

    const currentNode = nodeName || this.getCurrentNode();
    if (!currentNode) throw new Error('No current node to execute');

    const spec = this._specFor(currentNode);
    if (!spec) throw new Error(`Node ${currentNode} not found`);

    // Record step start
    this.recordEvent('step_start', this.state.task.currentStep, { node: currentNode });

    try {
      let gate = null;
      if (spec.type === 'human') {
        gate = await this._handleHumanGate(currentNode, spec);
        if (gate.paused) {
          this.recordEvent('step_paused', this.state.task.currentStep, {
            node: currentNode,
            reason: gate.rejected ? 'human_rejected' : 'human_pending',
            ...(gate.approval ? { approvalId: gate.approval.id } : {}),
          });
          return this.state;
        }
      }

      this.paused = false;
      this.pendingQuestion = null;
      this.lastStepNode = currentNode;

      const result = await this._executeNode(currentNode, spec, 0);
      if (gate?.approval) await this._finalizeHuman(currentNode, gate);

      this.paused = false;
      const currentExecuted = this.lastStepNode || currentNode;
      this.recordEvent('step_complete', this.state.task.currentStep, {
        node: currentExecuted,
        ...(currentExecuted !== currentNode ? { requestedNode: currentNode, fallback: true } : {}),
        ...(result.attempts > 1 ? { attempts: result.attempts } : {}),
      });

      // Checkpoint if interval matches
      if ((this.state.config?.checkpointInterval || 0) > 0 &&
          this.state.task.currentStep % this.state.config.checkpointInterval === 0) {
        await this.checkpoint(`After ${currentNode}`);
      }

      return this.state;
    } catch (error) {
      this.paused = false;
      this.recordEvent('step_failed', this.state.task.currentStep, {
        node: currentNode,
        error: errorMessage(error),
        ...(error?.verdict ? { verdict: error.verdict } : {}),
        ...(error?.attempts ? { attempts: error.attempts } : {}),
      });
      throw error;
    }
  }

  // Run until completion, human pause, or max steps
  async run(maxSteps = 100) {
    if (!this.state) throw new Error('State not initialized');
    if (!this.entryPoint) throw new Error('No entry point set');

    let currentNode = this.state.graph?.pausedAt || this.entryPoint;
    let steps = 0;

    while (currentNode && steps < maxSteps) {
      this.state = await this.step(currentNode);
      const executedNode = this.lastStepNode || currentNode;

      if (this.paused) {
        await this._safeCheckpoint(`Paused for human at ${executedNode}`);
        return this.state;
      }

      // Legacy standard-graph human_approval node: an unresolved pending
      // approval pauses the run (external resolution continues it).
      if (executedNode === 'human_approval') {
        const approval = this.state.approvals.find((a) => a.status === 'pending');
        if (approval) return this.state;
      }

      // Determine next node
      currentNode = await this.getNextNode(executedNode);
      steps++;
    }

    if (currentNode && steps >= maxSteps) {
      throw new Error(`Max steps (${maxSteps}) exceeded`);
    }

    return this.state;
  }

  // Get current node from task plan
  getCurrentNode() {
    const state = this.state;
    if (!state) return null;
    const pausedNode = state.graph?.pausedAt;
    if (pausedNode && this._isKnownNode(pausedNode)) return pausedNode;

    const entry = state.task?.plan?.[state.task.currentStep];
    const planned = entry?.node || entry?.description;
    // Plan entries are human descriptions, not necessarily registered nodes;
    // falling back to the entry point keeps `graph step` usable after a plan.
    if (planned && this._isKnownNode(planned)) return planned;
    if (entry && (entry.type === 'human' || entry.kind === 'human' || entry.human === true) && planned) return planned;
    return this.entryPoint;
  }

  _isKnownNode(name) {
    if (!name) return false;
    if (this.nodeSpecs.has(name) || this.nodes.has(name)) return true;
    const entry = this._currentPlanEntry(name);
    return Boolean(entry && (entry.type === 'human' || entry.kind === 'human' || entry.human === true));
  }

  _currentPlanEntry(nodeName) {
    const state = this.state;
    if (!state || !Array.isArray(state.task?.plan)) return null;
    const entry = state.task.plan[state.task.currentStep];
    if (!entry || !nodeName) return null;
    if (entry.node === nodeName || entry.description === nodeName || entry.name === nodeName) return entry;
    // Human plan entries may be explicitly named only on the description.
    if ((entry.type === 'human' || entry.kind === 'human') && entry.description === nodeName) return entry;
    // Also allow a plan entry anywhere matching an explicit node field.
    return state.task.plan.find((row) => row && row.node === nodeName) || null;
  }

  _specFor(nodeName) {
    const registered = this.nodeSpecs.get(nodeName);
    const entry = this._currentPlanEntry(nodeName);
    if (registered) return registered;
    if (entry && (entry.type === 'human' || entry.kind === 'human' || entry.human === true
      || entry.checks !== undefined || entry.contract !== undefined)) {
      return this._normalizeNodeSpec(nodeName, {
        ...entry,
        name: nodeName,
        type: entry.type ?? entry.kind ?? (entry.human ? 'human' : 'node'),
        question: entry.question ?? entry.prompt ?? entry.reason ?? entry.description,
      });
    }
    return null;
  }

  // Determine next node based on edges and conditions
  async getNextNode(currentNode) {
    const edges = this.edges.get(currentNode) || [];

    for (const edge of edges) {
      if (!edge.condition || await edge.condition(this.state)) {
        return edge.target;
      }
    }
    return null; // No matching edge = end
  }

  // Merge partial state updates
  mergeState(base, updates) {
    const merged = { ...base };
    for (const [key, value] of Object.entries(updates)) {
      if (isPlainObject(value) && isPlainObject(base[key])) {
        merged[key] = deepMerge(base[key], value);
      } else {
        merged[key] = value;
      }
    }
    return validateState(merged);
  }

  async _resolveValue(value, ...args) {
    return typeof value === 'function' ? await value(...args) : value;
  }

  async _checkCandidates(nodeName, spec, state) {
    const candidates = [];
    const collect = async (source) => {
      let value = await this._resolveValue(source, state);
      if (value == null || value === false) return;
      if (typeof value === 'string') {
        if (value.trim()) candidates.push(value);
        return;
      }
      if (Array.isArray(value)) {
        if (value.length) candidates.push(value);
        return;
      }
      if (isPlainObject(value)) {
        candidates.push(value);
        return;
      }
      throw new Error(`Node "${nodeName}" checks must be an array, {checks}, a check object, a string, or a function`);
    };
    await collect(spec.checks);
    const entry = this._currentPlanEntry(nodeName);
    if (entry) {
      if (entry.checks !== undefined) await collect(entry.checks);
      else if (entry.check !== undefined) await collect(entry.check);
      else if (isPlainObject(entry.contract)) await collect(entry.contract);
    }
    return candidates;
  }

  async _evaluateChecks(nodeName, spec, state) {
    const candidates = await this._checkCandidates(nodeName, spec, state);
    if (!candidates.length) return null;
    const entry = this._currentPlanEntry(nodeName);
    const root = spec.root || entry?.root || entry?.cwd || this.options.root || process.cwd();
    const reports = [];
    for (const candidate of candidates) {
      const report = await runNodeChecks(nodeName, candidate, { root, state });
      if (report) reports.push(report);
    }
    if (!reports.length) return null;
    if (reports.length === 1) return reports[0];
    const results = reports.flatMap((r) => r.results || []);
    const verdict = results.some((r) => r.status === 'fail') ? 'DONE_FAIL'
      : results.some((r) => r.status === 'unverifiable') ? 'DONE_UNVERIFIABLE'
      : 'DONE_PASS';
    return {
      node: nodeName,
      verdict,
      startedAt: reports[0].startedAt,
      ms: reports.reduce((sum, r) => sum + (Number(r.ms) || 0), 0),
      results,
    };
  }

  async _runAttempt(nodeName, spec) {
    const base = cloneState(this.state);
    const updates = spec.fn ? await spec.fn(base) : {};
    const merged = updates && typeof updates === 'object' && !Array.isArray(updates)
      ? this.mergeState(base, updates)
      : base;
    const report = await this._evaluateChecks(nodeName, spec, merged);
    if (report) {
      this.lastCheckReport = report;
      if (report.verdict !== 'DONE_PASS') {
        const detail = describeCheckFailure(report);
        const error = new Error(`Node "${nodeName}" checks failed (${report.verdict})${detail ? `: ${detail}` : ''}`);
        error.code = report.verdict;
        error.verdict = report.verdict;
        error.node = nodeName;
        error.report = report;
        throw error;
      }
    }
    return { merged, report };
  }

  _commitResult(nodeName, merged, report) {
    let next = merged;
    if (report) {
      const summary = summarizeCheckReport(report, nodeName);
      const prior = Array.isArray(next.verification?.nodeChecks) ? next.verification.nodeChecks : [];
      next = {
        ...next,
        verification: {
          ...next.verification,
          nodeChecks: [...prior.slice(-49), summary],
        },
      };
    }
    next.updatedAt = new Date().toISOString();
    this.state = validateState(next);
  }

  async _executeNode(nodeName, spec, depth = 0) {
    const policy = normalizeRetryPolicy(spec.retry);
    const attempts = policy.attempts;
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const result = await this._runAttempt(nodeName, spec);
        this._commitResult(nodeName, result.merged, result.report);
        this.lastStepNode = nodeName;
        if (attempt > 1) {
          this.recordEvent('step_retry_success', this.state.task.currentStep, {
            node: nodeName,
            attempts: attempt,
          });
        }
        return { attempts: attempt, report: result.report, node: nodeName };
      } catch (error) {
        lastError = error;
        if (attempt < attempts) {
          const delayMs = computeBackoff(policy, attempt);
          this.recordEvent('node_retry', this.state.task.currentStep, {
            node: nodeName,
            attempt,
            maxAttempts: attempts,
            delayMs,
            error: errorMessage(error),
            ...(error?.verdict ? { verdict: error.verdict } : {}),
          });
          if (delayMs > 0) await sleep(delayMs);
        }
      }
    }

    const fallback = policy.fallback;
    if (fallback && depth < 2) {
      let fallbackName = null;
      let fallbackSpec = null;
      if (typeof fallback === 'function') {
        fallbackName = `${nodeName}:fallback`;
        fallbackSpec = this._normalizeNodeSpec(fallbackName, { fn: fallback });
      } else if (typeof fallback === 'string') {
        fallbackName = fallback;
        fallbackSpec = this._specFor(fallbackName);
      }
      if (fallbackSpec) {
        this.recordEvent('node_fallback', this.state.task.currentStep, {
          node: nodeName,
          fallback: fallbackName,
          afterAttempts: attempts,
          error: errorMessage(lastError),
          ...(lastError?.verdict ? { verdict: lastError.verdict } : {}),
        });
        const fallbackResult = await this._executeNode(fallbackName, fallbackSpec, depth + 1);
        this.lastStepNode = fallbackName;
        return {
          ...fallbackResult,
          node: fallbackName,
          usedFallback: fallbackName,
          fallbackFrom: nodeName,
        };
      }
      if (lastError instanceof Error) {
        lastError.message += ` (fallback node "${fallbackName || 'unknown'}" not registered)`;
      }
    }

    if (lastError instanceof Error) {
      if (lastError.node === undefined) lastError.node = nodeName;
      if (lastError.attempts === undefined) lastError.attempts = attempts;
      throw lastError;
    }
    const error = new Error(`Node "${nodeName}" failed after ${attempts} attempt(s): ${errorMessage(lastError)}`);
    error.node = nodeName;
    error.attempts = attempts;
    error.cause = lastError;
    throw error;
  }

  async _questionInfo(approval, spec, file) {
    return {
      id: approval.id,
      node: approval.node,
      file,
      questionFile: file,
      question: approval.question ?? approval.reason ?? (await this._resolveValue(spec.question, this.state)),
      options: approval.options ?? spec.options ?? DEFAULT_HUMAN_OPTIONS,
      context: approval.context ?? {},
      requestedAt: approval.requestedAt,
      expiresAt: approval.expiresAt,
      status: approval.status,
      step: approval.step,
    };
  }

  _defaultQuestionFile(nodeName, approvalId) {
    const dbPath = this.checkpointStore?.dbPath;
    const base = dbPath ? dirname(dbPath) : join(this.options.stateDir || process.cwd(), '.steroids-graph');
    const safeSession = String(this.state?.sessionId || 'session').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'session';
    const safeNode = String(nodeName || 'human').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'human';
    return join(base, 'questions', safeSession, `${safeNode}-${approvalId}.json`);
  }

  async _handleHumanGate(nodeName, spec) {
    const approvals = Array.isArray(this.state.approvals) ? this.state.approvals : [];
    const pending = approvals.find((a) => a.node === nodeName && a.status === 'pending');
    const now = new Date().toISOString();

    if (pending) {
      const file = pending.questionFile || spec.questionFile || this._defaultQuestionFile(nodeName, pending.id);
      const rawAnswer = readQuestionAnswer(file, pending.id);
      const resolution = rawAnswer == null ? null : normalizeHumanAnswer(rawAnswer, pending.options || spec.options || []);
      if (resolution) {
        const approved = resolution.approved === true;
        const updated = {
          ...pending,
          status: approved ? 'approved' : 'rejected',
          approved,
          resolvedAt: now,
          resolver: resolution.resolver || 'question-file',
          resolution: resolution.option ?? resolution.reason ?? null,
          processed: false,
        };
        this.state.approvals = approvals.map((a) => (a.id === pending.id ? updated : a));
        markQuestionResolved(file, updated, resolution);
        this.recordEvent('human_answer', this.state.task.currentStep, {
          node: nodeName,
          approvalId: updated.id,
          approved,
          option: resolution.option ?? null,
          resolver: resolution.resolver || 'question-file',
        });
        if (!approved) {
          this.paused = true;
          this.pendingQuestion = await this._questionInfo(updated, spec, file);
          this.state.graph = { ...this.state.graph, pausedAt: nodeName };
          return { paused: true, rejected: true, approval: updated, resolution };
        }
        return { paused: false, approval: updated, resolution, file };
      }

      // Still pending: make sure the question file exists and re-pause.
      if (!existsSync(file)) {
        await this._writeQuestion(file, pending, nodeName, spec);
      }
      this.paused = true;
      this.pendingQuestion = await this._questionInfo(pending, spec, file);
      this.state.graph = { ...this.state.graph, pausedAt: nodeName };
      return { paused: true, approval: pending, file };
    }

    // An approval already resolved externally (e.g. state edited before
    // resume) proceeds once; rejected stays paused without advancing.
    const latest = [...approvals].reverse().find((a) => a.node === nodeName);
    if (latest && latest.processed !== true) {
      if (latest.status === 'approved' || latest.approved === true) {
        return { paused: false, approval: latest, resolution: { approved: true, option: latest.resolution, resolver: latest.resolver || 'state' } };
      }
      if (latest.status === 'rejected' || latest.approved === false) {
        this.paused = true;
        this.pendingQuestion = await this._questionInfo(latest, spec, latest.questionFile || spec.questionFile);
        this.state.graph = { ...this.state.graph, pausedAt: nodeName };
        return { paused: true, rejected: true, approval: latest };
      }
    }

    // Create a new pending approval + question file, then pause.
    const id = uuidv4();
    const question = await this._resolveValue(
      spec.question ?? `Approval required for node "${nodeName}"`,
      this.state,
    );
    const rawOptions = await this._resolveValue(spec.options, this.state);
    const options = Array.isArray(rawOptions) && rawOptions.length ? rawOptions : DEFAULT_HUMAN_OPTIONS;
    const context = await this._resolveValue(spec.context, this.state)
      ?? { node: nodeName, step: this.state.task.currentStep, taskId: this.state.task.id, sessionId: this.state.sessionId };
    const timeoutMs = Number(spec.approvalTimeoutMs) > 0 ? Number(spec.approvalTimeoutMs) : 3600000;
    const questionFile = spec.questionFile || this._defaultQuestionFile(nodeName, id);
    const approval = {
      id,
      node: nodeName,
      step: this.state.task.currentStep,
      reason: question,
      question,
      context,
      options,
      status: 'pending',
      requestedAt: now,
      expiresAt: new Date(Date.now() + timeoutMs).toISOString(),
      questionFile,
      processed: false,
    };
    this.state.approvals = [...approvals, approval];
    this.state.graph = { ...this.state.graph, pausedAt: nodeName };
    await this._writeQuestion(questionFile, approval, nodeName, spec);
    this.recordEvent('human_question', this.state.task.currentStep, {
      node: nodeName,
      approvalId: id,
      question,
      questionFile,
      options,
    });
    this.paused = true;
    this.pendingQuestion = await this._questionInfo(approval, spec, questionFile);
    return { paused: true, approval, file: questionFile };
  }

  async _writeQuestion(file, approval, nodeName, spec) {
    const request = {
      id: approval.id,
      node: approval.node || nodeName,
      step: approval.step ?? this.state.task.currentStep,
      question: approval.question ?? approval.reason,
      reason: approval.reason ?? approval.question,
      context: approval.context ?? {},
      options: approval.options ?? spec.options ?? DEFAULT_HUMAN_OPTIONS,
      status: 'pending',
      requestedAt: approval.requestedAt ?? new Date().toISOString(),
      expiresAt: approval.expiresAt,
    };
    mkdirSync(dirname(file), { recursive: true });
    writeQuestionFile(file, request, {
      sessionId: this.state.sessionId,
      taskId: this.state.task.id,
      questionFile: file,
    });
    return file;
  }

  async _finalizeHuman(nodeName, gate) {
    const approval = gate.approval;
    if (!approval?.id) return;
    const now = new Date().toISOString();
    this.state.approvals = (this.state.approvals || []).map((a) =>
      a.id === approval.id ? { ...a, status: 'approved', approved: true, processed: true, processedAt: now } : a);
    const graph = { ...this.state.graph };
    if (graph.pausedAt === nodeName) delete graph.pausedAt;
    this.state.graph = graph;
    this.recordEvent('human_resolved', this.state.task.currentStep, {
      node: nodeName,
      approvalId: approval.id,
      approved: true,
      ...(gate.resolution?.option ? { option: gate.resolution.option } : {}),
    });
    this.paused = false;
    this.pendingQuestion = null;
  }

  async _safeCheckpoint(description) {
    try {
      await this.checkpoint(description);
    } catch { /* pause must not be hidden by checkpoint I/O */ }
  }

  // Record event to episodic memory
  recordEvent(type, step, payload) {
    if (!this.state) return;
    this.state.memory.episodic.events.push({
      id: uuidv4(),
      timestamp: new Date().toISOString(),
      type,
      step,
      payload,
      metadata: {},
    });
  }

  // Save checkpoint
  async checkpoint(description) {
    if (!this.state) throw new Error('No state to checkpoint');
    const checkpoint = {
      id: uuidv4(),
      state: this.state,
      parentId: undefined,
      step: this.state.task.currentStep,
      description,
      createdAt: new Date().toISOString(),
      metadata: {},
    };
    await this.checkpointStore.save(checkpoint);
    return checkpoint;
  }

  // Build standard harness graph (template)
  static buildStandardGraph(engine) {
    return engine
      .addNode('context_build', async (state) => {
        // Build context from memory, rules, task
        return { memory: { working: { contextWindow: ['context built'] } } };
      })
      .addNode('tool_discovery', async (state) => {
        // Progressive tool discovery
        return { tools: { catalog: [] } };
      })
      .addNode('execute_step', async (state) => {
        // Execute single plan step
        const step = state.task.plan[state.task.currentStep];
        if (!step) return {};
        step.status = 'running';
        step.startedAt = new Date().toISOString();
        // Actual execution would happen here
        step.status = 'done';
        step.completedAt = new Date().toISOString();
        // Advance the plan pointer so the gate edge can decide to continue.
        return { task: { plan: [...state.task.plan], currentStep: state.task.currentStep + 1 } };
      })
      .addNode('verify', async (state) => {
        // Run verification (code evals, LLM judge, etc.)
        return { verification: { codeEvals: [] } };
      })
      .addNode('gate', async (state) => {
        // Score gate
        return { gate: { verdict: 'local_pass', score: 100 } };
      })
      .addNode('human_approval', async (state) => {
        // Check if approval needed
        return {};
      })
      .setEntryPoint('context_build')
      .addEdge('context_build', 'tool_discovery')
      .addEdge('tool_discovery', 'execute_step')
      .addEdge('execute_step', 'verify')
      .addEdge('verify', 'gate')
      .addEdge('gate', 'human_approval', async (state) => state.gate.verdict === 'local_blocked')
      .addEdge('gate', 'execute_step', async (state) => state.gate.verdict !== 'local_blocked' && state.task.currentStep < state.task.plan.length)
      .addEdge('human_approval', 'execute_step');
  }
}

// Pre-built standard harness graph
export function createHarnessGraph(checkpointStore) {
  const engine = new GraphEngine(checkpointStore);
  return GraphEngine.buildStandardGraph(engine);
}
