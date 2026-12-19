/**
 * Graph Engine — LangGraph-style state machine orchestration
 * Clone from LangGraph: explicit nodes, edges, checkpoints, human-in-loop
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';
import { createInitialState, validateState, migrateState } from './state-schema.mjs';
import { CheckpointStore } from './checkpoint.mjs';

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

// Node function signature: async function that takes state and returns partial state updates
// Edge condition signature: async function that takes state and returns boolean
//
// Node contract (G1 mini-contract + G3 per-node retry policy), passed as the
// optional third argument of addNode():
//   {
//     checks:    [async (state, updates) => boolean | { pass, reason }],
//                // G1: the node's own mini-contract. step() REFUSES to
//                // advance (no merge, no checkpoint, non-zero at the CLI)
//                // when any check is DONE_FAIL.
//     retries:   2,      // G3: extra attempts after the first failure
//     backoffMs: 50,     // G3: delay before retry 1; doubles each retry
//     fallback:  'safe', // G3: node executed once when all attempts fail
//   }
// A node with no contract behaves exactly as before this feature existed.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function validateNodeContract(name, contract) {
  if (!isPlainObject(contract)) throw new Error(`Node ${name}: contract must be an object`);
  if (contract.checks !== undefined &&
      (!Array.isArray(contract.checks) || contract.checks.some((c) => typeof c !== 'function'))) {
    throw new Error(`Node ${name}: checks must be an array of functions`);
  }
  if (contract.retries !== undefined && (!Number.isInteger(contract.retries) || contract.retries < 0)) {
    throw new Error(`Node ${name}: retries must be a non-negative integer`);
  }
  if (contract.backoffMs !== undefined && (!Number.isFinite(contract.backoffMs) || contract.backoffMs < 0)) {
    throw new Error(`Node ${name}: backoffMs must be a non-negative number`);
  }
  if (contract.fallback !== undefined && typeof contract.fallback !== 'string') {
    throw new Error(`Node ${name}: fallback must be a node name string`);
  }
}

// A check passes on `true` or `{pass:true}`; everything else is a failure
// with a human-readable reason (`false`, `{pass:false,reason}`, a thrown
// error, or any other return shape).
function checkOutcome(result) {
  if (result === true) return { pass: true };
  if (result === false) return { pass: false, reason: 'check returned false' };
  if (isPlainObject(result) && typeof result.pass === 'boolean') {
    return result.pass ? { pass: true } : { pass: false, reason: result.reason || 'check failed' };
  }
  return { pass: false, reason: 'check must return boolean or {pass, reason}' };
}

export class GraphEngine {
  constructor(checkpointStore) {
    this.nodes = new Map();
    this.edges = new Map();
    this.contracts = new Map();
    this.entryPoint = null;
    this.checkpointStore = checkpointStore;
    this.state = null;
  }

  // Register a node, optionally with a mini-contract / retry policy.
  // Re-registering a node without a contract keeps any contract already set.
  addNode(name, fn, contract) {
    this.nodes.set(name, fn);
    if (contract !== undefined) {
      validateNodeContract(name, contract);
      this.contracts.set(name, contract);
    }
    if (!this.edges.has(name)) this.edges.set(name, []);
    return this;
  }

  // Attach (or replace) a node's contract after registration.
  setNodeContract(name, contract) {
    if (!this.nodes.has(name)) throw new Error(`Node ${name} not found`);
    validateNodeContract(name, contract);
    this.contracts.set(name, contract);
    return this;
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
    return this.state;
  }

  // Resume from checkpoint
  async resume(checkpointId) {
    const checkpoint = await this.checkpointStore.get(checkpointId);
    if (!checkpoint) throw new Error(`Checkpoint ${checkpointId} not found`);
    // Old checkpoints predate fields the engine now assumes (approvals,
    // memory...); migrate before validating, or a v1 state resumes broken.
    this.state = validateState(migrateState(checkpoint.state));
    return this.state;
  }

  // Execute single step (one node)
  async step(nodeName) {
    if (!this.state) throw new Error('State not initialized. Call initialize() or resume() first.');

    const currentNode = nodeName || this.getCurrentNode();
    if (!currentNode) throw new Error('No current node to execute');

    const nodeFn = this.nodes.get(currentNode);
    if (!nodeFn) throw new Error(`Node ${currentNode} not found`);

    // Record step start
    this.recordEvent('step_start', this.state.task.currentStep, { node: currentNode });

    try {
      // G1+G3: a node with a contract runs under its checks and per-node
      // retry policy; the returned candidate state is only committed when
      // every check passes. A node without a contract takes the legacy path.
      this.state = await this.runNodeWithPolicy(currentNode, this.contracts.get(currentNode), true);
      this.state.updatedAt = new Date().toISOString();

      // Record step completion
      this.recordEvent('step_complete', this.state.task.currentStep, { node: currentNode });

      // Checkpoint if interval matches
      if (this.state.config.checkpointInterval > 0 &&
          this.state.task.currentStep % this.state.config.checkpointInterval === 0) {
        await this.checkpoint(`After ${currentNode}`);
      }

      return this.state;
    } catch (error) {
      this.recordEvent('step_failed', this.state.task.currentStep, {
        node: currentNode,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  // Run a node under its mini-contract and retry policy and return the
  // candidate merged state to commit. Throws (state never advances) when
  // every attempt fails and no fallback can save it. `allowFallback=false`
  // is used for the fallback node itself, so chains never recurse.
  async runNodeWithPolicy(name, contract, allowFallback) {
    const nodeFn = this.nodes.get(name);
    // No contract: legacy behaviour, byte for byte — raw errors propagate
    // unchanged and no policy events are recorded.
    if (!contract) return this.mergeState(this.state, await nodeFn(this.state));

    const attempts = Math.max(1, 1 + (contract.retries ?? 0));
    const backoffMs = contract.backoffMs ?? 0;
    let lastReason = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let failure = null;
      let updates = null;
      try {
        updates = await nodeFn(this.state);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      if (!failure) {
        const candidate = this.mergeState(this.state, updates);
        failure = await this.runNodeChecks(name, contract, candidate, updates);
        if (!failure) return candidate;
      }
      lastReason = failure;
      this.recordEvent('node_attempt', this.state.task.currentStep, {
        node: name, attempt, attempts, ok: false, reason: failure,
      });
      if (attempt < attempts) {
        // G3: backoff doubles per retry (backoffMs, 2*backoffMs, 4*...).
        const delay = backoffMs * 2 ** (attempt - 1);
        this.recordEvent('node_retry', this.state.task.currentStep, {
          node: name, attempt, backoffMs: delay,
        });
        if (delay > 0) await sleep(delay);
      }
    }

    if (allowFallback && contract.fallback && contract.fallback !== name && this.nodes.has(contract.fallback)) {
      this.recordEvent('node_fallback', this.state.task.currentStep, {
        node: name, fallback: contract.fallback, reason: lastReason,
      });
      try {
        return await this.runNodeWithPolicy(contract.fallback, this.contracts.get(contract.fallback), false);
      } catch (fallbackError) {
        const fbMsg = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
        const error = new Error(
          `Node ${name} DONE_FAIL after ${attempts} attempt(s): ${lastReason}; fallback ${contract.fallback} also failed: ${fbMsg}`
        );
        error.node = name;
        throw error;
      }
    }

    const error = new Error(`Node ${name} DONE_FAIL after ${attempts} attempt(s): ${lastReason}`);
    error.node = name;
    throw error;
  }

  // G1: run the node's own checks against the candidate state. Returns the
  // first failure reason, or null when every check passes.
  async runNodeChecks(name, contract, candidate, updates) {
    const checks = contract?.checks;
    if (!Array.isArray(checks) || checks.length === 0) return null;
    for (let i = 0; i < checks.length; i += 1) {
      let outcome;
      try {
        outcome = checkOutcome(await checks[i](candidate, updates));
      } catch (error) {
        return `check ${i + 1} threw: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (!outcome.pass) return `check ${i + 1} failed: ${outcome.reason}`;
    }
    return null;
  }

  // Run until completion or human approval needed
  async run(maxSteps = 100) {
    if (!this.state) throw new Error('State not initialized');
    if (!this.entryPoint) throw new Error('No entry point set');

    let currentNode = this.entryPoint;
    let steps = 0;

    while (currentNode && steps < maxSteps) {
      this.state = await this.step(currentNode);

      // Check for human approval requirement
      if (currentNode === 'human_approval') {
        const approval = this.state.approvals.find(a => a.status === 'pending');
        if (approval) {
          // Wait for approval (external resolution)
          return this.state;
        }
      }

      // Determine next node
      currentNode = await this.getNextNode(currentNode);
      steps++;
    }

    if (currentNode && steps >= maxSteps) {
      throw new Error(`Max steps (${maxSteps}) exceeded`);
    }

    return this.state;
  }

  // Get current node from task plan
  getCurrentNode() {
    const planned = this.state.task.plan[this.state.task.currentStep]?.description;
    // Plan entries are human descriptions, not necessarily registered nodes;
    // falling back to the entry point keeps `graph step` usable after a plan.
    if (planned && this.nodes.has(planned)) return planned;
    return this.entryPoint;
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