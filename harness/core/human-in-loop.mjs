/**
 * Human-in-the-Loop — Approval gates as first-class graph edges
 * Clone from LangGraph: human approval as explicit graph node with async resolution
 * No external dependencies - uses stdlib only
 */
import { randomUUID as uuidv4 } from 'node:crypto';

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

  // Request approval (called from graph node)
  async requestApproval(state, step, reason, context, options, timeoutMs, existingId = null) {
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
    };

    // Add to state once: a node handling an existing pending approval must not
    // push a second entry that nobody will ever resolve.
    const existing = state.approvals.find((a) => a.id === request.id);
    if (existing) {
      Object.assign(existing, { status: 'pending', requestedAt: request.requestedAt });
    } else {
      state.approvals.push({
        id: request.id,
        step,
        reason,
        status: 'pending',
        requestedAt: request.requestedAt,
      });
    }

    this.pendingApprovals.set(request.id, request);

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