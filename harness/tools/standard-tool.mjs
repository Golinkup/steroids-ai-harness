/**
 * Standard Tool — Base class for all harness tools
 * Clone from Anthropic + MCP Spec: idempotent, annotated, versioned, agent-readable errors
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';

/**
 * ToolAnnotations - MCP tool annotations
 * @typedef {Object} ToolAnnotations
 * @property {boolean} [readOnlyHint]
 * @property {boolean} [destructiveHint]
 * @property {boolean} [idempotentHint]
 * @property {boolean} [openWorldHint]
 */

/**
 * ToolSchema - Full tool schema for MCP registration
 * @typedef {Object} ToolSchema
 * @property {string} name
 * @property {string} description
 * @property {Object} inputSchema
 * @property {Object} outputSchema
 * @property {ToolAnnotations} annotations
 * @property {string} version
 */

/**
 * ToolResult - Tool execution result
 * @typedef {Object} ToolResult
 * @property {boolean} success
 * @property {any} [data]
 * @property {ToolError} [error]
 * @property {string} requestId
 * @property {string} timestamp
 * @property {number} durationMs
 */

/**
 * ToolError - Agent-actionable error
 * @typedef {Object} ToolError
 * @property {string} code
 * @property {string} message
 * @property {'RETRY'|'FALLBACK'|'ESCALATE'|'ABORT'} agentAction
 * @property {Object} [context]
 * @property {number} [retryAfterMs]
 */

/**
 * ToolContext - Execution context
 * @typedef {Object} ToolContext
 * @property {string} [requestId]
 * @property {string} [sessionId]
 * @property {string} [taskId]
 * @property {number} [step]
 * @property {Object} [metadata]
 */

export class StandardTool {
  // Abstract properties - must be implemented by subclasses
  get name() { throw new Error('name must be implemented by subclass'); }
  get description() { throw new Error('description must be implemented by subclass'); }
  get inputSchema() { throw new Error('inputSchema must be implemented by subclass'); }
  get outputSchema() { throw new Error('outputSchema must be implemented by subclass'); }
  get annotations() { throw new Error('annotations must be implemented by subclass'); }
  get version() { throw new Error('version must be implemented by subclass'); }

  // Optional: dependencies on other tools
  get dependencies() { return []; }

  // Optional: rate limiting
  get rateLimit() { return null; }

  constructor() {
    this.callCounts = new Map();
  }

  // Execute with full contract
  async execute(input, context = {}) {
    const requestId = context.requestId || uuidv4();
    const startTime = Date.now();

    try {
      // Validate input
      const validatedInput = this.validateInput(input);

      // Check rate limit
      if (this.rateLimit) {
        await this.checkRateLimit(requestId);
      }

      // Execute with idempotency
      const result = await this.executeIdempotent(validatedInput, requestId, context);

      // Validate output
      const validatedOutput = this.validateOutput(result);

      return {
        success: true,
        data: validatedOutput,
        requestId,
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - startTime,
      };
    } catch (error) {
      return this.handleError(error, requestId, startTime);
    }
  }

  // Idempotent execution - override in subclass
  async executeIdempotent(input, requestId, context) {
    throw new Error('executeIdempotent must be implemented by subclass');
  }

  // Input validation - override in subclass
  validateInput(input) {
    return input;
  }

  // Output validation - override in subclass
  validateOutput(output) {
    return output;
  }

  // Rate limiting (simple in-memory)
  callCounts = new Map();

  async checkRateLimit() {
    if (!this.rateLimit) return;

    const now = Date.now();
    // Keyed per tool: keying on the per-call requestId gave every call a fresh
    // bucket, so maxCalls was never reached and the map grew forever.
    const key = this.name;
    const record = this.callCounts.get(key);

    if (!record || now - record.windowStart > this.rateLimit.windowMs) {
      for (const [k, r] of this.callCounts) {
        if (now - r.windowStart > this.rateLimit.windowMs) this.callCounts.delete(k);
      }
      this.callCounts.set(key, { count: 1, windowStart: now });
      return;
    }

    if (record.count >= this.rateLimit.maxCalls) {
      throw this.createError('RATE_LIMITED', 'Rate limit exceeded', 'RETRY', {
        retryAfterMs: this.rateLimit.windowMs - (now - record.windowStart),
      });
    }

    record.count++;
  }

  // Error handling for AGENTS (not humans)
  handleError(error, requestId, startTime) {
    const toolError = this.normalizeError(error);
    return {
      success: false,
      error: toolError,
      requestId,
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - startTime,
    };
  }

  normalizeError(error) {
    // Check for validation errors (Zod-like errors with issues array)
    if (error?.issues && Array.isArray(error.issues)) {
      return this.createError(
        'VALIDATION_ERROR',
        `Input validation failed: ${error.issues.map(e => e.message).join(', ')}`,
        'ABORT', // Validation errors should not be retried
        { issues: error.issues }
      );
    }

    if (error instanceof ToolExecutionError) {
      return {
        code: error.code,
        message: error.message,
        agentAction: error.agentAction,
        context: error.context,
        retryAfterMs: error.retryAfterMs,
      };
    }

    if (error instanceof Error) {
      // Classify common errors
      const message = error.message.toLowerCase();
      if (message.includes('timeout') || message.includes('ETIMEDOUT')) {
        return this.createError('TIMEOUT', error.message, 'RETRY', { retryAfterMs: 5000 });
      }
      if (message.includes('connection') || message.includes('ECONNREFUSED')) {
        return this.createError('CONNECTION_ERROR', error.message, 'RETRY', { retryAfterMs: 10000 });
      }
      if (message.includes('unauthorized') || message.includes('401') || message.includes('403')) {
        return this.createError('AUTH_ERROR', error.message, 'ESCALATE');
      }
      if (message.includes('not found') || message.includes('404')) {
        return this.createError('NOT_FOUND', error.message, 'FALLBACK');
      }
      return this.createError('EXECUTION_ERROR', error.message, 'RETRY');
    }

    return this.createError('UNKNOWN_ERROR', String(error), 'RETRY');
  }

  createError(code, message, agentAction, context) {
    return { code, message, agentAction, context };
  }

  // Get full schema for MCP registration
  getSchema() {
    return {
      name: this.name,
      description: this.description,
      inputSchema: this.inputSchema,
      outputSchema: this.outputSchema,
      annotations: this.annotations,
      version: this.version,
    };
  }

  // Get MCP-compatible tool definition
  getMCPDefinition() {
    return {
      name: this.name,
      description: this.description,
      inputSchema: this.inputSchema,
      annotations: this.annotations,
    };
  }
}

// Custom error for tool execution
export class ToolExecutionError extends Error {
  constructor(code, message, agentAction, context, retryAfterMs) {
    super(message);
    this.name = 'ToolExecutionError';
    this.code = code;
    this.agentAction = agentAction;
    this.context = context;
    this.retryAfterMs = retryAfterMs;
  }
}

// Helper to create standard tool errors
export function createToolError(code, message, agentAction = 'RETRY', context) {
  return new ToolExecutionError(code, message, agentAction, context);
}

// Common error creators
export const ToolErrors = {
  validation: (message, context) =>
    createToolError('VALIDATION_ERROR', message, 'ABORT', context),
  notFound: (resource, context) =>
    createToolError('NOT_FOUND', `${resource} not found`, 'FALLBACK', context),
  unauthorized: (context) =>
    createToolError('AUTH_ERROR', 'Authentication required', 'ESCALATE', context),
  forbidden: (context) =>
    createToolError('FORBIDDEN', 'Access denied', 'ESCALATE', context),
  timeout: (operation, context) =>
    createToolError('TIMEOUT', `${operation} timed out`, 'RETRY', context),
  rateLimited: (retryAfterMs, context) =>
    createToolError('RATE_LIMITED', 'Rate limit exceeded', 'RETRY', context, retryAfterMs),
  unavailable: (service, context) =>
    createToolError('SERVICE_UNAVAILABLE', `${service} unavailable`, 'RETRY', context),
  conflict: (resource, context) =>
    createToolError('CONFLICT', `${resource} already exists`, 'FALLBACK', context),
};