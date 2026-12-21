// score-explain.mjs — pure, zero-dep score explanation (ROADMAP V6).
//
// Every contribution is derived from validated rubric weights and evidence.
// A failed/unverifiable/missing check always contributes 0 — explain output
// can never inflate a score, and the total is reconciled to the same
// deterministic arithmetic the verifier uses.

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp01 = (n) => Math.max(0, Math.min(1, n));

function invalidRubric(reason) {
  return { ok: false, error: 'invalid-rubric', reason, total: null, contributions: [], lines: [`invalid rubric: ${reason}`] };
}

/**
 * Validate a structured rubric fail-closed. No silent defaults: missing
 * identity, empty criteria, missing descriptions, duplicate ids and
 * non-positive/non-finite weights are rejected.
 * rubric = { id?/version?, criteria: [{ id, description, weight > 0 }] }
 */
export function validateRubric(rubric) {
  if (!isPlainObject(rubric)) return invalidRubric('rubric must be an object');
  const hasId = typeof rubric.id === 'string' && rubric.id.trim() !== '';
  const hasVersion = (typeof rubric.version === 'string' && rubric.version.trim() !== '') || isFiniteNum(rubric.version);
  if (rubric.id != null && !hasId) return invalidRubric('rubric.id must be a non-empty string');
  if (rubric.version != null && !hasVersion) return invalidRubric('rubric.version must be a non-empty string or finite number');
  if (!hasId && !hasVersion) return invalidRubric('rubric requires an id or version');
  if (!Array.isArray(rubric.criteria) || rubric.criteria.length === 0) {
    return invalidRubric('rubric.criteria must be a non-empty array');
  }
  const seen = new Set();
  const criteria = [];
  for (let i = 0; i < rubric.criteria.length; i++) {
    const c = rubric.criteria[i];
    if (!isPlainObject(c)) return invalidRubric(`criteria[${i}] must be an object`);
    if (typeof c.id !== 'string' || c.id.trim() === '') return invalidRubric(`criteria[${i}].id must be a non-empty string`);
    if (seen.has(c.id)) return invalidRubric(`duplicate criterion id "${c.id}"`);
    if (typeof c.description !== 'string' || c.description.trim() === '') {
      return invalidRubric(`criterion "${c.id}" description must be a non-empty string`);
    }
    if (!isFiniteNum(c.weight) || c.weight <= 0) {
      return invalidRubric(`criterion "${c.id}" weight must be a finite number > 0`);
    }
    seen.add(c.id);
    criteria.push({ id: c.id, description: c.description, weight: c.weight });
  }
  return { ok: true, rubric: { id: hasId ? rubric.id : null, version: hasVersion ? rubric.version : null, criteria } };
}

function normalizeEvidenceEntry(raw) {
  if (typeof raw === 'boolean') return { score: raw ? 1 : 0, note: raw ? 'passed' : 'failed' };
  if (typeof raw === 'number') {
    return isFiniteNum(raw)
      ? { score: clamp01(raw), note: `score ${raw}` }
      : { score: 0, note: 'invalid score — contributes 0' };
  }
  if (!isPlainObject(raw)) return { score: 0, note: 'missing evidence — contributes 0' };
  const status = typeof raw.status === 'string' ? raw.status : null;
  const failed = raw.passed === false || status === 'fail' || status === 'failed'
    || status === 'unverifiable' || status === 'error';
  if (failed) {
    const note = raw.note ?? raw.detail ?? raw.message ?? (status ? `status ${status}` : 'failed');
    // A failed check contributes 0 even if a score was attached.
    return { score: 0, note: String(note) };
  }
  const passed = raw.passed === true || status === 'pass' || status === 'passed';
  if (passed) {
    const score = isFiniteNum(raw.score) ? clamp01(raw.score) : 1;
    const note = raw.note ?? raw.detail ?? raw.message ?? (status ? `status ${status}` : 'passed');
    return { score, note: String(note) };
  }
  if (isFiniteNum(raw.score)) {
    const note = raw.note ?? raw.detail ?? raw.message ?? `score ${raw.score}`;
    return { score: clamp01(raw.score), note: String(note) };
  }
  return { score: 0, note: 'no pass evidence — contributes 0' };
}

function evidenceLookup(input) {
  const map = new Map();
  const add = (id, raw) => {
    if (typeof id !== 'string' || id === '') return;
    map.set(id, normalizeEvidenceEntry(raw));
  };
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!isPlainObject(item)) continue;
      add(item.id ?? item.name ?? item.check, item);
    }
  } else if (isPlainObject(input)) {
    for (const [id, raw] of Object.entries(input)) add(id, raw);
  }
  return map;
}

function judgeLookup(judge) {
  const map = new Map();
  const put = (id, raw) => {
    if (typeof id !== 'string' || id === '') return;
    if (isPlainObject(raw)) {
      const score = isFiniteNum(raw.score) ? clamp01(raw.score) : 0;
      map.set(id, { score, note: raw.note ?? raw.detail ?? `judge score ${score.toFixed(3)}` });
    } else {
      const score = isFiniteNum(raw) ? clamp01(raw) : 0;
      map.set(id, { score, note: `judge score ${score.toFixed(3)}` });
    }
  };
  if (Array.isArray(judge.perCriterion)) {
    for (const item of judge.perCriterion) {
      if (!isPlainObject(item)) continue;
      put(item.id, item);
    }
  } else if (isPlainObject(judge.perCriterion)) {
    for (const [id, raw] of Object.entries(judge.perCriterion)) put(id, raw);
  }
  for (const key of ['perCriterionScores', 'scores']) {
    if (!isPlainObject(judge[key])) continue;
    for (const [id, raw] of Object.entries(judge[key])) {
      if (!map.has(id)) put(id, raw);
    }
  }
  return map;
}

// Set total to the deterministic weighted average, then absorb the tiny
// floating-point residual into the largest contribution so the printed
// contributions sum to the printed total exactly.
function reconcileTotal(contributions, totalWeight) {
  let total = contributions.reduce((sum, c) => sum + c.weight * c.score, 0) / totalWeight;
  if (!isFiniteNum(total)) total = 0;
  total = clamp01(total);
  const sum = contributions.reduce((s, c) => s + c.delta, 0);
  const residual = total - sum;
  if (residual !== 0 && contributions.length) {
    let target = contributions[0];
    for (const c of contributions) if (c.delta > target.delta) target = c;
    target.delta += residual;
  }
  return total;
}

/**
 * Explain a rubric score as ordered weighted contributions.
 * Input: { checks | evidence, rubric, judge? , weights? }
 * - checks/evidence: array or map of { id, passed/status/score, note }.
 * - judge: a structured judge result ({ ok: true, perCriterion: [...] }).
 * - weights: optional per-criterion weight overrides (finite > 0).
 * Deterministic evidence takes precedence over judge scores per criterion.
 * Failed/missing evidence contributes 0.
 */
export function explainScore(input = {}) {
  const { checks, evidence, rubric, judge, weights } = isPlainObject(input) ? input : {};
  const checked = validateRubric(rubric);
  if (!checked.ok) return checked;
  const r = checked.rubric;
  const weightOverrides = new Map();
  if (weights != null) {
    if (!isPlainObject(weights)) {
      return { ok: false, error: 'invalid-weights', reason: 'weights must be an object map', total: null, contributions: [], lines: ['invalid weights: must be an object map'] };
    }
    for (const [id, w] of Object.entries(weights)) {
      if (!isFiniteNum(w) || w <= 0) {
        return { ok: false, error: 'invalid-weights', reason: `weight for "${id}" must be finite > 0`, total: null, contributions: [], lines: [`invalid weights: weight for "${id}" must be finite > 0`] };
      }
      weightOverrides.set(id, w);
    }
  }
  if (judge != null && (!isPlainObject(judge) || judge.ok !== true)) {
    const reason = judge?.reason || judge?.error || 'judge result is not ok';
    return { ok: false, error: 'unverifiable', reason, total: null, contributions: [], lines: [`unverifiable: ${reason}`], rubricId: r.id, rubricVersion: r.version };
  }
  const det = evidenceLookup(checks !== undefined ? checks : evidence);
  let judgeMap = null;
  if (judge != null) {
    judgeMap = judgeLookup(judge);
    if (judgeMap.size === 0) {
      return { ok: false, error: 'unverifiable', reason: 'judge result has no perCriterion scores', total: null, contributions: [], lines: ['unverifiable: judge result has no perCriterion scores'], rubricId: r.id, rubricVersion: r.version };
    }
  }
  const criteria = r.criteria.map((c) => ({ ...c, weight: weightOverrides.get(c.id) ?? c.weight }));
  const totalWeight = criteria.reduce((sum, c) => sum + c.weight, 0);
  const contributions = criteria.map((c, index) => {
    let score = 0;
    let note = 'no evidence — contributes 0';
    let source = 'missing';
    if (det.has(c.id)) {
      const entry = det.get(c.id);
      score = entry.score;
      note = entry.note;
      source = 'evidence';
    } else if (judgeMap) {
      const entry = judgeMap.get(c.id);
      if (entry) {
        score = entry.score;
        note = entry.note;
        source = 'judge';
      } else {
        note = 'missing judge score — contributes 0';
        source = 'judge-missing';
      }
    }
    const share = c.weight / totalWeight;
    return {
      id: c.id,
      description: c.description,
      weight: c.weight,
      weightShare: share,
      score,
      delta: share * score,
      note: String(note),
      source,
      order: index,
    };
  });
  const total = reconcileTotal(contributions, totalWeight);
  const ordered = [...contributions]
    .sort((a, b) => (b.delta - a.delta) || (a.order - b.order))
    .map((c) => ({
      id: c.id,
      description: c.description,
      weight: c.weight,
      weightShare: c.weightShare,
      score: c.score,
      delta: c.delta,
      note: c.note,
      source: c.source,
    }));
  const lines = [
    `total ${total.toFixed(4)}/1.0000 across ${ordered.length} criteria`,
    ...ordered.map((c) => `  ${c.delta >= 0 ? '+' : ''}${c.delta.toFixed(4)}  ${c.id}  weight=${c.weight} score=${c.score.toFixed(3)} — ${c.note}`),
  ];
  return { ok: true, total, contributions: ordered, lines, rubricId: r.id, rubricVersion: r.version };
}

function collectVerifyItems(verifyReport) {
  if (Array.isArray(verifyReport)) return verifyReport;
  if (!isPlainObject(verifyReport)) return [];
  if (Array.isArray(verifyReport.results)) return verifyReport.results;
  if (Array.isArray(verifyReport.checks)) return verifyReport.checks;
  return [];
}

function normalizeStatus(item) {
  if (typeof item.status === 'string') {
    const s = item.status.toLowerCase();
    if (s === 'pass' || s === 'passed') return 'pass';
    if (s === 'fail' || s === 'failed') return 'fail';
    return s;
  }
  if (item.passed === true) return 'pass';
  return 'fail';
}

/**
 * Deterministic breakdown of `eval code`: every contract check contributes
 * 1/n when it passed and 0 when it failed/unverifiable/missing. total equals
 * passed/totalChecks exactly — the same arithmetic as verifyContract's verdict.
 * Accepts a verifyContract report ({ verdict, results }), a run.mjs code
 * checks array ({ checks: [{ name, passed, detail }] }), or a bare array.
 */
export function explainCodeEval({ contract, verifyReport } = {}) {
  const items = collectVerifyItems(verifyReport);
  if (!items.length) {
    return {
      ok: false, error: 'unverifiable', reason: 'no verification results to explain',
      verdict: 'UNVERIFIABLE', total: null, contributions: [],
      lines: ['eval code explain: unverifiable — no verification results to explain'],
    };
  }
  const contractChecks = Array.isArray(contract?.checks) ? contract.checks.filter(isPlainObject) : [];
  const byId = new Map(contractChecks.filter((c) => typeof c.id === 'string').map((c) => [c.id, c]));
  const seen = new Set();
  const rows = [];
  for (const item of items) {
    if (!isPlainObject(item)) continue;
    const id = (typeof item.id === 'string' && item.id)
      || (typeof item.name === 'string' && item.name)
      || (typeof item.check === 'string' && item.check)
      || `check-${rows.length + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const status = normalizeStatus(item);
    const passed = status === 'pass';
    const meta = byId.get(id);
    const detail = item.detail ?? item.note ?? item.message ?? (meta?.run ? `run: ${meta.run}` : '');
    rows.push({ id, passed, status, detail: String(detail ?? '') });
  }
  if (!rows.length) {
    return {
      ok: false, error: 'unverifiable', reason: 'no verification results to explain',
      verdict: 'UNVERIFIABLE', total: null, contributions: [],
      lines: ['eval code explain: unverifiable — no verification results to explain'],
    };
  }
  const n = rows.length;
  const contributions = rows.map((r) => ({
    id: r.id,
    weight: 1,
    score: r.passed ? 1 : 0,
    delta: r.passed ? 1 / n : 0,
    passed: r.passed,
    status: r.status,
    note: r.passed ? (r.detail || 'passed') : `${r.status}${r.detail ? `: ${r.detail}` : ''} — contributes 0`,
    detail: r.detail,
  }));
  const total = reconcileTotal(contributions, n);
  const passedCount = rows.filter((r) => r.passed).length;
  const verdict = passedCount === n ? 'PASS' : 'FAIL';
  const lines = [
    `eval code explain: ${verdict} (${passedCount}/${n} checks passed, score ${total.toFixed(4)}/1.0000)`,
    ...contributions.map((c) => `  ${c.passed ? '✓' : '✗'} ${c.delta >= 0 ? '+' : ''}${c.delta.toFixed(4)}  ${c.id} — ${c.note}`),
  ];
  return { ok: true, verdict, total, passed: passedCount, totalChecks: n, contributions, lines };
}

/** CLI-ready formatter for `run.mjs eval code --explain`. */
export function runCodeExplainCli({ contract, verifyReport, json = false } = {}) {
  const explained = explainCodeEval({ contract, verifyReport });
  if (!explained.ok) {
    return { exitCode: 3, stdout: '', stderr: `eval code --explain: unverifiable — ${explained.reason}` };
  }
  if (json) {
    return { exitCode: explained.verdict === 'PASS' ? 0 : 1, stdout: JSON.stringify(explained, null, 2), stderr: '' };
  }
  return { exitCode: explained.verdict === 'PASS' ? 0 : 1, stdout: explained.lines.join('\n'), stderr: '' };
}
