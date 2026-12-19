import { NODE } from '../../node-bin.mjs';
// Auto-wires Vega as an ADVISORY router (file/plugin id stays laya-advisor).
// It never blocks, approves, or flips "done". Requests explicitly name model
// "vega" and /health must report Vega loaded; classic-only/stand-in fails closed.
// before: called on every prompt; advisory injected into the next model call.
// after: called on session idle; outcome advisory logged for review.
// during: still invoke ~/laya-loop.mjs during manually when a real fork appears.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const HOME = process.env.HOME || '/home/TWIG';
const PORT = Number(process.env.LOCAL_JEV_PORT || 8766);
const ENDPOINT = `http://127.0.0.1:${PORT}/v1/systemone`;
const SERVER = new URL('../../laya-server.mjs', import.meta.url).pathname;
const VEGA_GATE = 'VEGA_GATE';
const LOG = path.join(HOME, '.laya-checkins.jsonl');
const KEYS = ['A', 'B', 'C', 'D'];
const SKILL_OPTIONS = [
  'ponytail — smallest solution that works, YAGNI, do less',
  'systematic-debugging — diagnose before changing code',
  'verification-before-completion — prove checks pass before claiming done',
  'agent-harness-construction — tool action space and observation format',
];
const SKILL_NAMES = ['ponytail', 'systematic-debugging', 'verification-before-completion', 'agent-harness-construction'];
const SKILL_PATHS = [
  path.join(HOME, '.cache/opencode/packages/@dietrichgebert/ponytail/node_modules/@dietrichgebert/ponytail/skills/ponytail/SKILL.md'),
  path.join(HOME, '.claude/skills/systematic-debugging/SKILL.md'),
  path.join(HOME, '.claude/skills/development/verification-before-completion/SKILL.md'),
  path.join(HOME, '.claude/skills/agent-harness-construction/SKILL.md'),
];
const MAX_SKILL_CHARS = 4000;

function loadSkill(index) {
  if (index < 0 || index >= SKILL_PATHS.length) return null;
  try {
    const body = fs.readFileSync(SKILL_PATHS[index], 'utf8').slice(0, MAX_SKILL_CHARS);
    return { name: SKILL_NAMES[index], body };
  } catch { return null; }
}
const OPTIONS = [
  'Plan first: clarify scope, write PLAN.md, then do the work',
  'Do the obvious next step directly and verify it',
  'Escalate to the owner: the path is unclear or destructive',
];
const pending = new Map();
const pendingFifo = []; // fallback when prompt/context hooks report different sessionIDs
let timeoutStreak = 0;
let breakerUntil = 0;
const reasonCount = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const vegaGateError = (message) => Object.assign(new Error(message), { code: VEGA_GATE });

// /health must report loaded includes "vega"; classic-only servers and the
// stand-in gateway fail closed instead of being consulted as Vega.
async function healthState() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(800) });
    if (!r.ok) return { ok: false, reachable: true, error: `HTTP ${r.status}` };
    const text = await r.text();
    let info = null;
    try { info = JSON.parse(text); } catch { info = null; }
    if (!info || typeof info !== 'object') {
      return String(text).trim().toLowerCase() === 'ok'
        ? { ok: true, legacy: true }
        : { ok: false, reachable: true, fatal: true, error: `unexpected /health body on :${PORT}` };
    }
    if (info.standin === true || /laya-local-gateway/i.test(String(info.service || ''))) {
      return { ok: false, reachable: true, fatal: true, error: `stand-in gateway on :${PORT} is not Vega (stand-in default is 8767)` };
    }
    const loaded = Array.isArray(info.loaded) ? info.loaded.map((m) => String(m)) : null;
    if (!loaded) return { ok: false, reachable: true, fatal: true, error: `:${PORT}/health does not report loaded models; cannot verify Vega` };
    if (!loaded.some((m) => m.toLowerCase().includes('vega'))) {
      return { ok: false, reachable: true, fatal: true, error: `:${PORT}/health reports loaded=[${loaded.join(', ')}] without Vega; refusing classic encoder fallback` };
    }
    return { ok: true, loaded };
  } catch (e) {
    return { ok: false, reachable: false, error: String(e?.message ?? e) };
  }
}

async function healthy() { return (await healthState()).ok; }

async function ensureServer() {
  const first = await healthState();
  if (first.ok) return true;
  if (first.fatal) throw vegaGateError(`Vega gate failed: ${first.error}`);
  if (!first.reachable) spawn(NODE, [SERVER], { detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    const st = await healthState();
    if (st.ok) return true;
    if (st.fatal) throw vegaGateError(`Vega gate failed: ${st.error}`);
  }
  return false;
}

function log(row) {
  try { fs.appendFileSync(LOG, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`); } catch { /* no-op */ }
}

// The router used to see only the latest prompt, so none of the durable facts
// in memory could affect its choice. Recall locally (~ms, 0 tokens) and feed
// the snippets into both the router and the injected advisory.
function recall(text) {
  try {
    const r = spawnSync(NODE, [new URL('../../memory-recall.mjs', import.meta.url).pathname, '--query', text, '--limit', '3'], {
      encoding: 'utf8', timeout: 600,
    });
    const rows = JSON.parse(String(r.stdout || '[]').trim() || '[]');
    return rows.map((x) => `[${x.createdAt.slice(0, 10)}] ${x.content}`).join('\n').slice(0, 1800);
  } catch { return ''; }
}

async function ask(text, options, phase) {
  // Vega did not come up: fail closed now (the caller logs an advisor-error
  // line and marks the step unchecked) instead of waiting out the fetch
  // timeout after a 60s boot poll. Mirrors laya-core.mjs askChoice.
  if (!(await ensureServer())) throw new Error('Vega unavailable (server did not start)');
  const remembered = recall(text);
  if (remembered) text = `${text}\n\nDURABLE MEMORY (from prior sessions):\n${remembered}`;
  const criteria = {};
  options.forEach((o, i) => { if (KEYS[i]) criteria[KEYS[i]] = o; });
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // Vega-only default (grill verdict): name the engine per-request; the
    // route/abstain gating below only exists on Vega replies.
    body: JSON.stringify({ model: 'vega', state: { new_message: { text: `${phase}: ${text}` } }, questions: { path: { type: 'choice', instructions: 'Choose the best route for this tool call.', criteria } } }),
    signal: AbortSignal.timeout(15000), // Vega inference is variable 1-6s/call (classic encoder was <1s); 3s timed out and dropped the advisory
  });
  // Non-2xx (Vega answers 400 "request body must be an object with a
  // 'questions' field") still parses as JSON, so without this check the reply
  // carries no answers and the step degrades to a mute with no audit line.
  if (!res.ok) {
    const detail = String(await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`Vega HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  const reply = await res.json();
  if (!reply || typeof reply !== 'object' || !reply.answers || typeof reply.answers !== 'object') {
    throw new Error('Vega HTTP response missing answers object');
  }
  const a = reply.answers.path;
  if (!a) return { picked: 'ESCALATE — no answer', confidence: 0, escalated: true };
  const p = Object.entries(a.probabilities || {}).sort((x, y) => y[1] - x[1]);
  const topConfidence = p[0]?.[1] ?? Number(a.confidence ?? a.answer_confidence ?? 0);
  const tied = p.length > 1 && Math.abs(p[0][1] - p[1][1]) <= 0.01;
  // Adapted from vegaml.router.unsettled (Apache-2.0, NandhaKishorM/vegaml):
  // abstain/unbound, non-auto route, or a conformal prediction_set wider than
  // a singleton are unsettled alongside ties/low confidence. Missing fields
  // count as settled so classic/legacy-shaped answers still use the old gate.
  const predictionSet = Array.isArray(a.prediction_set) ? a.prediction_set : null;
  const vegaUnsettled = a.abstain === true || a.unbound === true
    || (a.route != null && a.route !== 'auto')
    || (predictionSet != null && predictionSet.length > 1);
  const escalated = vegaUnsettled || tied || topConfidence < 0.6;
  const index = KEYS.indexOf(a.choice);
  return {
    choice: a.choice,
    picked: escalated ? 'ESCALATE — ask the owner' : (options[index] ?? a.choice),
    confidence: topConfidence,
    escalated,
    probabilities: a.probabilities,
    memory: remembered,
    // Vega decision fields (route/abstain/prediction set): the advisory gates on
    // these, never on confidence alone. Absent on classic encoders.
    route: a.route ?? null,
    abstain: a.abstain ?? null,
    unbound: a.unbound ?? null,
    predictionSet: a.prediction_set ?? null,
    routeReason: a.route_reason ?? null,
    model: reply?.model,
    routing: reply?.routing,
  };
}

async function reasonWithModel(context, options, sessionID) {
  try {
    const r = await fetch('http://127.0.0.1:8767/v1/reason', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context, options, sessionID }),
      signal: AbortSignal.timeout(14000),
    });
    if (!r.ok) return null;
    const d = await r.json();
    return d.picked ? d : null;
  } catch { return null; }
}

export default {
  id: 'laya-advisor',
  async setup(ctx) {
    log({ kind: 'plugin-loaded', id: 'laya-advisor' });

    await ctx.session.hook('prompt', async (event) => {
      const text = String(event.prompt?.text ?? '').slice(0, 600);
      if (!text || text.startsWith('You are a decision router')) return;
      // Every prompt lands a pending result: Vega-checked, or explicitly
      // marked UNCHECKED (timeout/breaker) so no step passes silently.
      const record = (result) => {
        result._sid = event.sessionID;
        result._at = Date.now();
        pending.set(event.sessionID, result);
        pendingFifo.push(result);
        log({ kind: 'auto-before', phase: 'before', sessionID: event.sessionID, context: text, options: OPTIONS, ...result });
      };
      try {
        if (Date.now() < breakerUntil) {
          log({ kind: 'advisor-breaker', phase: 'before' });
          record({ picked: 'Vega unavailable (circuit breaker open)', confidence: 0, escalated: true, timedOut: true, probabilities: {} });
          return;
        }
        const result = await ask(text, OPTIONS, 'before');
        timeoutStreak = 0;
        try {
          // Escalated route (<0.60) is muted at context injection anyway —
          // don't pay a second ~11s Vega call for a skill that won't show.
          if (result.escalated) throw new Error('route escalated — skill ask skipped');
          const skill = await ask(text, SKILL_OPTIONS, 'skills');
          // An escalated router pick is still a usable best-guess. Loading a
          // working-style skill is what makes the tab behave differently;
          // "pick yourself" just leaves it waiting for the owner.
          const skillIndex = 'ABCD'.indexOf(skill.choice);
          const loaded = loadSkill(skillIndex >= 0 ? skillIndex : 1);
          result.skillRoute = `${loaded?.name ?? 'ponytail'}${skill.escalated ? ' (router best-guess)' : ''}`;
          result.skillBody = loaded?.body ?? null;
          log({ kind: 'auto-skill', phase: 'skills', context: text, loaded: result.skillRoute, ...skill });
          result.skillConfidence = skill.confidence;
          result.skillDetail = `confidence ${(skill.confidence * 100).toFixed(0)}%, scores ${JSON.stringify(skill.probabilities ?? {})}`;
        } catch {
          const loaded = loadSkill(1);
          result.skillRoute = `${loaded?.name ?? 'ponytail'} (fallback)`;
          result.skillBody = loaded?.body ?? null;
        }
        if (result.escalated) {
          // Advisory only. Low router confidence must never become a reason to
          // stop and wait: the main model picks the smallest verified next step
          // and keeps moving. Only truly destructive work needs a human.
          const ranked = Object.entries(result.probabilities || {}).sort((x, y) => y[1] - x[1]);
          const bestIndex = 'ABC'.indexOf(ranked[0]?.[0]);
          const fallback = OPTIONS[bestIndex >= 0 ? bestIndex : 1];
          result.picked = `Router unsure (${(result.confidence * 100).toFixed(0)}%). As the main model, pick the smallest verification-backed next step and proceed now. Router default: ${fallback}. Do NOT stop for owner confirmation unless the step is destructive, irreversible, or touches production/auth.`;
          result.reason = `router low-confidence (${(result.confidence * 100).toFixed(0)}%) — proceed, do not wait`;
          reasonCount.set(event.sessionID, (reasonCount.get(event.sessionID) ?? 0) + 1);
        }
        record(result);
      } catch (e) {
        if (/timeout|aborted/i.test(String(e?.message ?? e))) {
          timeoutStreak += 1;
          if (timeoutStreak >= 3) { breakerUntil = Date.now() + 60000; timeoutStreak = 0; }
        }
        log({ kind: 'advisor-error', phase: 'before', message: String(e?.message ?? e).slice(0, 200) });
        record({ picked: `${e?.code === VEGA_GATE ? 'Vega gate failed' : 'Vega timed out'} — step unchecked`, confidence: 0, escalated: true, timedOut: true, probabilities: {} });
      }
    });

    await ctx.session.hook('context', (event) => {
      let result = pending.get(event.sessionID);
      if (!result) {
        // In this OpenCode build the context event sometimes carries a
        // different/absent sessionID. Use the newest recent advisory instead of
        // dropping Vega from the model's context entirely.
        while (pendingFifo.length && Date.now() - pendingFifo[0]._at > 60000) pendingFifo.shift();
        result = pendingFifo.pop();
        if (result) log({ kind: 'advisory-fallback', promptSID: result._sid, contextSID: event.sessionID });
      }
      if (!result) return;
      pending.delete(result._sid ?? event.sessionID);
      // Timeout/breaker steps are marked UNCHECKED in one line — never a
      // silent pass. Normal escalated (<60%) results stay muted (checked
      // and logged, just not injected); the recall still fed the router.
      if (result.timedOut) {
        event.system.push({ type: 'text', text: 'VEGA: unavailable this step — UNCHECKED. Proceed with the smallest verified step; do not claim done without running checks.' });
        return;
      }
      // An abstain, unbound flag, non-auto route, or non-singleton conformal
      // prediction set means Vega declined to commit: treat it exactly like a
      // low-confidence result — muted, never injected as advice.
      // The decision fields still land in the auto-before log for review.
      if (result.abstain === true || result.unbound === true
        || (result.route != null && result.route !== 'auto')
        || (Array.isArray(result.predictionSet) && result.predictionSet.length > 1)) return;
      if ((result.confidence ?? 0) < 0.60) return;
      const lines = [
        `VEGA ADVISORY (advisory only — keep working; do not stop for the owner unless the step is destructive or irreversible): ${result.picked} [confidence ${(result.confidence * 100).toFixed(0)}%]`,
      ];
      if ((result.skillConfidence ?? 0) >= 0.60) {
        lines.push(`VEGA SKILL ROUTE (advisory): ${result.skillRoute ?? 'unavailable'}${result.skillDetail ? ` [${result.skillDetail}]` : ''}`);
        if (result.skillBody) lines.push(`LOADED SKILL (${result.skillRoute}, capped ${MAX_SKILL_CHARS} chars):\n${result.skillBody}`);
      }
      event.system.push({ type: 'text', text: lines.join('\n') });
    });

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (!/idle|completed$/i.test(event.type)) continue;
          const sid = event.properties?.sessionID ?? '';
          if (!sid) continue;
          try {
            const result = await ask('Session work finished; classify the outcome',
              ['Complete: all checks pass and the change list is produced',
                'Partial: work remains or a check failed',
                'Blocked: escalate to the owner'], 'after');
            log({ kind: 'auto-after', phase: 'after', sessionID: sid, ...result });
          } catch (e) {
            log({ kind: 'advisor-error', phase: 'after', message: String(e?.message ?? e).slice(0, 200) });
          }
        }
      } catch (e) {
        log({ kind: 'advisor-error', phase: 'stream', message: String(e?.message ?? e).slice(0, 200) });
      }
    })();

    return () => controller.abort();
  },
};
