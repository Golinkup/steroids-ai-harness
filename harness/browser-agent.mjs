#!/usr/bin/env node
// browser-agent.mjs — Laya as a browser decision head.
//
// Picking the next browser action is a *decision*, not a prose task. A large
// language model has to generate a paragraph about what to click; Laya reads the
// goal + page once and returns one calibrated choice in a single forward pass.
// This module turns a page's element table into a typed `choice` question for
// the real Laya server and returns the selected action as JSON.
//
// It decides; it does not click. The caller owns the browser and executes the
// returned action. That keeps the harness free of any browser dependency.
//
// Use:
//   node harness/browser-agent.mjs --goal "book a flight to NBO" \
//        --elements elements.json [--page page.txt] [--history history.json]
//
// elements.json (or the `elements` field of --stdin JSON):
//   [{"label":"Departure","role":"textbox","value":""}, ...]
//
// Output:
//   {"action":"click","element":1,"label":"Departure","confidence":0.93,
//    "probabilities":{...},"top":[...],"elapsedMs":148}

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { askChoice } from './core/laya-core.mjs';
import { acceptVegaChoice } from './core/orchestrator-core.mjs';
import { emitJson } from './cli/json-output.mjs';

const DEFAULT_INSTRUCTIONS =
  'Pick the single next browser action that advances the goal. ' +
  'Choose DONE only when the goal is already fully satisfied.';

const asArray = (value) => (Array.isArray(value) ? value : []);
const asText = (value) => {
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? null);
};

export const MULTI_CANDIDATE_CONFIDENCE = 0.6;
export const BROWSER_TRACE_SCHEMA = 'steroids.browser-trace.v1';

// Laya learns "what to click" from the option list, not from a JSON blob in
// the state. Keep the state to goal + page + history; put the full element
// label/role/value into each criterion, as in the browser-agent fine-tune.
export function buildDecisionInput({
  goal = '',
  elements = [],
  page = '',
  history = [],
  maxOptions = 40,
} = {}) {
  const rows = asArray(elements).slice(0, maxOptions);
  if (!rows.length) throw new Error('no elements to choose from');
  if (!String(goal).trim()) throw new Error('goal is required');

  const criteria = {};
  const options = [];
  rows.forEach((el, i) => {
    const key = `a${i + 1}`;
    const label = String(el?.label ?? el?.name ?? el?.text ?? `#${i + 1}`);
    const role = String(el?.role ?? 'element');
    const value = el?.value === undefined || el?.value === '' ? '' : `, current value ${JSON.stringify(el.value)}`;
    const op = el?.op === 'type' ? 'Type into' : 'Click';
    criteria[key] = `${op} ${label} (${role}${value})`;
    options.push({ key, index: i + 1, label, element: el });
  });
  criteria.done = 'DONE — the goal is already satisfied, take no further action';
  options.push({ key: 'done', index: null, label: 'DONE', element: null });

  const historyText = asArray(history).length
    ? asArray(history).map((h, i) => `${i + 1}. ${asText(h)}`).join('\n')
    : '(none)';
  const stateText = [
    `Goal: ${goal}`,
    '',
    `Page text:\n${String(page || '').slice(0, 6000) || '(not provided)'}`,
    '',
    `Actions so far:\n${historyText}`,
  ].join('\n');

  return { stateText, criteria, options };
}

function actionOfChoice(option, key, extra = {}) {
  return {
    action: key === 'done' ? 'done' : option?.element?.op === 'type' ? 'type' : 'click',
    element: option?.index ?? null,
    label: option?.label ?? key,
    key: key ?? option?.key ?? null,
    ...extra,
  };
}

export async function decide(input = {}, { ask = askChoice, minConfidence = 0.5, multiCandidateConfidence = MULTI_CANDIDATE_CONFIDENCE } = {}) {
  const { stateText, criteria, options } = buildDecisionInput(input);
  let reply;
  try {
    reply = await ask({
      stateText,
      instructions: input.instructions || DEFAULT_INSTRUCTIONS,
      criteria,
      question: 'action',
      timeoutMs: 15000,
    });
  } catch (e) {
    return { action: 'error', error: String(e?.message ?? e), elapsedMs: undefined };
  }

  const byKey = new Map(options.map((o) => [o.key, o]));
  const chosen = byKey.get(reply?.choice);
  const ranked = Object.entries(reply?.probabilities || {})
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 5)
    .map(([key, probability]) => {
      const o = byKey.get(key);
      return { key, label: o?.label ?? key, probability: Number(probability) };
    });

  if (reply?.error) return { action: 'error', error: reply.error, elapsedMs: reply.elapsedMs };

  const gate = acceptVegaChoice(reply, { validChoices: new Set(Object.keys(criteria)), minConfidence });
  const predictionSet = reply?.predictionSet ?? reply?.prediction_set ?? null;
  if (!gate.ok) return {
    action: 'error',
    error: 'vega-gated:' + gate.why,
    why: gate.why,
    choice: reply?.choice ?? null,
    confidence: Number(reply?.confidence ?? 0),
    route: reply?.route ?? null,
    abstain: reply?.abstain ?? false,
    predictionSet,
    probabilities: reply?.probabilities || {},
    top: ranked,
    elapsedMs: reply?.elapsedMs,
  };

  const confidence = Number(reply?.confidence ?? 0);
  const main = actionOfChoice(chosen, chosen?.key ?? reply?.choice);
  // LA9: low-confidence answers yield the probability-ranked top-2 actions so
  // the executor can fall back when the first candidate is not actionable.
  let candidates;
  if (confidence < multiCandidateConfidence) {
    const probs = reply?.probabilities && typeof reply.probabilities === 'object' ? reply.probabilities : {};
    const ordered = Object.entries(probs)
      .filter(([key]) => byKey.has(key))
      .sort((a, b) => Number(b[1]) - Number(a[1]) || String(a[0]).localeCompare(String(b[0])))
      .map(([key, probability]) => ({ key, probability: Number(probability) }));
    const listed = [];
    const push = (key, probability) => {
      if (!byKey.has(key) || listed.some((c) => c.key === key)) return;
      const p = Number(probability);
      listed.push({
        ...actionOfChoice(byKey.get(key), key),
        probability: Number.isFinite(p) ? p : 0,
        confidence,
      });
    };
    push(main.key, probs[main.key]);
    for (const item of ordered) push(item.key, item.probability);
    if (listed.length > 1) candidates = listed.slice(0, 2);
  }

  return {
    ...main,
    confidence,
    probabilities: reply.probabilities || {},
    top: ranked,
    model: reply.model ?? null,
    routing: reply.routing?.model ?? null,
    elapsedMs: reply.elapsedMs,
    route: reply.route ?? null,
    abstain: reply.abstain ?? false,
    predictionSet,
    why: 'route-auto-singleton',
    ...(candidates ? { candidates, multiCandidate: true } : {}),
  };
}

// --- Browser execution: thin WebDriver transport, no dependencies ----------
// Laya decides; this transport clicks/types. Works with Safari WebDriver
// (127.0.0.1:4444) or any W3C WebDriver endpoint via WEBDRIVER_URL.
const WD_BASE = (process.env.WEBDRIVER_URL || 'http://127.0.0.1:4444').replace(/\/$/, '');
const ELEMENT_SELECTOR = 'button,input,select,textarea,a,[role="button"],[role="link"]';

async function wd(method, route, body) {
  const res = await fetch(`${WD_BASE}${route}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  // Read the body as text first: a bare 404 ("no such element") carries no
  // `value.message`, and dropping it hides the only explanation WebDriver gave.
  const text = await res.text().catch(() => '');
  const json = (() => { try { return JSON.parse(text); } catch { return {}; } })();
  if (!res.ok || json.value?.error) {
    throw new Error(json.value?.message || json.message || `WebDriver ${res.status} ${method} ${route} — ${text.slice(0, 200)}`);
  }
  return json.value;
}

export async function createSession() {
  return wd('POST', '/session', {
    capabilities: { alwaysMatch: { browserName: process.env.WEBDRIVER_BROWSER || 'safari' } },
  });
}

// One persistent browser session for the whole harness. An agent calls one
// command; it never has to create/attach a WebDriver session by hand.
const SESSION_FILE = process.env.WEBDRIVER_SESSION_FILE || `${homedir()}/.steroids/browser-session.json`;

export async function loadSession() {
  try {
    const { sessionId } = JSON.parse(readFileSync(SESSION_FILE, 'utf8'));
    if (sessionId) {
      await wd('GET', `/session/${sessionId}/url`); // validate before reuse
      return sessionId;
    }
  } catch {}
  const created = await createSession();
  const sessionId = created?.sessionId;
  if (!sessionId) throw new Error('no WebDriver session; start safaridriver and quit Safari once to create one');
  try {
    writeFileSync(SESSION_FILE, JSON.stringify({ sessionId, updatedAt: new Date().toISOString() }) + '\n');
  } catch {}
  return sessionId;
}

export async function readPage(sessionId) {
  const script = `
const sel = ${JSON.stringify(ELEMENT_SELECTOR)};
const rows = [...document.querySelectorAll(sel)].map((el, i) => {
  const st = getComputedStyle(el), r = el.getBoundingClientRect();
  if (st.display === 'none' || st.visibility === 'hidden' || r.width === 0 || r.height === 0 || el.disabled) return null;
  const num = i + 1; // buildDecisionInput() returns 1-based element numbers
  el.setAttribute('data-laya-index', String(num));
  const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || el.tagName).trim().replace(/\\s+/g, ' ').slice(0, 120);
  const role = el.getAttribute('role') || el.tagName.toLowerCase();
  const tag = el.tagName.toLowerCase();
  return { index: num, label, role, tag, value: String(el.value || '').slice(0, 120), op: (tag === 'input' || tag === 'textarea') ? 'type' : 'click' };
}).filter(Boolean);
return { url: location.href, title: document.title, text: (document.body.innerText || '').slice(0, 6000), elements: rows };`;
  return wd('POST', `/session/${sessionId}/execute/sync`, { script, args: [] });
}

export async function act(sessionId, decision, text = '') {
  if (decision.action === 'done') return { done: true };
  const found = await wd('POST', `/session/${sessionId}/element`, {
    using: 'css selector', value: `[data-laya-index="${decision.element}"]`,
  });
  const id = found['element-6066-11e4-a52e-4f735466cecf'];
  if (!id) throw new Error('element not found');
  if (decision.action === 'type' && text) {
    await wd('POST', `/session/${sessionId}/element/${id}/value`, { text });
  } else {
    // Safari WebDriver's native click does not fire inline onclick handlers in
    // automation sessions; a DOM click is observable and deterministic here.
    await wd('POST', `/session/${sessionId}/execute/sync`, {
      script: `document.querySelector('[data-laya-index="${decision.element}"]').click(); return true;`,
      args: [],
    });
  }
  return { done: false, action: decision.action, label: decision.label, text };
}

// A WebDriver `POST /url` answers as soon as navigation *starts*, so a SPA that
// hydrates after the initial paint reads back with zero interactive elements
// and `decide()` dies with the useless "no elements to choose from". Poll until
// the document is complete AND actually has elements; give up on the timeout so
// a genuinely element-less page still reports honestly instead of hanging.
export function pageReady(state = {}) {
  return String(state?.readyState || '') === 'complete' && Number(state?.elements || 0) > 0;
}

const probePage = (sessionId) => wd('POST', `/session/${sessionId}/execute/sync`, {
  script: `return { readyState: document.readyState, elements: [...document.querySelectorAll(${JSON.stringify(ELEMENT_SELECTOR)})].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length };`,
  args: [],
});

export async function waitForPage(sessionId, { timeoutMs = 15000, pollMs = 250, probe = probePage } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = { readyState: '', elements: 0 };
  for (;;) {
    try {
      last = (await probe(sessionId)) || last; // a navigating window can reject; keep polling
    } catch {}
    if (pageReady(last)) return { ready: true, waitedMs: timeoutMs - (deadline - Date.now()), ...last };
    if (Date.now() >= deadline) return { ready: false, waitedMs: timeoutMs, ...last };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

// `readPage` stamps elements with a transient `data-laya-index`. A live SPA can
// re-render between the read and the click, and the node WebDriver recorded is
// then gone ("no such element"). That is a race, not a failure: re-read (which
// re-stamps) and let Laya choose again from the current DOM.
export function isStaleElementError(message = '') {
  return /no such element|stale element reference/i.test(String(message));
}

const MAX_LOOKUP_RETRIES = 2;

function writeTraceFile(file, trace) {
  try {
    const abs = path.resolve(file);
    const json = `${JSON.stringify(trace, null, 2)}\n`;
    mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmp, json);
      renameSync(tmp, abs);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
      throw error;
    }
    return { ok: true, file: abs, bytes: Buffer.byteLength(json) };
  } catch (error) {
    return { ok: false, reason: `trace write failed: ${error?.message ?? error}` };
  }
}

/** Machine-checkable trace verdict (E8): schema, step sequence, completion. */
export function verifyBrowserTrace(trace, { requireDone = true } = {}) {
  const checks = { schema: false, goal: false, steps: false, timestamps: false, completed: false };
  const fail = (reason) => ({ ok: false, reason, checks });
  if (!trace || typeof trace !== 'object') return fail('no trace object');
  if (trace.schema !== BROWSER_TRACE_SCHEMA) return fail(`unknown trace schema: ${trace.schema}`);
  checks.schema = true;
  if (typeof trace.goal !== 'string' || !trace.goal.trim()) return fail('trace has no goal');
  checks.goal = true;
  const steps = Array.isArray(trace.steps) ? trace.steps : null;
  if (!steps) return fail('trace steps must be an array');
  if (!steps.length && !(trace.stopped === 'error' && trace.error)) return fail('trace has no steps');
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || step.step !== i + 1) return fail(`step ${i + 1} has wrong step number`);
    if (!['click', 'type', 'done'].includes(step.action)) return fail(`step ${i + 1} has invalid action: ${step.action}`);
    if (typeof step.label !== 'string' || !step.label.length) return fail(`step ${i + 1} has no label`);
    if (step.confidence != null && (!Number.isFinite(Number(step.confidence)) || Number(step.confidence) < 0 || Number(step.confidence) > 1)) {
      return fail(`step ${i + 1} has invalid confidence`);
    }
  }
  checks.steps = true;
  const started = Date.parse(trace.startedAt ?? '');
  const ended = Date.parse(trace.ts ?? '');
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) return fail('trace has invalid timestamps');
  checks.timestamps = true;
  if (typeof trace.ok !== 'boolean' || typeof trace.completed !== 'boolean') return fail('trace ok/completed must be booleans');
  const last = steps[steps.length - 1];
  const expectedCompleted = trace.stopped === 'done' && Boolean(last) && (last.action === 'done' || last.result?.done === true);
  if (trace.completed !== expectedCompleted) {
    return fail(`trace completed=${trace.completed} but stopped=${trace.stopped} last action=${last?.action ?? 'none'}`);
  }
  if (trace.ok !== trace.completed) return fail('trace ok must match completed');
  if (requireDone && !trace.completed) {
    return fail(`browser goal did not complete (stopped: ${trace.stopped ?? 'unknown'}${trace.error ? `: ${trace.error}` : ''})`);
  }
  checks.completed = true;
  return {
    ok: true,
    completed: trace.completed,
    stepCount: steps.length,
    reason: `trace ${trace.schema}: ${steps.length} step(s), ${trace.completed ? 'done' : trace.stopped}`,
    checks,
  };
}

// `deps` lets a test drive the whole loop with fakes — no browser, no Laya, no
// VM. Defaults are the real functions, so production behaviour is unchanged;
// this exists only so the DOM-race retry below can be verified for real instead
// of with a placeholder test that merely asserts the export exists.
export async function runBrowserGoal({ goal = '', sessionId: initialSessionId = '', url = '', text = '', maxSteps = 8, settleMs = 15000, deps = {}, traceFile = '', traceDir = '' } = {}) {
  const { wd: navigate = wd, loadSession: load = loadSession, readPage: readOne = readPage, decide: decideAction = decide, act: doAct = act, waitForPage: waitPage = waitForPage } = deps;
  if (!goal) throw new Error('goal is required');
  let sessionId = initialSessionId;
  const startedAt = new Date().toISOString();
  const history = [];
  const steps = [];
  let traceInfo = null;
  const targetTrace = traceFile || process.env.STEROIDS_BROWSER_TRACE || (traceDir ? path.join(traceDir, `browser-trace-${startedAt.replace(/[:.]/g, '-')}.json`) : '');
  const finalize = (status, extra = {}) => {
    const ts = new Date().toISOString();
    const completed = status === 'done';
    const trace = {
      schema: BROWSER_TRACE_SCHEMA,
      ts,
      startedAt,
      durationMs: Math.max(0, Date.parse(ts) - Date.parse(startedAt)),
      goal: String(goal),
      url: String(url ?? ''),
      sessionId: sessionId || null,
      ok: completed,
      completed,
      stopped: status,
      stepCount: steps.length,
      steps: [...steps],
      history: [...history],
      ...(extra.error ? { error: String(extra.error) } : {}),
    };
    if (targetTrace) {
      const written = writeTraceFile(targetTrace, trace);
      if (written.ok) {
        traceInfo = written;
        trace.traceFile = written.file;
      } else {
        trace.traceError = written.reason;
      }
    }
    return trace;
  };
  try {
    if (!sessionId) sessionId = await load();
    if (url) await navigate('POST', `/session/${sessionId}/url`, { url });
    const wait = async () => waitPage(sessionId, { timeoutMs: settleMs });
    const read = async () => {
      let page = await readOne(sessionId);
      // A click that swaps the SPA view can briefly unmount everything; settle
      // and retry once instead of crashing with "no elements to choose from".
      if (!page?.elements?.length) {
        await wait();
        page = await readOne(sessionId);
      }
      return page;
    };
    await wait();
    let retries = 0;
    let completed = false;
    for (let i = 0; i < maxSteps; i++) {
      let page = await read();
      if (!page?.elements?.length) {
        throw new Error(`page has no interactive elements after waiting ${settleMs}ms (url=${page?.url ?? url}, title=${page?.title ?? ''})`);
      }
      let decision;
      let result;
      let chosenDecision;
      let fallbacks = 0;
      for (;;) {
        decision = await decideAction({ goal, elements: page.elements, page: `${page.title}\n${page.url}\n${page.text}`, history });
        if (decision.action === 'error') throw new Error(decision.error);
        const attempts = Array.isArray(decision.candidates) && decision.candidates.length > 1 ? decision.candidates : [decision];
        let applied = false;
        let lastError = null;
        for (let ci = 0; ci < attempts.length; ci++) {
          const candidate = attempts[ci];
          try {
            result = await doAct(sessionId, candidate, text);
            chosenDecision = candidate;
            fallbacks = ci;
            applied = true;
            break;
          } catch (error) {
            lastError = error;
            if (ci < attempts.length - 1) {
              const next = attempts[ci + 1];
              history.push(`fallback ${ci + 1}: "${candidate.label}" failed (${String(error?.message ?? error).slice(0, 120)}), trying "${next.label}"`);
            }
          }
        }
        if (applied) break;
        if (!isStaleElementError(lastError?.message) || retries >= MAX_LOOKUP_RETRIES) throw lastError;
        retries += 1;
        history.push(`retry ${retries}: "${attempts[attempts.length - 1].label}" was replaced in the DOM before the click`);
        page = await read();
        if (!page?.elements?.length) throw lastError;
      }
      const step = {
        step: i + 1,
        action: chosenDecision.action,
        label: chosenDecision.label,
        confidence: chosenDecision.confidence ?? null,
        element: chosenDecision.element ?? null,
        elapsedMs: chosenDecision.elapsedMs,
        url: page.url,
        result,
        retries,
        ...(fallbacks ? { fallbacks, candidates: Array.isArray(decision.candidates) ? decision.candidates.length : 1 } : {}),
        ts: new Date().toISOString(),
      };
      steps.push(step);
      history.push(`${chosenDecision.action} ${chosenDecision.label}`);
      if (result?.done || chosenDecision.action === 'done') {
        completed = true;
        break;
      }
    }
    const status = completed ? 'done' : 'max_steps';
    const trace = finalize(status);
    const out = {
      goal,
      steps,
      history,
      ok: completed,
      completed,
      stopped: status,
      ...(targetTrace ? { traceFile: traceInfo?.ok ? traceInfo.file : null } : {}),
      ...(trace.traceError ? { traceError: trace.traceError } : {}),
      trace,
    };
    return out;
  } catch (error) {
    const message = String(error?.message ?? error);
    const trace = finalize('error', { error: message });
    if (trace.traceFile) error.traceFile = trace.traceFile;
    error.trace = trace;
    throw error;
  }
}

// --- CLI -------------------------------------------------------------------
const isCLI = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCLI) {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  try {
    if (argv.includes('--verify-trace')) {
      const tracePath = flag('verify-trace');
      if (!tracePath) throw new Error('--verify-trace requires a trace file');
      const trace = JSON.parse(readFileSync(tracePath, 'utf8'));
      const verdict = verifyBrowserTrace(trace, { requireDone: !argv.includes('--allow-incomplete') });
      emitJson(verdict);
      if (!verdict.ok) process.exit(1);
    } else {
      let input = {};
      if (argv.includes('--stdin')) {
        input = JSON.parse(readFileSync(0, 'utf8'));
      } else {
        const elementsFile = flag('elements');
        const historyFile = flag('history');
        input = {
          goal: flag('goal') || '',
          page: flag('page') || '',
          elements: elementsFile ? JSON.parse(readFileSync(elementsFile, 'utf8')) : [],
          history: historyFile ? JSON.parse(readFileSync(historyFile, 'utf8')) : [],
        };
      }
      if (argv.includes('--execute')) {
        const result = await runBrowserGoal({
          goal: input.goal || flag('goal') || '',
          sessionId: flag('session') || process.env.WEBDRIVER_SESSION || '',
          url: flag('url') || '',
          text: flag('text') || '',
          maxSteps: Number(flag('steps') || 8),
          traceFile: flag('trace') || '',
        });
        emitJson(result);
      } else {
        const result = await decide(input);
        emitJson(result);
        if (result.action === 'error') process.exit(1);
      }
    }
  } catch (e) {
    console.error(`browser-agent: ${e.message}`);
    process.exit(64);
  }
}
