/**
 * Graph plan time-budget estimation (ROADMAP B6).
 *
 * Zero-dependency helper used by `graph plan --estimate` (CLI wiring lives in
 * harness/run.mjs, outside this module's ownership) and by
 * GraphEngine#estimatePlan(). Every plan node contributes its own timeout
 * budget: an explicit plan-entry timeout wins, then the registered node's
 * timeout, then the engine/state default (config.verificationTimeout, finally
 * DEFAULT_NODE_TIMEOUT_MS).
 */

export const DEFAULT_NODE_TIMEOUT_MS = 120000;

/** Coerce a numeric/string millisecond budget; null when unset/invalid. */
export function normalizeTimeoutMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return nodeTimeoutMs(value, null);
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

/**
 * Resolve a millisecond timeout budget from an object. Recognizes:
 *   timeoutMs / timeout_ms / budgetMs / budget_ms   (milliseconds)
 *   timeout_s / timeoutSeconds / timeout_seconds    (seconds)
 *   timeout: number                                 (milliseconds)
 *   timeout: { ms | ms_ | seconds | s }              (either unit)
 * Returns fallbackMs when none is declared.
 */
export function nodeTimeoutMs(spec, fallbackMs = null) {
  if (!spec || typeof spec !== 'object') return fallbackMs;
  const candidates = [spec.timeoutMs, spec.timeout_ms, spec.budgetMs, spec.budget_ms];
  for (const candidate of candidates) {
    const ms = normalizeTimeoutMs(candidate);
    if (ms !== null) return ms;
  }
  const seconds = [spec.timeout_s, spec.timeoutSeconds, spec.timeout_seconds];
  for (const candidate of seconds) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const n = Number(candidate);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000);
  }
  if (typeof spec.timeout === 'number' || typeof spec.timeout === 'string') {
    const ms = normalizeTimeoutMs(spec.timeout);
    if (ms !== null) return ms;
  }
  if (spec.timeout && typeof spec.timeout === 'object' && !Array.isArray(spec.timeout)) {
    const t = spec.timeout;
    const ms = normalizeTimeoutMs(t.ms ?? t.ms_ ?? t.milliseconds);
    if (ms !== null) return ms;
    const s = t.seconds ?? t.s ?? t.timeout_s;
    if (s !== undefined && s !== null && s !== '') {
      const n = Number(s);
      if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000);
    }
  }
  return fallbackMs;
}

function resolveSpecLookup(opts = {}) {
  const engine = opts.engine;
  if (typeof opts.getNodeSpec === 'function') return opts.getNodeSpec;
  if (engine && typeof engine.getNodeSpec === 'function') return (name) => engine.getNodeSpec(name);
  const specs = opts.nodeSpecs || opts.nodes;
  if (specs instanceof Map) return (name) => specs.get(name) || null;
  if (specs && typeof specs === 'object') return (name) => specs[name] || null;
  return () => null;
}

function entryTimeout(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return nodeTimeoutMs(entry, null);
}

/**
 * Sum the timeout budgets of every plan node.
 *
 * @param {Array|Object} plan  plan entries (strings or objects) or a state
 * @param {Object} [opts] { engine, getNodeSpec, nodeSpecs, config, defaultTimeoutMs }
 * @returns {{ totalMs:number, totalSeconds:number, count:number,
 *             steps:Array<{index:number, step:number|string, description:string,
 *                          node:string, timeoutMs:number, timeoutSeconds:number,
 *                          source:'plan'|'node'|'default'}> }}
 */
export function estimatePlanBudget(plan = [], opts = {}) {
  const engine = opts.engine || null;
  const entries = Array.isArray(plan)
    ? plan
    : Array.isArray(plan?.task?.plan)
      ? plan.task.plan
      : Array.isArray(plan?.plan)
        ? plan.plan
        : [];
  const getSpec = resolveSpecLookup(opts);
  const config = opts.config || (engine?.getState?.()?.config) || {};
  const defaultMs = normalizeTimeoutMs(opts.defaultTimeoutMs ?? opts.defaultMs)
    ?? normalizeTimeoutMs(config.verificationTimeout)
    ?? DEFAULT_NODE_TIMEOUT_MS;

  const steps = [];
  let totalMs = 0;
  entries.forEach((raw, i) => {
    const entry = typeof raw === 'string' ? { description: raw } : (raw && typeof raw === 'object' ? raw : {});
    const description = String(entry.description ?? entry.name ?? entry.node ?? entry.id ?? `step-${i + 1}`);
    const explicitNode = typeof entry.node === 'string' && entry.node ? entry.node : null;
    const candidateNames = [explicitNode, entry.name, description].filter((v) => typeof v === 'string' && v);
    let nodeName = explicitNode || description;
    let spec = null;
    for (const cand of candidateNames) {
      const found = getSpec(cand);
      if (found) {
        nodeName = cand;
        spec = found;
        break;
      }
    }
    let timeoutMs = entryTimeout(entry);
    let source = 'plan';
    if (timeoutMs === null && spec) {
      timeoutMs = nodeTimeoutMs(spec, null);
      source = 'node';
    }
    if (timeoutMs === null) {
      timeoutMs = defaultMs;
      source = 'default';
    }
    totalMs += timeoutMs;
    steps.push({
      index: i + 1,
      step: entry.step ?? i + 1,
      description,
      node: nodeName,
      timeoutMs,
      timeoutSeconds: timeoutMs / 1000,
      source,
    });
  });

  return {
    totalMs,
    totalSeconds: totalMs / 1000,
    count: steps.length,
    steps,
    nodes: steps,
  };
}

export function estimatePlan(plan, opts = {}) {
  return estimatePlanBudget(plan, opts);
}

/** Human-readable one-line estimate (+ optional per-node breakdown). */
export function formatPlanEstimate(estimate, { verbose = false } = {}) {
  const count = estimate?.count ?? estimate?.steps?.length ?? 0;
  const totalMs = Number(estimate?.totalMs) || 0;
  const seconds = totalMs / 1000;
  const human = Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(2)}s`;
  const head = `Estimated runtime: ${human} (${totalMs}ms across ${count} node${count === 1 ? '' : 's'})`;
  if (!verbose) return head;
  const lines = [head];
  for (const step of estimate.steps || []) {
    const sec = step.timeoutMs / 1000;
    const label = Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(2)}s`;
    lines.push(`  ${step.index}. ${step.description} [${step.node}] ${label} (${step.source})`);
  }
  return lines.join('\n');
}
