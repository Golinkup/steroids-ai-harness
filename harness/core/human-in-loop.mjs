/**
 * Human-in-the-Loop — Approval gates as first-class graph edges
 * Clone from LangGraph: human approval as explicit graph node with async resolution
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const APPROVE_WORDS = new Set(['approve', 'approved', 'yes', 'true', 'ok', 'continue', 'allow', 'accept', 'skip', 'pass']);
const REJECT_WORDS = new Set(['reject', 'rejected', 'no', 'false', 'deny', 'denied', 'abort', 'cancel', 'stop', 'decline']);

/**
 * Normalize a human answer (string, boolean, inline object, or answer file
 * JSON) into an ApprovalResolution. Returns null when there is no answer.
 */
export function normalizeHumanAnswer(answer, options = []) {
  if (answer == null) return null;
  if (answer && typeof answer === 'object' && !Array.isArray(answer)) {
    if (answer.answer !== undefined && answer.answer !== null && answer.answer !== '') {
      return normalizeHumanAnswer(answer.answer, options);
    }
    if (answer.response !== undefined && answer.response !== null && answer.response !== '') {
      return normalizeHumanAnswer(answer.response, options);
    }
    if (answer.resolution !== undefined && answer.resolution !== null && answer.resolution !== '') {
      return normalizeHumanAnswer(answer.resolution, options);
    }
    if (typeof answer.approved === 'boolean') {
      const option = answer.option ?? answer.value ?? answer.choice ?? (answer.approved ? 'approve' : 'reject');
      return {
        approved: answer.approved,
        option: String(option),
        reason: answer.reason ?? answer.resolution,
        resolver: answer.resolver || 'question-file',
      };
    }
    if (typeof answer.approved === 'string') {
      return normalizeHumanAnswer(answer.approved, options);
    }
    const choice = answer.option ?? answer.value ?? answer.choice;
    if (typeof choice === 'string' && choice.trim()) {
      const res = normalizeHumanAnswer(choice, options);
      if (res && !res.reason && answer.reason) res.reason = answer.reason;
      if (res && answer.resolver) res.resolver = answer.resolver;
      return res;
    }
    return null;
  }
  if (typeof answer === 'boolean') {
    return { approved: answer, option: answer ? 'approve' : 'reject', resolver: 'question-file' };
  }
  const raw = String(answer).trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (APPROVE_WORDS.has(lower)) return { approved: true, option: lower, resolver: 'question-file' };
  if (REJECT_WORDS.has(lower)) return { approved: false, option: lower, resolver: 'question-file' };
  const list = Array.isArray(options) ? options : [];
  const hit = list.find((o) =>
    String(o?.value ?? '').toLowerCase() === lower || String(o?.label ?? '').toLowerCase() === lower);
  if (hit) {
    const val = String(hit.value ?? hit.label ?? raw);
    const approved = !REJECT_WORDS.has(val.toLowerCase()) &&
      !REJECT_WORDS.has(String(hit.label ?? '').toLowerCase());
    return { approved, option: val, reason: hit.description, resolver: 'question-file' };
  }
  // Unknown custom answer: explicit negative words reject, everything else is
  // an affirmative option value the caller supplied.
  const negative = /^(?:no\b|not\b|nope\b|deny|reject|decline|abort|cancel|stop)/i.test(raw);
  return { approved: !negative, option: raw, resolver: 'question-file' };
}

/** Read a question JSON file; returns null when absent/unreadable. */
export function readQuestionFile(file) {
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function answerFromObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  for (const key of ['answer', 'response', 'resolution', 'choice', 'decision']) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
  }
  if (typeof obj.approved === 'boolean' || typeof obj.approved === 'string') return obj;
  if (typeof obj.option === 'string' && obj.option.trim()) return obj;
  return null;
}

/**
 * Find an answer for a question file. Supports:
 *   - inline `answer`/`response`/`approved`/`option` in the question file
 *   - sibling `<id>.answer.json` (or `<file>.answer.json`)
 *   - sibling plain-text `<id>.answer` (or `<file>.answer`)
 * Returns the raw answer (normalize with normalizeHumanAnswer) or null.
 */
export function readQuestionAnswer(file, id = null) {
  if (!file) return null;
  const main = readQuestionFile(file);
  const inline = answerFromObject(main);
  if (inline != null) return inline;
  const base = file.endsWith('.json') ? file.slice(0, -'.json'.length) : file;
  const stem = id || base.split('/').pop();
  const dir = dirname(file);
  const siblings = [
    `${base}.answer.json`,
    `${base}.answer`,
    `${file}.answer.json`,
    `${file}.answer`,
    `${dir}/${stem}.answer.json`,
    `${dir}/${stem}.answer`,
  ];
  for (const candidate of siblings) {
    try {
      const text = readFileSync(candidate, 'utf8').trim();
      if (!text) continue;
      if (candidate.endsWith('.json')) {
        const parsed = JSON.parse(text);
        const raw = answerFromObject(parsed) ?? parsed;
        if (raw != null) return raw;
      } else {
        return text;
      }
    } catch { /* try next candidate */ }
  }
  return null;
}

/**
 * Write the human question file atomically. Existing answer fields in the
 * file are preserved so a human can edit the same file in place.
 */
export function writeQuestionFile(file, request, extra = {}) {
  if (!file) throw new Error('writeQuestionFile: file path required');
  if (!request || !request.id) throw new Error('writeQuestionFile: request with id required');
  mkdirSync(dirname(file), { recursive: true });
  const existing = readQuestionFile(file) || {};
  const payload = {
    ...existing,
    id: request.id,
    type: 'question',
    node: request.node ?? extra.node ?? existing.node,
    step: request.step ?? existing.step,
    question: request.question ?? request.reason ?? existing.question,
    reason: request.reason ?? request.question ?? existing.reason,
    context: request.context ?? existing.context ?? {},
    options: request.options ?? existing.options ?? [],
    status: request.status ?? existing.status ?? 'pending',
    requestedAt: request.requestedAt ?? existing.requestedAt,
    expiresAt: request.expiresAt ?? existing.expiresAt,
    ...extra,
  };
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
  renameSync(tmp, file);
  return file;
}

/** Record an answer into the question file (helper for CLI/humans/tests). */
export function answerQuestionFile(file, answer, { resolver = 'human' } = {}) {
  if (!file) throw new Error('answerQuestionFile: file path required');
  const existing = readQuestionFile(file) || {};
  const answeredAt = new Date().toISOString();
  const resolution = normalizeHumanAnswer(answer, existing.options);
  const payload = {
    ...existing,
    status: resolution ? (resolution.approved ? 'approved' : 'rejected') : existing.status,
    answer,
    ...(resolution ? {
      approved: resolution.approved,
      option: resolution.option,
      resolvedAt: answeredAt,
      resolver: resolution.resolver || resolver,
    } : {}),
  };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
  renameSync(tmp, file);
  return payload;
}

/** Persist a resolution back into an existing question file, if present. */
export function markQuestionResolved(file, approval, resolution) {
  if (!file) return;
  const existing = readQuestionFile(file);
  if (!existing) return;
  try {
    const payload = {
      ...existing,
      status: approval.status,
      resolvedAt: approval.resolvedAt || new Date().toISOString(),
      resolver: approval.resolver || resolution?.resolver,
      resolution: approval.resolution ?? resolution?.option,
      approved: approval.status === 'approved',
    };
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
    renameSync(tmp, file);
  } catch { /* question file is advisory state; state.approvals is truth */ }
}

/**
 * ApprovalRequest - approval request from graph
 * @typedef {Object} ApprovalRequest
 * @property {string} id
 * @property {number} step
 * @property {string} reason
 * @property {unknown} context
 * @property {ApprovalOption[]} options
 * @property {string} requestedAt
 * @property {string} [expiresAt]
 * @property {'pending'|'approved'|'rejected'|'expired'} status
 * @property {string} [resolvedAt]
 * @property {string} [resolver]
 * @property {string} [resolution]
 */

/**
 * ApprovalOption - approval option
 * @typedef {Object} ApprovalOption
 * @property {string} label
 * @property {string} value
 * @property {string} [description]
 * @property {boolean} [recommended]
 */

/**
 * ApprovalHandler - handler function type
 * @typedef {Function} ApprovalHandler
 * @param {ApprovalRequest} request
 * @returns {Promise<ApprovalResolution>}
 */

/**
 * ApprovalResolution - approval resolution
 * @typedef {Object} ApprovalResolution
 * @property {boolean} approved
 * @property {string} [option]
 * @property {string} [reason]
 * @property {string} resolver
 */

export class HumanInLoop {
  constructor() {
    this.pendingApprovals = new Map();
    this.waiters = new Map(); // requestId -> [{ resolve, reject, timer }]
    this.handlers = [];
    this.defaultTimeout = 3600000; // 1 hour
  }

  // Register an approval handler (e.g., CLI prompt, webhook, UI callback)
  registerHandler(handler) {
    this.handlers.push(handler);
  }

  // Create a pending approval request without waiting for a resolution. Used
  // by graph human nodes that pause and write a question file instead of
  // blocking the process.
  createRequest(state, step, reason, context, options, timeoutMs, existingId = null, extra = {}) {
    options = options || [
      { label: 'Approve', value: 'approve', recommended: true },
      { label: 'Reject', value: 'reject' },
      { label: 'Skip', value: 'skip' },
    ];
    timeoutMs = timeoutMs || this.defaultTimeout;

    const request = {
      id: existingId || uuidv4(),
      step,
      reason,
      context,
      options,
      requestedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + timeoutMs).toISOString(),
      status: 'pending',
      ...extra,
    };

    if (!Array.isArray(state.approvals)) state.approvals = [];
    // Add to state once: a node handling an existing pending approval must not
    // push a second entry that nobody will ever resolve.
    const existing = state.approvals.find((a) => a.id === request.id);
    if (existing) {
      Object.assign(existing, { status: 'pending', requestedAt: request.requestedAt, ...extra });
    } else {
      state.approvals.push({
        id: request.id,
        step,
        reason,
        status: 'pending',
        requestedAt: request.requestedAt,
        ...extra,
      });
    }

    this.pendingApprovals.set(request.id, request);
    return request;
  }

  // Rebuild an in-memory request from a persisted state approval after a
  // restart; existing pending requests are returned untouched.
  ensureRequest(approval) {
    if (!approval?.id) throw new Error('ensureRequest: approval with id required');
    const existing = this.pendingApprovals.get(approval.id);
    if (existing) return existing;
    const request = {
      id: approval.id,
      step: approval.step,
      reason: approval.reason,
      question: approval.question ?? approval.reason,
      context: approval.context || {},
      options: approval.options || [],
      node: approval.node,
      requestedAt: approval.requestedAt || new Date().toISOString(),
      expiresAt: approval.expiresAt || new Date(Date.now() + this.defaultTimeout).toISOString(),
      status: approval.status || 'pending',
      resolver: approval.resolver,
      resolution: approval.resolution,
      resolvedAt: approval.resolvedAt,
    };
    this.pendingApprovals.set(request.id, request);
    return request;
  }

  // Request approval (called from graph node)
  async requestApproval(state, step, reason, context, options, timeoutMs, existingId = null) {
    const request = this.createRequest(state, step, reason, context, options, timeoutMs, existingId);

    // Try handlers in order until one resolves
    for (const handler of this.handlers) {
      try {
        const resolution = await handler(request);
        return this.resolve(request.id, resolution);
      } catch (error) {
        // Handler failed, try next
        console.warn(`Approval handler failed: ${error}`);
      }
    }

    // No handler resolved - wait for external resolution
    return this.waitForResolution(request.id);
  }

  // Resolve approval (called by external system)
  resolve(requestId, resolution) {
    const request = this.pendingApprovals.get(requestId);
    if (!request) throw new Error(`Approval ${requestId} not found`);

    request.status = resolution.approved ? 'approved' : 'rejected';
    request.resolvedAt = new Date().toISOString();
    request.resolver = resolution.resolver;
    request.resolution = resolution.option || resolution.reason;

    // Keep the entry long enough for waiters to observe the status; deleting
    // it here rejected every waiter with "Approval request removed".
    this.flushWaiters(requestId);
    this.pruneResolved();

    return resolution;
  }

  // Bound the resolved-approval history without touching pending requests.
  pruneResolved(keep = 100) {
    const resolved = [...this.pendingApprovals.entries()].filter(([, r]) => r.status !== 'pending');
    for (const [id] of resolved.slice(0, Math.max(0, resolved.length - keep))) {
      this.pendingApprovals.delete(id);
    }
  }

  // Wait for external resolution. Event-driven: resolve()/cancel() settle the
  // promise directly, so there is no polling interval and no lost resolution.
  async waitForResolution(requestId) {
    const request = this.pendingApprovals.get(requestId);
    if (!request) throw new Error(`Approval ${requestId} not found`);
    if (request.status !== 'pending') return this.resolutionOf(request);

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      const remaining = Math.max(0, new Date(request.expiresAt).getTime() - Date.now());
      entry.timer = setTimeout(() => {
        request.status = 'expired';
        this.flushWaiters(requestId);
      }, remaining);
      entry.timer.unref?.();
      const list = this.waiters.get(requestId) || [];
      list.push(entry);
      this.waiters.set(requestId, list);
    });
  }

  resolutionOf(request) {
    return {
      approved: request.status === 'approved',
      option: request.resolution,
      reason: request.resolution,
      resolver: request.resolver || 'external',
    };
  }

  flushWaiters(requestId) {
    const request = this.pendingApprovals.get(requestId);
    const list = this.waiters.get(requestId) || [];
    this.waiters.delete(requestId);
    for (const waiter of list) {
      clearTimeout(waiter.timer);
      if (request && (request.status === 'approved' || request.status === 'rejected')) {
        waiter.resolve(this.resolutionOf(request));
      } else {
        waiter.reject(new Error(request?.status === 'expired' ? 'Approval expired' : 'Approval request removed'));
      }
    }
  }

  // Get pending approvals
  getPending() {
    return Array.from(this.pendingApprovals.values()).filter(a => a.status === 'pending');
  }

  // Get approval by ID
  getApproval(id) {
    return this.pendingApprovals.get(id);
  }

  // Cancel approval
  cancel(requestId, reason) {
    const request = this.pendingApprovals.get(requestId);
    if (request) {
      request.status = 'rejected';
      request.resolution = reason;
      request.resolvedAt = new Date().toISOString();
      // Marked, not deleted: waiters must see the terminal status.
      this.flushWaiters(requestId);
      this.pruneResolved();
    }
  }
}

// Standard approval handlers

// CLI handler (for terminal use)
export function createCLIHandler() {
  return async (request) => {
    const readline = await import('readline');
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    return new Promise((resolve) => {
      console.log('\n=== APPROVAL REQUIRED ===');
      console.log(`Step: ${request.step}`);
      console.log(`Reason: ${request.reason}`);
      console.log(`Context: ${JSON.stringify(request.context, null, 2)}`);
      console.log('\nOptions:');
      request.options.forEach((opt, i) => {
        const rec = opt.recommended ? ' (recommended)' : '';
        console.log(`  ${i + 1}. ${opt.label}${rec} - ${opt.description || opt.value}`);
      });

      rl.question('\nChoice (number or value): ', (answer) => {
        rl.close();
        const num = parseInt(answer, 10);
        let option = answer;
        if (!isNaN(num) && num > 0 && num <= request.options.length) {
          option = request.options[num - 1].value;
        }
        const opt = request.options.find(o => o.value === option);
        resolve({
          // 'continue' is the recommended option the prompt offers; treating it
          // as a rejection recorded the recommended choice as a refusal.
          approved: ['approve', 'continue', 'skip'].includes(option),
          option,
          reason: opt?.description,
          resolver: 'cli',
        });
      });
    });
  };
}

// Webhook handler (for external systems)
export function createWebhookHandler(webhookUrl, secret) {
  return async (request) => {
    const payload = {
      approvalId: request.id,
      step: request.step,
      reason: request.reason,
      context: request.context,
      options: request.options,
      callbackUrl: `${process.env.HARNESS_CALLBACK_URL}/approval/${request.id}`,
    };

    const headers = {
      'Content-Type': 'application/json',
    };
    if (secret) {
      headers['X-Harness-Signature'] = secret; // Would sign properly in production
    }

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw new Error(`Webhook failed: ${response.status}`);
    }

    // Webhook should call back to /approval/:id endpoint
    // This handler just fires and forgets; resolution comes via callback
    return new Promise((resolve) => {
      // Would wait for callback in real implementation
      setTimeout(() => resolve({
        approved: false,
        reason: 'Waiting for webhook callback',
        resolver: 'webhook',
      }), 5000);
    });
  };
}

// Auto-approve handler (for CI/unattended runs)
export function createAutoApproveHandler(rules) {
  return async (request) => {
    for (const rule of rules) {
      if (rule.condition(request)) {
        return {
          approved: rule.action !== 'reject',
          option: rule.action,
          reason: `Auto-${rule.action} by rule`,
          resolver: 'auto',
        };
      }
    }
    // No rule matched - reject by default in CI
    return {
      approved: false,
      option: 'reject',
      reason: 'No auto-approve rule matched',
      resolver: 'auto',
    };
  };
}

// Graph node for human approval
export async function humanApprovalNode(state, humanInLoop) {
  const approval = state.approvals.find(a => a.status === 'pending');
  if (!approval) return {};

  // After a restart/resume the in-memory map is empty. Rebuild the request
  // from the persisted approval instead of returning {} and stalling forever.
  let request = humanInLoop.getApproval(approval.id);
  if (!request) {
    request = {
      id: approval.id,
      step: approval.step,
      reason: approval.reason,
      context: {},
      options: [],
      requestedAt: approval.requestedAt || new Date().toISOString(),
      expiresAt: new Date(Date.now() + humanInLoop.defaultTimeout).toISOString(),
      status: 'pending',
    };
    humanInLoop.pendingApprovals.set(approval.id, request);
  }

  // Check if already resolved externally
  if (request.status !== 'pending') {
    return {
      approvals: state.approvals.map(a =>
        a.id === approval.id ? { ...a, status: request.status, resolvedAt: request.resolvedAt, resolver: request.resolver } : a
      ),
    };
  }

  // Request approval (will block until resolved)
  const resolution = await humanInLoop.requestApproval(
    state,
    approval.step,
    approval.reason,
    { gateVerdict: state.gate.verdict, gateScore: state.gate.score },
    [
      { label: 'Continue', value: 'continue', recommended: true, description: 'Proceed with next step' },
      { label: 'Retry Step', value: 'retry', description: 'Re-run the failed step' },
      { label: 'Skip Step', value: 'skip', description: 'Skip this step and continue' },
      { label: 'Abort', value: 'abort', description: 'Stop the entire task' },
    ],
    undefined,
    approval.id,
  );

  // Update approval in state
  return {
    approvals: state.approvals.map(a =>
      a.id === approval.id
        ? { ...a, status: resolution.approved ? 'approved' : 'rejected', resolvedAt: new Date().toISOString(), resolver: resolution.resolver, resolution: resolution.reason }
        : a
    ),
    // Add resolution to task context for next step
    task: {
      ...state.task,
      plan: state.task.plan.map((step, i) =>
        i === approval.step ? { ...step, metadata: { ...step.metadata, approvalResolution: resolution } } : step
      ),
    },
  };
}

// Helper to check if human approval is needed
export function needsHumanApproval(state) {
  return state.approvals.some(a => a.status === 'pending');
}

// Helper to get pending approval for UI
export function getPendingApproval(state) {
  const approval = state.approvals.find(a => a.status === 'pending');
  return approval || null;
}