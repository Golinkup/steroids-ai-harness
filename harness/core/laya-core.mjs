import { NODE } from '../../node-bin.mjs';
// laya-core.mjs — shared Laya router client for harness, OpenCode and Cline
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const HOME = process.env.HOME || '/home/TWIG';
// Read LOCAL_JEV_PORT per call, not at import time: tests and callers can
// point the client at a deterministic fake server without re-importing.
const port = () => Number(process.env.LOCAL_JEV_PORT || 8766);
const apiUrl = () => `http://127.0.0.1:${port()}/v1/systemone`;
const healthUrl = () => `http://127.0.0.1:${port()}/health`;
const SERVER = new globalThis.URL('../../laya-server.mjs', import.meta.url).pathname;
const MEMORY = new globalThis.URL('../../memory-recall.mjs', import.meta.url).pathname;
const CHECKIN = `${HOME}/.laya-checkins.jsonl`;

export async function ensureServer() {
  try {
    const res = await fetch(healthUrl(), { signal: AbortSignal.timeout(1200) });
    if (res.ok) return true;
  } catch {}
  try {
    const child = spawn(NODE, [SERVER], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {}
  // Real Laya loads model weights on first start; give it up to 60s, not 3s.
  for (let i = 0; i < 120; i++) {
    await new Promise(r => setTimeout(r, 500));
    try {
      const res = await fetch(healthUrl(), { signal: AbortSignal.timeout(1200) });
      if (res.ok) return true;
    } catch {}
  }
  return false;
}

function logCheckin(kind, payload) {
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), kind, ...payload });
    fs.appendFileSync(CHECKIN, line + '\n');
  } catch {}
}

export async function recallMemory(query, limit = 3) {
  try {
    const out = spawnSync(NODE, [MEMORY, '--query', query, '--limit', String(limit)], { encoding: 'utf8', timeout: 4000 });
    if (out.status === 0) {
      const arr = JSON.parse(out.stdout.trim() || '[]');
      return arr;
    }
  } catch {}
  return [];
}

/**
 * Normalise a /v1/systemone choice answer into the full Vega verdict shape.
 * Keeps every signal Vega emits (route, abstain, unbound, conformal
 * prediction_set, settle_steps, per-option scores) so callers never gate on
 * confidence alone and never lose the reason a verdict was withheld.
 */
export function normalizeVegaAnswer(ans = {}, data = {}) {
  const a = ans && typeof ans === 'object' ? ans : {};
  const probabilities = a.probabilities && typeof a.probabilities === 'object' ? a.probabilities : {};
  const ranked = Object.entries(probabilities).sort((x, y) => Number(y[1]) - Number(x[1]));
  const top = ranked[0]?.[1];
  const choice = a.choice ?? ranked[0]?.[0] ?? null;
  const rawConf = a.answer_confidence ?? a.confidence;
  const confNum = rawConf == null ? Number(top) : Number(rawConf);
  const confidence = Number.isFinite(confNum) ? confNum : 0;
  const predictionSetRaw = a.prediction_set ?? a.predictionSet;
  const predictionSet = Array.isArray(predictionSetRaw) ? predictionSetRaw : null;
  const scoresRaw = a.scores ?? null;
  return {
    choice,
    confidence,
    probabilities,
    scores: scoresRaw && typeof scoresRaw === 'object' ? scoresRaw : null,
    scoresSource: a.scores_source ?? a.scoresSource ?? null,
    route: a.route ?? null,
    routeReason: a.route_reason ?? a.routeReason ?? null,
    abstain: a.abstain ?? null,
    unbound: a.unbound ?? null,
    predictionSet,
    settleSteps: a.settle_steps ?? a.settleSteps ?? null,
    readout: a.readout ?? null,
    model: data?.model ?? null,
    routing: data?.routing ?? null,
  };
}

/**
 * True when Vega declined to commit a single auto-routed choice: abstained,
 * unbound, routed to review, non-singleton prediction set, or low confidence.
 * Callers escalate or mark the decision uncertain instead of consuming the
 * raw choice as if it were decided.
 */
export function vegaWithheld(verdict, { minConfidence = 0.6 } = {}) {
  if (!verdict || verdict.error) return true;
  if (verdict.abstain === true || verdict.unbound === true) return true;
  // route-less classic shapes are withheld too: under the Vega-only contract
  // only an explicit route=auto answer may be consumed as decided.
  if (verdict.route !== 'auto') return true;
  const ps = verdict.predictionSet ?? verdict.prediction_set;
  if (Array.isArray(ps) && !(ps.length === 1 && ps[0] === verdict.choice)) return true;
  return Number(verdict.confidence ?? 0) < minConfidence;
}

export async function askLaya(phase, contextObj, options = {}) {
  const { contextText = '', taskDesc = '' } = options;
  const shape = await import('./payload-shape.mjs');
  const toolName = shape.pickToolName(contextObj) !== 'unknown' ? shape.pickToolName(contextObj) : 'unknown';
  const toolInput = shape.pickToolInput(contextObj);
  const fileHint = shape.pickFileHint(toolInput).slice(0, 120);
  
  // Image-aware enrichment
  let imageNotes = '';
  try {
    const { captionImagesIn } = await import('./vision-core.mjs');
    const caps = await Promise.race([
      captionImagesIn(contextText, 'Describe this image in one short factual sentence.'),
      new Promise(r => setTimeout(() => r([]), 4000))
    ]);
    if (caps.length) {
      imageNotes = caps.map(c => `Image ${c.file}: ${c.caption}`).join(' | ') + '\n';
    }
  } catch {}

  // Build dynamic decision options with specific nouns for token overlap
  const base = `${phase}: ${taskDesc ? taskDesc + '. ' : ''}${imageNotes}${contextText}`.slice(0, 4000);
  const criteria = (() => {
    if (phase === 'before') {
      const proceed = fileHint ? `Proceed with ${toolName} on ${fileHint} and verify output` : `Proceed with ${toolName} and verify output`;
      const readFirst = fileHint ? `Read/inspect ${fileHint} first before running ${toolName}` : `Read/ inspect context first before running ${toolName}`;
      const reuse = `Search codebase for existing implementation before creating new ${toolName}`;
      const diagnose = fileHint ? `Diagnose previous error on ${fileHint} and fix root cause before retry` : `Diagnose previous error before retry`;
      return { A: proceed, B: readFirst, C: reuse, D: diagnose };
    } else {
      const success = `Task succeeded, proceed to next verification step`;
      const fail = fileHint ? `Failure detected on ${fileHint}, read error first and form hypothesis` : `Failure detected, read error first and form hypothesis`;
      const reuse = `Cache/reuse result, avoid redundant work on ${toolName}`;
      const escalate = fileHint ? `Escalate: need human input on ${fileHint}` : `Escalate: need human input`;
      return { A: success, B: fail, C: reuse, D: escalate };
    }
  })();

  if (!(await ensureServer())) {
    logCheckin('laya-ask-fallback', { phase, error: 'laya unavailable (server did not start)', taskDesc });
    return {
      ...normalizeVegaAnswer({}),
      choice: 'B', confidence: 0, escalated: true, probabilities: {}, memory: [],
      query: base, fallback: true, picked: criteria.B,
    };
  }
  try {
    const res = await fetch(apiUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        // Vega-only default (grill verdict): name the engine per-request so a
        // classic-default server start cannot silently serve English here.
        model: 'vega',
        state: { new_message: { text: base } },
        questions: {
          next: { type: 'choice', instructions: 'Choose the best next action for this agent.', criteria }
        }
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const ans = data.answers?.next || {};
    const verdict = normalizeVegaAnswer(ans, data);
    const choice = verdict.choice ?? 'A';
    const picked = criteria[choice] || criteria.A;
    // Escalate on any withheld Vega verdict (abstain/unbound/review/non-
    // singleton conformal set), not just on the top-probability threshold.
    const escalated = vegaWithheld(verdict, { minConfidence: 0.6 });
    const memory = await recallMemory(base);
    logCheckin('laya-ask', { phase, choice, confidence: verdict.confidence, escalated, taskDesc, fileHint, toolName, imageCount: imageNotes ? 1 : 0, memoryCount: memory.length });
    return { ...verdict, choice, escalated, memory, query: base, picked };
  } catch (e) {
    logCheckin('laya-ask-fallback', { phase, error: String(e.message), taskDesc });
    return {
      ...normalizeVegaAnswer({}),
      choice: 'B', confidence: 0, escalated: true, probabilities: {}, memory: [],
      query: base, fallback: true, picked: criteria.B,
    };
  }
}

// Arbitrary typed choice against the same real Laya server. Unlike askLaya(),
// the caller supplies the option set — used by the browser decision head,
// where the options are the page's clickable elements.
async function healthyOnce(ms = 800) {
  try {
    const r = await fetch(healthUrl(), { signal: AbortSignal.timeout(ms) });
    return r.ok;
  } catch { return false; }
}

export async function askChoice({
  stateText = '',
  instructions = 'Choose the best option.',
  criteria = {},
  question = 'next',
  timeoutMs = 60000,
  fastFail = false,
} = {}) {
  if (fastFail) {
    // Loop-critical callers (orchestrator) must not wait up to 60s for server
    // start: spawn it detached for next time, fail this call closed now.
    if (!(await healthyOnce())) {
      try {
        const child = spawn(NODE, [SERVER], { detached: true, stdio: 'ignore' });
        child.unref();
      } catch {}
      logCheckin('laya-choice-fallback', { question, error: 'laya unavailable (fast-fail)' });
      return {
        ...normalizeVegaAnswer({}), error: 'laya unavailable (fast-fail)', elapsedMs: 0,
      };
    }
  } else if (!(await ensureServer())) {
    // Vega did not come up: fail closed now instead of waiting out the fetch
    // timeout. Same shape and same ledger record as the transport-error path.
    logCheckin('laya-choice-fallback', { question, error: 'laya unavailable (server did not start)' });
    return {
      ...normalizeVegaAnswer({}), error: 'laya unavailable (server did not start)', elapsedMs: 0,
    };
  }
  const started = Date.now();
  try {
    const res = await fetch(apiUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        // Vega-only default (grill verdict): see askLaya body above.
        model: 'vega',
        state: { new_message: { text: String(stateText).slice(0, 12000) } },
        questions: { [question]: { type: 'choice', instructions, criteria } },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const ans = data.answers?.[question] || {};
    const verdict = normalizeVegaAnswer(ans, data);
    logCheckin('laya-choice', {
      question, choice: verdict.choice, confidence: verdict.confidence,
      options: Object.keys(criteria).length, elapsed_ms: Date.now() - started,
    });
    // Vega decision fields (route/abstain/prediction set/settle steps/scores):
    // the caller gates on these, never on confidence alone. Absent/null on
    // classic encoders.
    return { ...verdict, elapsedMs: Date.now() - started };
  } catch (e) {
    logCheckin('laya-choice-fallback', {
      question, error: String(e.message), elapsed_ms: Date.now() - started,
    });
    return {
      ...normalizeVegaAnswer({}), error: String(e.message), elapsedMs: Date.now() - started,
    };
  }
}

// Skill routing: light heuristic – fetch skills directory and pick one by keyword.
const SKILLS_DIR = `${HOME}/.config/opencode/plugins`;
export async function routeSkill(taskDesc) {
  try {
    const files = fs.readdirSync(SKILLS_DIR).filter(f => f.endsWith('.js'));
    const lower = taskDesc.toLowerCase();
    for (const f of files) {
      const src = fs.readFileSync(path.join(SKILLS_DIR, f), 'utf8');
      if (src.toLowerCase().includes(lower.split(' ')[0]) || lower.includes(f.replace('.js',''))) {
        return { skill: f };
      }
    }
  } catch {}
  return { skill: null };
}
