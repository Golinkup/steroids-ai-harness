/**
 * Graph node mini-contracts — execute a node's own checks with the real
 * done-contract verification engine (read-only import; verify.mjs is owned by
 * the done-contract layer). Zero dependencies beyond node: builtins and the
 * repo's own modules.
 */
import { normalize } from '../done/contract.mjs';
import { verifyContract } from '../done/verify.mjs';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Turn whatever a node declares as its checks into a normalized done-contract
 * check list. Accepts:
 *   - an array of contract checks (strings are treated as `run` commands)
 *   - a contract-shaped object `{ checks, limits }`
 *   - a function `(state) => checks` (sync or async)
 * Returns `null` when the node declares no checks.
 */
export async function prepareNodeChecks(spec, { state, nodeName = 'node' } = {}) {
  let value = spec;
  if (typeof value === 'function') value = await value(state);
  if (value == null) return null;

  let limits;
  let checks;
  if (Array.isArray(value)) {
    checks = value;
  } else if (isPlainObject(value) && Array.isArray(value.checks)) {
    checks = value.checks;
    limits = value.limits;
  } else if (isPlainObject(value) && typeof value.run === 'string') {
    checks = [value];
  } else if (typeof value === 'string') {
    checks = [value];
  } else {
    throw new Error(`Node "${nodeName}" checks must be an array, {checks}, a check object, a string, or a function`);
  }

  if (checks.length === 0) return null;
  const normalizedChecks = checks.map((check, i) =>
    typeof check === 'string' ? { id: `${nodeName}-check-${i + 1}`, run: check } : check
  );
  const raw = limits === undefined ? { checks: normalizedChecks } : { checks: normalizedChecks, limits };
  const normalized = normalize(raw);
  if (!normalized.ok) {
    throw new Error(`Node "${nodeName}" has invalid checks: ${normalized.errors.join('; ')}`);
  }
  return normalized.contract;
}

/** Compact summary safe to keep in graph state/checkpoints. */
export function summarizeCheckReport(report, nodeName) {
  return {
    node: nodeName,
    verdict: report.verdict,
    startedAt: report.startedAt,
    ms: report.ms,
    results: report.results.map((r) => ({
      id: r.id,
      type: r.type,
      status: r.status,
      detail: r.detail,
      ms: r.ms,
    })),
  };
}

/**
 * Run a node's checks through verifyContract and return its report, or null
 * when the node has no checks.
 */
export async function runNodeChecks(nodeName, checksSpec, { root = process.cwd(), state } = {}) {
  const contract = await prepareNodeChecks(checksSpec, { state, nodeName });
  if (!contract) return null;
  const report = await verifyContract(contract, root);
  return { ...report, node: nodeName };
}

export function describeCheckFailure(report) {
  if (!report) return '';
  const failed = (report.results || []).filter((r) => r.status !== 'pass');
  if (!failed.length) return report.verdict;
  return failed.map((r) => `${r.id}: ${r.detail}`).join('; ');
}
