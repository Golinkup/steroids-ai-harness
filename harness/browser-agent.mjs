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

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { askChoice } from './core/laya-core.mjs';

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
    criteria[key] = `Click ${label} (${role}${value})`;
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

export async function decide(input = {}) {
  const { stateText, criteria, options } = buildDecisionInput(input);
  const reply = await askChoice({
    stateText,
    instructions: input.instructions || DEFAULT_INSTRUCTIONS,
    criteria,
    question: 'action',
  });

  const chosen = options.find((o) => o.key === reply.choice);
  const ranked = Object.entries(reply.probabilities || {})
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 5)
    .map(([key, probability]) => {
      const o = options.find((x) => x.key === key);
      return { key, label: o?.label ?? key, probability: Number(probability) };
    });

  if (reply.error) return { action: 'error', error: reply.error, elapsedMs: reply.elapsedMs };

  return {
    action: chosen?.key === 'done' ? 'done' : 'click',
    element: chosen?.index ?? null,
    label: chosen?.label ?? reply.choice,
    confidence: reply.confidence,
    probabilities: reply.probabilities || {},
    top: ranked,
    model: reply.model ?? null,
    routing: reply.routing?.model ?? null,
    elapsedMs: reply.elapsedMs,
  };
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
    const result = await decide(input);
    console.log(JSON.stringify(result, null, 2));
    if (result.action === 'error') process.exit(1);
  } catch (e) {
    console.error(`browser-agent: ${e.message}`);
    process.exit(64);
  }
}
