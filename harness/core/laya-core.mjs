import { NODE } from '../../node-bin.mjs';
// laya-core.mjs — shared Laya router client for harness, OpenCode and Cline
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const HOME = process.env.HOME || '/home/TWIG';
const PORT = Number(process.env.LOCAL_JEV_PORT || 8766);
const SERVER = new globalThis.URL('../../laya-server.mjs', import.meta.url).pathname;
const MEMORY = new globalThis.URL('../../memory-recall.mjs', import.meta.url).pathname;
const URL = `http://127.0.0.1:${PORT}/v1/systemone`;
const CHECKIN = `${HOME}/.laya-checkins.jsonl`;

export async function ensureServer() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1200) });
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
      const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1200) });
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
    return { choice: 'B', confidence: 0, escalated: true, probabilities: {}, memory: [], query: base, fallback: true, picked: criteria.B };
  }
  try {
    const res = await fetch(URL, {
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
    const probs = ans.probabilities || {};
    const ranked = Object.entries(probs).sort((a,b)=>b[1]-a[1]);
    const top = ranked[0] || ['A',0];
    const choice = ans.choice || top[0];
    const confidence = top[1];
    const escalated = confidence < 0.6;
    const picked = criteria[choice] || criteria.A;
    const memory = await recallMemory(base);
    logCheckin('laya-ask', { phase, choice, confidence, escalated, taskDesc, fileHint, toolName, imageCount: imageNotes ? 1 : 0, memoryCount: memory.length });
    return { choice, confidence, escalated, probabilities: probs, memory, query: base, picked };
  } catch (e) {
    logCheckin('laya-ask-fallback', { phase, error: String(e.message), taskDesc });
    return { choice: 'B', confidence: 0, escalated: true, probabilities: {}, memory: [], query: base, fallback: true, picked: criteria.B };
  }
}

// Arbitrary typed choice against the same real Laya server. Unlike askLaya(),
// the caller supplies the option set — used by the browser decision head,
// where the options are the page's clickable elements.
async function healthyOnce(ms = 800) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(ms) });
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
      return { choice: null, probabilities: {}, confidence: 0, error: 'laya unavailable (fast-fail)', elapsedMs: 0 };
    }
  } else if (!(await ensureServer())) {
    // Vega did not come up: fail closed now instead of waiting out the fetch
    // timeout. Same shape and same ledger record as the transport-error path.
    logCheckin('laya-choice-fallback', { question, error: 'laya unavailable (server did not start)' });
    return { choice: null, probabilities: {}, confidence: 0, error: 'laya unavailable (server did not start)', elapsedMs: 0 };
  }
  const started = Date.now();
  try {
    const res = await fetch(URL, {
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
    const confidence = Number(ans.answer_confidence ?? ans.confidence ?? 0);
    logCheckin('laya-choice', {
      question, choice: ans.choice, confidence,
      options: Object.keys(criteria).length, elapsed_ms: Date.now() - started,
    });
    return {
      choice: ans.choice,
      probabilities: ans.probabilities || {},
      confidence,
      // Vega decision fields (route/abstain/prediction set): the caller gates
      // on these, never on confidence alone. Absent on classic encoders.
      route: ans.route ?? null,
      abstain: ans.abstain ?? null,
      unbound: ans.unbound ?? null,
      predictionSet: ans.prediction_set ?? null,
      routeReason: ans.route_reason ?? null,
      model: data.model,
      routing: data.routing,
      elapsedMs: Date.now() - started,
    };
  } catch (e) {
    logCheckin('laya-choice-fallback', {
      question, error: String(e.message), elapsed_ms: Date.now() - started,
    });
    return { choice: null, probabilities: {}, confidence: 0, error: String(e.message), elapsedMs: Date.now() - started };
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
