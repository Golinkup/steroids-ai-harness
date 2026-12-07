/**
 * State Schema — Simple validated harness state with versioning
 * Clone from LangGraph: explicit typed state, versioned for migration
 * No external dependencies - uses stdlib only
 */
import { randomUUID } from 'node:crypto';

// Version history for state migrations
export const STATE_VERSION = 2;

// Simple validation helpers (no zod dependency)
function validateString(value, field) {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value;
}

function validateObject(value, field) {
  if (typeof value !== 'object' || value === null) throw new Error(`${field} must be an object`);
  return value;
}

function validateArray(value, field) {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value;
}

function validateEnum(value, field, allowed) {
  if (!allowed.includes(value)) throw new Error(`${field} must be one of: ${allowed.join(', ')}`);
  return value;
}

function validateBoolean(value, field) {
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
  return value;
}

function validateUUID(value) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error('Invalid UUID format');
  }
  return value;
}

// Host session ids are opaque tokens (this product uses `ses_...`), never
// UUIDs. Only internal checkpoint ids are UUIDs, so accept any bounded,
// whitespace-free token here instead of rejecting every real session.
function validateSessionId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new Error('Invalid sessionId: expected 1-128 chars of [A-Za-z0-9._:-]');
  }
  return value;
}

function validateDatetime(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z?$/.test(value)) {
    throw new Error('Invalid datetime format');
  }
  return value;
}

function validateNumber(value, field, defaultValue = 0) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== 'number') throw new Error(`${field} must be a number`);
  return value;
}

// Validation schemas (as validator functions)
export const HarnessStateValidators = {
  version: (v) => validateNumber(v, 'version'),
  sessionId: (v) => validateSessionId(v),
  createdAt: (v) => { validateDatetime(v); return v; },
  updatedAt: (v) => { validateDatetime(v); return v; },
  task: (v) => {
    validateObject(v, 'task');
    validateString(v.id, 'task.id');
    validateString(v.description, 'task.description');
    validateArray(v.plan, 'task.plan');
    validateNumber(v.currentStep, 'task.currentStep');
    return v;
  },
  tools: (v) => {
    validateObject(v, 'tools');
    validateArray(v.catalog, 'tools.catalog');
    validateObject(v.loaded, 'tools.loaded');
    validateBoolean(v.progressiveMode, 'tools.progressiveMode');
    return v;
  },
  memory: (v) => {
    validateObject(v, 'memory');
    validateObject(v.working, 'memory.working');
    validateArray(v.working.contextWindow, 'memory.working.contextWindow');
    validateNumber(v.working.maxTokens, 'memory.working.maxTokens', 8000);
    validateObject(v.episodic, 'memory.episodic');
    validateArray(v.episodic.events, 'memory.episodic.events');
    validateObject(v.semantic, 'memory.semantic');
    validateArray(v.semantic.facts, 'memory.semantic.facts');
    validateObject(v.procedural, 'memory.procedural');
    validateArray(v.procedural.workflows, 'memory.procedural.workflows');
    return v;
  },
  verification: (v) => {
    validateObject(v, 'verification');
    validateArray(v.codeEvals, 'verification.codeEvals');
    validateArray(v.llmJudge, 'verification.llmJudge');
    validateArray(v.agentJudge, 'verification.agentJudge');
    return v;
  },
  gate: (v) => {
    validateObject(v, 'gate');
    if (v.lastRun) validateDatetime(v.lastRun);
    if (v.verdict) validateEnum(v.verdict, 'gate.verdict', ['vm_pass', 'vm_unknown', 'local_pass', 'local_closed', 'local_blocked', 'blocked']);
    if (v.score !== undefined) validateNumber(v.score, 'gate.score');
    if (v.details) {
      validateObject(v.details, 'gate.details');
      if (v.details.evals) {
        validateObject(v.details.evals, 'gate.details.evals');
        validateNumber(v.details.evals.pass, 'gate.details.evals.pass');
        validateNumber(v.details.evals.total, 'gate.details.evals.total');
      }
      if (v.details.lint !== undefined) validateBoolean(v.details.lint, 'gate.details.lint');
      if (v.details.types !== undefined) validateBoolean(v.details.types, 'gate.details.types');
      if (v.details.vm) validateObject(v.details.vm, 'gate.details.vm');
    }
    return v;
  },
  approvals: (v) => {
    validateArray(v, 'approvals');
    return v;
  },
  config: (v) => {
    validateObject(v, 'config');
    validateNumber(v.maxRetriesPerStep, 'config.maxRetriesPerStep');
    validateNumber(v.verificationTimeout, 'config.verificationTimeout');
    validateNumber(v.gateThreshold, 'config.gateThreshold');
    validateBoolean(v.progressiveTools, 'config.progressiveTools');
    validateBoolean(v.localGateMode, 'config.localGateMode');
    validateNumber(v.checkpointInterval, 'config.checkpointInterval');
    return v;
  },
};

// Checkpoint schema validators
export const CheckpointValidators = {
  id: (v) => { validateUUID(v); return v; },
  // state is a full HarnessState, not a task: validate it with its own schema.
  state: (v) => validateState(v),
  parentId: (v) => { if (v !== undefined) validateUUID(v); return v; },
  step: (v) => { validateNumber(v); return v; },
  description: (v) => { validateString(v, 'description'); return v; },
  createdAt: (v) => { validateDatetime(v); return v; },
  metadata: (v) => { validateObject(v, 'metadata'); return v; },
};

// Validation helpers
export function validateState(state) {
  const validators = HarnessStateValidators;
  for (const [key, validator] of Object.entries(validators)) {
    if (state[key] !== undefined) {
      validator(state[key]);
    }
  }
  return state;
}

export function validateCheckpoint(checkpoint) {
  const validators = CheckpointValidators;
  for (const [key, validator] of Object.entries(validators)) {
    if (checkpoint[key] !== undefined) {
      validator(checkpoint[key]);
    }
  }
  return checkpoint;
}

export function createInitialState(sessionId, taskId, description) {
  const now = new Date().toISOString();
  return {
    version: STATE_VERSION,
    sessionId,
    createdAt: now,
    updatedAt: now,
    task: {
      id: taskId,
      description,
      plan: [],
      currentStep: 0,
    },
    tools: { catalog: [], loaded: {}, progressiveMode: true },
    memory: {
      working: { contextWindow: [], maxTokens: 8000 },
      episodic: { events: [] },
      semantic: { facts: [] },
      procedural: { workflows: [] },
    },
    verification: { codeEvals: [], llmJudge: [], agentJudge: [] },
    gate: {},
    approvals: [],
    config: {
      maxRetriesPerStep: 3,
      verificationTimeout: 120000,
      gateThreshold: 80,
      progressiveTools: true,
      localGateMode: true,
      checkpointInterval: 1,
    },
  };
}

export function migrateState(state) {
  // Migrate in place, preserving everything the old state carried: replacing
  // it with a fresh initial state silently threw away plan, approvals, memory
  // and the session identity.
  if (!state || typeof state !== 'object') {
    throw new Error('migrateState: state must be an object');
  }
  if (!state.version || state.version < 2) {
    const now = new Date().toISOString();
    const base = createInitialState(
      state.sessionId || randomUUID(),
      state.task?.id || '',
      state.task?.description || 'Migrated task'
    );
    return {
      ...base,
      ...state,
      version: STATE_VERSION,
      sessionId: state.sessionId || base.sessionId,
      createdAt: state.createdAt || now,
      updatedAt: now,
      task: { ...base.task, ...state.task },
      tools: { ...base.tools, ...state.tools },
      memory: {
        working: { ...base.memory.working, ...state.memory?.working },
        episodic: { ...base.memory.episodic, ...state.memory?.episodic },
        semantic: { ...base.memory.semantic, ...state.memory?.semantic },
        procedural: { ...base.memory.procedural, ...state.memory?.procedural },
      },
      verification: { ...base.verification, ...state.verification },
      approvals: state.approvals || [],
      gate: state.gate || {},
      config: { ...base.config, ...state.config },
    };
  }
  return state;
}