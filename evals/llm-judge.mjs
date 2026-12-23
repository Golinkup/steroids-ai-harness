// llm-judge.mjs — Vega-routed LLM judge (V1) with structured rubrics and
// score explanation (V6). All judging goes through the local Laya/Vega
// gateway (`askChoice` from harness/core/laya-core.mjs); there is no direct
// external provider fetch and no key-based fallback. Any unavailable/refused/
// withheld verdict fails closed with { ok: false, error: 'unverifiable' }
// and NEVER returns a score.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askChoice } from '../harness/core/laya-core.mjs';
import { acceptVegaChoice } from '../harness/core/orchestrator-core.mjs';
import { validateRubric, explainScore } from './score-explain.mjs';

export { validateRubric };

const clamp01 = (n) => Math.max(0, Math.min(1, n));

function failJudge(error, reason) {
  return { ok: false, error, reason, model: 'vega' };
}

/** Health preflight: Vega must be the loaded engine, not classic. */
export async function checkVegaHealth({ port, timeoutMs = 1200 } = {}) {
  const p = port ?? Number(process.env.LOCAL_JEV_PORT || 8766);
  const url = `http://127.0.0.1:${p}/health`;
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    return { ok: false, reason: `vega-unavailable (${String(e?.message || e)})` };
  }
  if (!res.ok) return { ok: false, reason: `vega-unavailable (HTTP ${res.status})` };
  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, reason: 'vega-unavailable (malformed /health JSON)' };
  }
  if (data?.status != null && data.status !== 'ok') {
    return { ok: false, reason: `vega-unavailable (health status ${String(data.status)})` };
  }
  const loaded = Array.isArray(data?.loaded) ? data.loaded : [];
  if (!loaded.includes('vega')) {
    return { ok: false, reason: `vega-not-loaded (loaded: [${loaded.join(', ')}])` };
  }
  return { ok: true };
}

/**
 * Judge a task output against a validated structured rubric via Vega.
 * `ask` is injectable for tests; the default is laya-core askChoice, which
 * POSTs model:'vega' to the local /v1/systemone gateway. When `ask` is
 * injected without a `healthCheck`, the caller owns gateway verification.
 * Returns { ok:true, model:'vega', rubricId, rubricVersion, perCriterion,
 * score, scorePercent, confidence, explanation, ... } or
 * { ok:false, error:'invalid-rubric'|'unverifiable', reason } with no score.
 */
export async function judgeWithRubric(opts = {}) {
  const {
    rubric,
    task = '',
    output = '',
    trajectory = '',
    question = 'judge',
    timeoutMs = 15000,
    minConfidence = 0.5,
    port,
  } = opts;
  const checked = validateRubric(rubric);
  if (!checked.ok) return failJudge('invalid-rubric', checked.reason);
  const r = checked.rubric;
  const criteria = {};
  for (const c of r.criteria) criteria[c.id] = `${c.description} (weight ${c.weight})`;
  const stateText = [
    'Evaluate the agent output against the rubric criteria. Choose the criterion best supported by the evidence.',
    `TASK:\n${String(task ?? '')}`,
    `OUTPUT:\n${String(output ?? '')}`,
    trajectory ? `TRAJECTORY:\n${String(trajectory)}` : '',
  ].filter(Boolean).join('\n\n');

  const injectedAsk = typeof opts.ask === 'function';
  const askFn = injectedAsk ? opts.ask : askChoice;
  const healthFn = typeof opts.healthCheck === 'function'
    ? opts.healthCheck
    : (injectedAsk ? null : () => checkVegaHealth({ port }));
  if (healthFn) {
    let health;
    try {
      health = await healthFn();
    } catch (e) {
      return failJudge('unverifiable', `vega health check failed: ${String(e?.message || e)}`);
    }
    if (!health || health.ok !== true) return failJudge('unverifiable', health?.reason || 'vega unavailable');
  }

  let raw;
  try {
    raw = await askFn({
      stateText,
      instructions: 'Choose the rubric criterion best supported by the evidence. Return calibrated probabilities over the rubric criteria.',
      criteria,
      question,
      model: 'vega',
      timeoutMs,
      fastFail: !injectedAsk,
    });
  } catch (e) {
    return failJudge('unverifiable', `vega call failed: ${String(e?.message || e)}`);
  }
  if (!raw || typeof raw !== 'object') return failJudge('unverifiable', 'no answer from vega');
  if (raw.error) return failJudge('unverifiable', `vega transport error: ${raw.error}`);
  if (raw.fallback === true) return failJudge('unverifiable', 'vega fallback response is not a judge verdict');
  if (raw.withheld === true) return failJudge('unverifiable', 'vega withheld verdict');
  if (raw.abstain === true) return failJudge('unverifiable', 'vega abstained');
  if (raw.unbound === true) return failJudge('unverifiable', 'vega unbound');
  const accepted = acceptVegaChoice(raw, { minConfidence, validChoices: r.criteria.map((c) => c.id) });
  if (!accepted.ok) {
    const why = accepted.why || 'rejected';
    const reason = why.startsWith('route-') || why === 'no-route-fields'
      ? `vega-gated (${why})`
      : `vega verdict withheld (${why})`;
    return failJudge('unverifiable', reason);
  }
  const probs = raw.probabilities;
  if (!probs || typeof probs !== 'object' || Array.isArray(probs)) {
    return failJudge('unverifiable', 'vega probabilities missing');
  }
  const perCriterion = [];
  let weighted = 0;
  let totalWeight = 0;
  for (const c of r.criteria) {
    if (!Object.prototype.hasOwnProperty.call(probs, c.id)) {
      return failJudge('unverifiable', `vega probabilities missing for criterion "${c.id}"`);
    }
    const p = probs[c.id];
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
      return failJudge('unverifiable', `vega probability invalid for criterion "${c.id}"`);
    }
    weighted += c.weight * p;
    totalWeight += c.weight;
    perCriterion.push({
      id: c.id,
      description: c.description,
      weight: c.weight,
      score: p,
      note: `Vega probability ${p.toFixed(4)}`,
    });
  }
  const score = clamp01(weighted / totalWeight);
  const confidence = clamp01(Number(raw.confidence) || 0);
  const choice = raw.choice;
  const top = perCriterion.reduce((best, c) => (c.score > best.score ? c : best), perCriterion[0]);
  const explanation = `Vega chose "${choice}" (route ${raw.route}, confidence ${confidence.toFixed(3)}); weighted rubric score ${score.toFixed(4)} over ${perCriterion.length} criteria (top: ${top.id}=${top.score.toFixed(4)}).`;
  return {
    ok: true,
    model: 'vega',
    rubricId: r.id,
    rubricVersion: r.version,
    perCriterion,
    score,
    scorePercent: Math.round(score * 10000) / 100,
    confidence,
    explanation,
    choice,
    route: raw.route ?? null,
    predictionSet: raw.predictionSet ?? raw.prediction_set ?? null,
    probabilities: { ...probs },
  };
}

/** Back-compatible judge class: defaults to Vega-only, requires a rubric. */
export class LLMJudge {
  constructor(config = {}) {
    this.config = { ...config };
    this.calibrated = false;
  }
  async judge(caseDef = {}, execution = {}, opts = {}) {
    const started = Date.now();
    const task = caseDef.description ?? caseDef.name ?? caseDef.task ?? '';
    let output;
    if (execution && typeof execution === 'object' && 'output' in execution) {
      output = typeof execution.output === 'string' ? execution.output : JSON.stringify(execution.output);
    } else {
      output = typeof execution === 'string' ? execution : JSON.stringify(execution ?? '');
    }
    const trajectory = execution?.trajectory ? JSON.stringify(execution.trajectory) : '';
    const rubric = opts.rubric ?? caseDef.rubric ?? this.config.rubric;
    const res = await judgeWithRubric({
      rubric,
      task,
      output,
      trajectory,
      ask: opts.ask ?? this.config.ask,
      healthCheck: opts.healthCheck ?? this.config.healthCheck,
      timeoutMs: opts.timeoutMs ?? this.config.timeoutMs,
      minConfidence: opts.minConfidence ?? this.config.minConfidence,
      question: opts.question ?? this.config.question,
      port: opts.port ?? this.config.port,
    });
    return {
      judgeModel: 'vega',
      calibrated: false,
      ...res,
      ...(res.ok ? { reasoning: res.explanation } : {}),
      latencyMs: Date.now() - started,
    };
  }
  getCalibrationStatus() {
    return { calibrated: false, agreementRate: 0, selfConsistency: 0 };
  }
}

// ========== Pairwise Comparison Judge (Vega-routed, fail-closed) ==========
export class PairwiseLLMJudge {
  constructor(judge = {}) {
    this.judge = judge ?? {};
  }
  async compare(caseDef = {}, outputA, outputB) {
    const injectedAsk = typeof this.judge.ask === 'function';
    const askFn = injectedAsk ? this.judge.ask : askChoice;
    const healthFn = typeof this.judge.healthCheck === 'function'
      ? this.judge.healthCheck
      : (injectedAsk ? null : () => checkVegaHealth({ port: this.judge.port }));
    if (healthFn) {
      let health;
      try {
        health = await healthFn();
      } catch (e) {
        return failJudge('unverifiable', `vega health check failed: ${String(e?.message || e)}`);
      }
      if (!health || health.ok !== true) return failJudge('unverifiable', health?.reason || 'vega unavailable');
    }
    const criteria = {
      A: 'Output A is better',
      B: 'Output B is better',
      TIE: 'Outputs are equivalent or incomparable',
    };
    const stringify = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
    const stateText = `TASK:\n${caseDef.description ?? caseDef.name ?? ''}\n\nOUTPUT A:\n${stringify(outputA)}\n\nOUTPUT B:\n${stringify(outputB)}`;
    let raw;
    try {
      raw = await askFn({
        stateText,
        instructions: 'Choose the better output for the task.',
        criteria,
        question: 'pairwise',
        model: 'vega',
        timeoutMs: this.judge.timeoutMs ?? 15000,
        fastFail: !injectedAsk,
      });
    } catch (e) {
      return failJudge('unverifiable', `vega call failed: ${String(e?.message || e)}`);
    }
    if (!raw || typeof raw !== 'object') return failJudge('unverifiable', 'no answer from vega');
    if (raw.error) return failJudge('unverifiable', `vega transport error: ${raw.error}`);
    if (raw.abstain === true) return failJudge('unverifiable', 'vega abstained');
    if (raw.unbound === true) return failJudge('unverifiable', 'vega unbound');
    const accepted = acceptVegaChoice(raw, {
      minConfidence: this.judge.minConfidence ?? 0.5,
      validChoices: ['A', 'B', 'TIE'],
    });
    if (!accepted.ok) return failJudge('unverifiable', `vega-gated (${accepted.why || 'rejected'})`);
    return {
      ok: true,
      model: 'vega',
      winner: raw.choice === 'TIE' ? 'tie' : raw.choice,
      confidence: clamp01(Number(raw.confidence) || 0),
      reasoning: `Vega chose ${raw.choice} (route ${raw.route}).`,
      route: raw.route ?? null,
      probabilities: raw.probabilities ?? {},
    };
  }
}

/**
 * CLI-ready runner for `run.mjs eval llm-judge`:
 *   --rubric <file> --task <text> --output <text> [--json] [--explain]
 * Exit 0 only when a validated Vega verdict was produced; any missing flag,
 * invalid rubric, unavailable gateway or withheld verdict exits 3 with an
 * "unverifiable" diagnostic (never a fake score).
 */
export async function runLLMJudgeCli(argv = [], opts = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const getFlag = (name) => {
    const i = args.indexOf(`--${name}`);
    if (i === -1) return undefined;
    const v = args[i + 1];
    return v && !v.startsWith('--') ? v : undefined;
  };
  const rubricPath = getFlag('rubric');
  const task = getFlag('task');
  const output = getFlag('output');
  const asJson = args.includes('--json');
  const wantExplain = args.includes('--explain');
  if (!rubricPath || task == null || output == null) {
    return { exitCode: 3, stdout: '', stderr: 'eval llm-judge: unverifiable — missing --rubric <file> --task <text> --output <text>. Exit 3, not a pass.' };
  }
  let rawRubric;
  try {
    rawRubric = JSON.parse(fs.readFileSync(path.resolve(rubricPath), 'utf8'));
  } catch (e) {
    return { exitCode: 3, stdout: '', stderr: `eval llm-judge: unverifiable — cannot read rubric (${e.message}). Exit 3, not a pass.` };
  }
  const checked = validateRubric(rawRubric);
  if (!checked.ok) {
    return { exitCode: 3, stdout: '', stderr: `eval llm-judge: unverifiable — invalid rubric: ${checked.reason}. Exit 3, not a pass.` };
  }
  const result = await judgeWithRubric({
    rubric: rawRubric,
    task,
    output,
    ask: opts.ask,
    healthCheck: opts.healthCheck,
    timeoutMs: opts.timeoutMs,
    minConfidence: opts.minConfidence,
    port: opts.port,
  });
  if (!result.ok) {
    return { exitCode: 3, stdout: '', stderr: `eval llm-judge: unverifiable — ${result.reason || result.error}. Exit 3, not a pass.` };
  }
  const explain = wantExplain ? explainScore({ rubric: rawRubric, judge: result }) : null;
  if (asJson) {
    return { exitCode: 0, stdout: JSON.stringify(explain ? { ...result, explain } : result, null, 2), stderr: '' };
  }
  const lines = [
    `eval llm-judge: score ${result.score.toFixed(4)}/1.0000 (${result.scorePercent}/100) via ${result.model}, confidence ${result.confidence.toFixed(3)}`,
    `rubric ${result.rubricId ?? '(no id)'} @ ${result.rubricVersion ?? '(no version)'}`,
    result.explanation,
  ];
  if (explain) lines.push(...explain.lines);
  return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
}

// ========== Wilson Score Helper ==========
export function wilson95(passes, trials) {
  if (!Number.isSafeInteger(passes) || !Number.isSafeInteger(trials)
    || trials <= 0 || passes < 0 || passes > trials)
    throw new Error('Invalid counts');
  const z = 1.959963984540054;
  const p = passes / trials;
  const denominator = 1 + z * z / trials;
  const center = (p + z * z / (2 * trials)) / denominator;
  const margin = z * Math.sqrt(p * (1 - p) / trials + z * z / (4 * trials * trials)) / denominator;
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runLLMJudgeCli(process.argv.slice(2))
    .then((r) => {
      if (r.stdout) process.stdout.write(`${r.stdout}\n`);
      if (r.stderr) process.stderr.write(`${r.stderr}\n`);
      process.exit(r.exitCode);
    })
    .catch((e) => {
      process.stderr.write(`eval llm-judge: unverifiable — ${e.message}\n`);
      process.exit(3);
    });
}
