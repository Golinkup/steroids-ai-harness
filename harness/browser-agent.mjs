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

import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { askChoice } from './core/laya-core.mjs';
import { acceptVegaChoice } from './core/orchestrator-core.mjs';

const DEFAULT_INSTRUCTIONS =
  'Pick the single next browser action that advances the goal. ' +
  'Choose DONE only when the goal is already fully satisfied.';

const asArray = (value) => (Array.isArray(value) ? value : []);
const asText = (value) => {
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? null);
};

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

export async function decide(input = {}, { ask = askChoice, minConfidence = 0.5 } = {}) {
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

  const chosen = options.find((o) => o.key === reply?.choice);
  const ranked = Object.entries(reply?.probabilities || {})
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 5)
    .map(([key, probability]) => {
      const o = options.find((x) => x.key === key);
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

  return {
    action: chosen?.key === 'done' ? 'done' : chosen?.element?.op === 'type' ? 'type' : 'click',
    element: chosen?.index ?? null,
    label: chosen?.label ?? reply.choice,
    confidence: reply.confidence,
    probabilities: reply.probabilities || {},
    top: ranked,
    model: reply.model ?? null,
    routing: reply.routing?.model ?? null,
    elapsedMs: reply.elapsedMs,
    route: reply.route ?? null,
    abstain: reply.abstain ?? false,
    predictionSet,
    why: 'route-auto-singleton',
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

// `deps` lets a test drive the whole loop with fakes — no browser, no Laya, no
// VM. Defaults are the real functions, so production behaviour is unchanged;
// this exists only so the DOM-race retry below can be verified for real instead
// of with a placeholder test that merely asserts the export exists.
export async function runBrowserGoal({ goal = '', sessionId, url = '', text = '', maxSteps = 8, settleMs = 15000, deps = {} } = {}) {
  const { wd: navigate = wd, loadSession: load = loadSession, readPage: readOne = readPage, decide: decideAction = decide, act: doAct = act, waitForPage: waitPage = waitForPage } = deps;
  if (!goal) throw new Error('goal is required');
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
  const history = [];
  const steps = [];
  await wait();
  let retries = 0;
  for (let i = 0; i < maxSteps; i++) {
    let page = await read();
    if (!page?.elements?.length) {
      throw new Error(`page has no interactive elements after waiting ${settleMs}ms (url=${page?.url ?? url}, title=${page?.title ?? ''})`);
    }
    let decision;
    let result;
    for (;;) {
      decision = await decideAction({ goal, elements: page.elements, page: `${page.title}\n${page.url}\n${page.text}`, history });
      if (decision.action === 'error') throw new Error(decision.error);
      try {
        result = await doAct(sessionId, decision, text);
        break;
      } catch (error) {
        if (!isStaleElementError(error.message) || retries >= MAX_LOOKUP_RETRIES) throw error;
        retries += 1;
        history.push(`retry ${retries}: "${decision.label}" was replaced in the DOM before the click`);
        page = await read();
        if (!page?.elements?.length) throw error;
      }
    }
    const step = { step: i + 1, action: decision.action, label: decision.label, confidence: decision.confidence, elapsedMs: decision.elapsedMs, url: page.url, result, retries };
    steps.push(step);
    history.push(`${decision.action} ${decision.label}`);
    if (result.done || decision.action === 'done') break;
  }
  return { goal, steps, history };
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
      });
      console.log(JSON.stringify(result, null, 2));
    } else {
      const result = await decide(input);
      console.log(JSON.stringify(result, null, 2));
      if (result.action === 'error') process.exit(1);
    }
  } catch (e) {
    console.error(`browser-agent: ${e.message}`);
    process.exit(64);
  }
}
