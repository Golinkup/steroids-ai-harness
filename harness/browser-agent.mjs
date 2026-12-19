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
//
// With --explore (ROADMAP LA9) a low-confidence answer (< 0.6) does not gate
// out: the ranked top-2 candidates come back in `candidates` and the executor
// (runBrowserGoal) tries them in order before giving up on the step.
// captureSnapshot()/diagnoseSelector() (ROADMAP E3) turn a missing selector
// into a named state: what the element tree actually contains.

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

// LA9: rank the answer's probabilities into decision-shaped candidates. Done
// is never a candidate (an unsure "nothing to do" must not end the run; only a
// confident DONE does, handled by decide()). Deterministic: probability desc,
// option key asc breaks ties, so the same reply always yields the same order.
export function candidatePlan(reply, options, { threshold = 0.6, count = 2 } = {}) {
  const confidence = Number(reply?.confidence ?? 0);
  const low = confidence < threshold;
  const ranked = Object.entries(reply?.probabilities || {})
    .filter(([key]) => key !== 'done')
    .sort((a, b) => Number(b[1]) - Number(a[1]) || String(a[0]).localeCompare(String(b[0])));
  const candidates = ranked.slice(0, low ? Math.max(1, count) : 1).map(([key, probability]) => {
    const o = options.find((x) => x.key === key);
    return {
      key,
      probability: Number(probability),
      action: o?.element?.op === 'type' ? 'type' : 'click',
      element: o?.index ?? null,
      label: o?.label ?? key,
    };
  });
  return { mode: low ? 'multi' : 'single', confidence, candidates };
}

export async function decide(input = {}, { ask = askChoice, minConfidence = 0.5, explore = false, exploreThreshold = 0.6 } = {}) {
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

  // LA9 explore mode: hard vega failures (transport/abstain/unbound/no-choice)
  // still gate out, but a unsure answer is answered with ranked candidates
  // instead of an error — the executor tries them in order. Probabilities,
  // never the prose, drive the choice.
  if (explore) {
    const predictionSet = reply?.predictionSet ?? reply?.prediction_set ?? null;
    const hard = !new Set(Object.keys(criteria)).has(reply?.choice)
      ? 'no-choice'
      : reply?.abstain === true ? 'abstain'
      : reply?.unbound === true ? 'unbound'
      : null;
    const gated = (why) => ({
      action: 'error',
      error: `vega-gated:${why}`,
      why,
      choice: reply?.choice ?? null,
      confidence: Number(reply?.confidence ?? 0),
      route: reply?.route ?? null,
      abstain: reply?.abstain ?? false,
      predictionSet,
      probabilities: reply?.probabilities || {},
      top: ranked,
      elapsedMs: reply?.elapsedMs,
    });
    if (hard) return gated(hard);
    const plan = candidatePlan(reply, options, { threshold: exploreThreshold, count: 2 });
    if (chosen?.key === 'done' && plan.confidence >= exploreThreshold) {
      return {
        action: 'done',
        element: null,
        label: 'DONE',
        confidence: reply.confidence,
        candidates: [],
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
    if (!plan.candidates.length) {
      return { ...gated('confidence'), error: 'no candidate probabilities', why: 'no-probabilities' };
    }
    const primary = plan.candidates[0];
    return {
      action: primary.action,
      element: primary.element,
      label: primary.label,
      confidence: reply.confidence,
      candidates: plan.candidates,
      probabilities: reply.probabilities || {},
      top: ranked,
      model: reply.model ?? null,
      routing: reply.routing?.model ?? null,
      elapsedMs: reply.elapsedMs,
      route: reply.route ?? null,
      abstain: reply.abstain ?? false,
      predictionSet,
      why: plan.mode === 'multi' ? 'low-confidence-top2' : 'route-auto-singleton',
    };
  }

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

// --- E3: element-tree snapshot — failures name the exact missing state ------
// A bare "selector X not found" forces the next agent to re-discover the page
// from scratch. Capture the element tree once at check time and diagnose the
// selector against it: which part is missing, what the page does contain, and
// the nearest elements by name. Pure functions — fixtures test them, no browser.

export function parseSelector(sel) {
  const s = String(sel ?? '');
  return {
    tag: /^([a-z][a-z0-9-]*)/i.exec(s)?.[1]?.toLowerCase() ?? '',
    ids: [...s.matchAll(/#([\w-]+)/g)].map((m) => m[1]),
    classes: [...s.matchAll(/\.([\w-]+)/g)].map((m) => m[1]),
  };
}

const tokensOf = (text) => new Set(String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1));

function nearestNodes(nodes, selector, limit = 3) {
  const want = tokensOf(selector);
  if (!want.size) return [];
  return nodes
    .map((n, i) => {
      const have = tokensOf(`${n.tag ?? ''} ${n.id ?? ''} ${(n.classes ?? []).join(' ')} ${n.label ?? ''} ${n.role ?? ''}`);
      let score = 0;
      for (const t of want) if (have.has(t)) score += 1;
      return { n, i, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.n);
}

function tagTally(nodes) {
  const counts = new Map();
  for (const n of nodes) {
    const t = String(n.tag ?? '?').toLowerCase() || '?';
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4).map(([t, c]) => `${c} ${t}`).join(', ');
}

const formatNode = (n) => `${n.tag || 'element'}${n.id ? `#${n.id}` : ''}${n.label ? ` "${n.label}"` : ''}`;

// `page` is anything readPage()-shaped: { url, title, elements: [...] }.
// Node shape kept loose (id/classes optional) so snapshots of older reads and
// hand-built fixtures diagnose identically.
export function captureSnapshot(page = {}, { maxNodes = 300 } = {}) {
  const rows = asArray(page.elements ?? page.nodes);
  return {
    url: page.url ?? '',
    title: page.title ?? '',
    nodes: rows.slice(0, maxNodes).map((el) => ({
      tag: String(el.tag ?? el.role ?? 'element').toLowerCase(),
      role: String(el.role ?? ''),
      label: String(el.label ?? el.name ?? el.text ?? '').slice(0, 120),
      id: String(el.id ?? ''),
      classes: Array.isArray(el.classes) ? el.classes.map(String) : [],
      visible: el.visible !== false,
    })),
  };
}

// Call ONLY after the driver has established the selector is missing (page.$ /
// waitForSelector failed) — this names the state, it does not re-decide it.
export function diagnoseSelector(snapshot, selector) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const sel = String(selector ?? '').trim();
  if (!nodes.length) {
    return `selector "${sel}" not found: element-tree snapshot is empty — the page rendered 0 elements (blank page, or the DOM had not hydrated when the snapshot was taken)`;
  }
  const want = parseSelector(sel);
  const facts = [];
  if (want.tag) {
    const same = nodes.filter((n) => String(n.tag ?? '').toLowerCase() === want.tag);
    facts.push(same.length
      ? `${same.length} <${want.tag}> element(s) exist but none match the full selector`
      : `no <${want.tag}> elements exist (page has ${tagTally(nodes)})`);
  }
  for (const id of want.ids) {
    facts.push(nodes.some((n) => String(n.id) === id)
      ? `element #${id} exists but fails another part of the selector`
      : `no element has id "${id}"`);
  }
  for (const cls of want.classes) {
    facts.push(nodes.some((n) => (n.classes ?? []).includes(cls))
      ? `class "${cls}" exists on some element but not the one the full selector needs`
      : `no element has class "${cls}"`);
  }
  const near = nearestNodes(nodes, sel, 3);
  return `selector "${sel}" not found: snapshot has ${nodes.length} element(s)`
    + (facts.length ? `; ${facts.join('; ')}` : '')
    + (near.length ? `; nearest by name: ${near.map(formatNode).join(', ')}` : '');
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
    let settled = false;
    let candidatesTried = 0;
    for (;;) {
      decision = await decideAction({ goal, elements: page.elements, page: `${page.title}\n${page.url}\n${page.text}`, history });
      if (decision.action === 'error') throw new Error(decision.error);
      // LA9: a low-confidence decision carries ranked candidates; a stale first
      // pick falls through to the next one instead of burning a re-decide.
      const queue = Array.isArray(decision.candidates) && decision.candidates.length ? decision.candidates : [decision];
      for (let ci = 0; ci < queue.length; ci++) {
        const cand = { ...decision, ...queue[ci] };
        candidatesTried += 1;
        try {
          result = await doAct(sessionId, cand, text);
          settled = true;
          break;
        } catch (error) {
          if (ci + 1 < queue.length && isStaleElementError(error.message)) {
            history.push(`candidate fallback: "${cand.label}" failed before acting; trying next of ${queue.length}`);
            continue;
          }
          if (!isStaleElementError(error.message) || retries >= MAX_LOOKUP_RETRIES) throw error;
          retries += 1;
          history.push(`retry ${retries}: "${decision.label}" was replaced in the DOM before the click`);
          page = await read();
          if (!page?.elements?.length) throw error;
          break;
        }
      }
      if (settled) break;
    }
    const step = { step: i + 1, action: decision.action, label: decision.label, confidence: decision.confidence, elapsedMs: decision.elapsedMs, url: page.url, result, retries, candidatesTried };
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
      const result = await decide(input, { explore: argv.includes('--explore') });
      console.log(JSON.stringify(result, null, 2));
      if (result.action === 'error') process.exit(1);
    }
  } catch (e) {
    console.error(`browser-agent: ${e.message}`);
    process.exit(64);
  }
}
