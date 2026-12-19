// browser-decision.test.mjs — ROADMAP LA9 + E3, decided without a browser.
//
// LA9: askChoice probabilities drive multi-candidate actions. A low-confidence
// answer (< 0.6) must yield the deterministic top-2 candidates (executor tries
// them in order); a confident answer yields exactly the top-1.
// E3: a failing selector's element-tree snapshot names the exact missing state.
//
// Everything runs on fixture replies and an injected `ask` — no Laya server,
// no WebDriver, no dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, candidatePlan, captureSnapshot, diagnoseSelector, parseSelector, runBrowserGoal } from '../harness/browser-agent.mjs';

// --- LA9: probabilities drive the action ------------------------------------

const flightPage = {
  goal: 'book a flight to NBO',
  elements: [
    { label: 'Departure', role: 'textbox', op: 'type' },
    { label: 'Destination', role: 'textbox', op: 'type' },
    { label: 'Search', role: 'button' },
  ],
  page: 'flights home',
  history: [],
};

const unsureReply = {
  choice: 'a2',
  confidence: 0.4,
  route: 'auto',
  predictionSet: ['a1', 'a2'],
  probabilities: { a1: 0.45, a2: 0.4, a3: 0.1, done: 0.05 },
  elapsedMs: 11,
};

test('LA9: confidence < 0.6 deterministically selects the top-2 candidates', async () => {
  const result = await decide(flightPage, { ask: async () => unsureReply, explore: true });
  assert.equal(result.why, 'low-confidence-top2');
  assert.equal(result.candidates.length, 2);
  assert.deepEqual(result.candidates.map((c) => c.key), ['a1', 'a2']);
  assert.deepEqual(result.candidates.map((c) => c.element), [1, 2]);
  assert.deepEqual(result.candidates.map((c) => c.probability), [0.45, 0.4]);
  // The primary action is the top candidate (a1 Departure, op type).
  assert.equal(result.action, 'type');
  assert.equal(result.element, 1);
  assert.equal(result.label, 'Departure');
});

const planOptions = [
  { key: 'a1', index: 1, label: 'Departure', element: { op: 'type' } },
  { key: 'a2', index: 2, label: 'Destination', element: {} },
  { key: 'a3', index: 3, label: 'Search', element: {} },
];

test('LA9: ranking is deterministic — probability ties break on option key, not insertion order', () => {
  const r1 = candidatePlan({ confidence: 0.3, probabilities: { a1: 0.5, a2: 0.5, a3: 0 } }, planOptions);
  const r2 = candidatePlan({ confidence: 0.3, probabilities: { a3: 0, a2: 0.5, a1: 0.5 } }, planOptions);
  assert.equal(r1.mode, 'multi');
  assert.deepEqual(r1.candidates.map((c) => c.key), ['a1', 'a2']);
  assert.deepEqual(r2.candidates.map((c) => c.key), ['a1', 'a2']);
});

test('LA9: the 0.6 boundary is exclusive — confidence exactly 0.6 selects top-1', () => {
  const at = candidatePlan({ confidence: 0.6, probabilities: { a1: 0.4, a2: 0.35, a3: 0.25 } }, planOptions);
  const under = candidatePlan({ confidence: 0.59, probabilities: { a1: 0.4, a2: 0.35, a3: 0.25 } }, planOptions);
  assert.equal(at.mode, 'single');
  assert.equal(at.candidates.length, 1);
  assert.equal(under.mode, 'multi');
  assert.equal(under.candidates.length, 2);
});

test('LA9: an unsure DONE never ends the run — candidates are elements', async () => {
  const reply = { choice: 'done', confidence: 0.3, route: 'auto', probabilities: { done: 0.5, a2: 0.3, a3: 0.2 } };
  const result = await decide(flightPage, { ask: async () => reply, explore: true });
  assert.equal(result.why, 'low-confidence-top2');
  assert.deepEqual(result.candidates.map((c) => c.key), ['a2', 'a3']);
  assert.equal(result.action, 'type');
  assert.equal(result.element, 2);
});

test('LA9: a confident DONE still ends the run', async () => {
  const reply = { choice: 'done', confidence: 0.95, route: 'auto', predictionSet: ['done'], probabilities: { done: 0.95, a1: 0.05 } };
  const result = await decide(flightPage, { ask: async () => reply, explore: true });
  assert.equal(result.action, 'done');
  assert.equal(result.element, null);
  assert.equal(result.why, 'route-auto-singleton');
});

test('LA9: confidence >= 0.6 selects exactly the top-1 candidate', async () => {
  const reply = { choice: 'a3', confidence: 0.9, route: 'auto', predictionSet: ['a3'], probabilities: { a1: 0.05, a2: 0.03, a3: 0.87, done: 0.05 }, elapsedMs: 9 };
  const result = await decide(flightPage, { ask: async () => reply, explore: true });
  assert.equal(result.why, 'route-auto-singleton');
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].key, 'a3');
  assert.equal(result.action, 'click');
  assert.equal(result.element, 3);
  assert.equal(result.label, 'Search');
});

test('LA9 explore mode keeps the hard vega gates (abstain/unbound/no-choice/transport)', async () => {
  const cases = [
    [{ ...unsureReply, abstain: true }, 'abstain'],
    [{ ...unsureReply, unbound: true }, 'unbound'],
    [{ ...unsureReply, choice: 'a99' }, 'no-choice'],
  ];
  for (const [reply, why] of cases) {
    const result = await decide(flightPage, { ask: async () => reply, explore: true });
    assert.equal(result.action, 'error', why);
    assert.equal(result.why, why);
    assert.equal(result.error, `vega-gated:${why}`);
  }
  const down = await decide(flightPage, { ask: async () => ({ error: 'server down' }), explore: true });
  assert.equal(down.action, 'error');
  assert.equal(down.error, 'server down');
});

test('LA9: low confidence without probabilities fails honestly instead of guessing', async () => {
  const reply = { choice: 'a1', confidence: 0.2, route: 'auto', probabilities: {} };
  const result = await decide(flightPage, { ask: async () => reply, explore: true });
  assert.equal(result.action, 'error');
  assert.equal(result.why, 'no-probabilities');
  assert.equal(result.error, 'no candidate probabilities');
});

test('LA9: runBrowserGoal tries the next-ranked candidate when the first is stale', async () => {
  const page = { url: 'https://spa.test/', title: 'SPA', text: 'body', elements: [{ index: 1, label: 'Alpha', op: 'click' }, { index: 2, label: 'Beta', op: 'click' }] };
  const acted = [];
  let decideCalls = 0;
  const deps = {
    wd: async () => true,
    loadSession: async () => 'ses_test',
    waitForPage: async () => ({ ready: true, readyState: 'complete', elements: 2 }),
    readPage: async () => page,
    decide: async () => {
      decideCalls += 1;
      return {
        action: 'click', element: 1, label: 'Alpha', confidence: 0.4, elapsedMs: 5, why: 'low-confidence-top2',
        candidates: [
          { action: 'click', element: 1, label: 'Alpha', key: 'a1', probability: 0.45 },
          { action: 'click', element: 2, label: 'Beta', key: 'a2', probability: 0.4 },
        ],
      };
    },
    act: async (sessionId, decision) => {
      acted.push(decision.element);
      if (decision.element === 1) throw new Error('WebDriver 404 POST /session/ses_test/element — {"value":{"error":"no such element"}}');
      return { done: true, action: 'click', label: decision.label };
    },
  };
  const result = await runBrowserGoal({ goal: 'click through', url: page.url, deps });
  assert.deepEqual(acted, [1, 2], 'stale first pick falls through to candidate 2 without re-deciding');
  assert.equal(decideCalls, 1, 'a candidate fallback is not a re-decide');
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].candidatesTried, 2);
  assert.equal(result.steps[0].retries, 0);
  assert.equal(result.steps[0].result.label, 'Beta', 'the executed action is candidate 2');
  assert.ok(result.history.some((h) => h.includes('candidate fallback') && h.includes('Alpha')), 'expected a recorded candidate fallback');
});

// --- E3: element-tree snapshot names the missing state ----------------------

const checkoutPage = {
  url: 'https://shop.test/checkout',
  title: 'Checkout',
  elements: [
    { tag: 'input', role: 'textbox', label: 'Email', id: 'email', classes: ['form-control'] },
    { tag: 'button', role: 'button', label: 'Continue', id: 'continue-btn', classes: ['btn', 'primary'] },
    { tag: 'a', role: 'link', label: 'Cancel', id: '', classes: ['nav-link'] },
  ],
};

test('E3: captureSnapshot captures the element tree from a page read', () => {
  const snap = captureSnapshot(checkoutPage);
  assert.equal(snap.url, 'https://shop.test/checkout');
  assert.equal(snap.title, 'Checkout');
  assert.equal(snap.nodes.length, 3);
  assert.deepEqual(snap.nodes[1].classes, ['btn', 'primary']);
  assert.equal(snap.nodes[1].id, 'continue-btn');
  // Loose input: decision-pipeline rows (role, no tag/id/classes) still snapshot.
  const loose = captureSnapshot({ elements: [{ label: 'Go', role: 'button' }] });
  assert.equal(loose.nodes[0].tag, 'button');
  assert.deepEqual(loose.nodes[0].classes, []);
});

test('E3: parseSelector extracts tag, ids and classes', () => {
  assert.deepEqual(parseSelector('button#go.next.large'), { tag: 'button', ids: ['go'], classes: ['next', 'large'] });
  assert.deepEqual(parseSelector('.checkout [data-role="pay"]'), { tag: '', ids: [], classes: ['checkout'] });
  assert.deepEqual(parseSelector('#app'), { tag: '', ids: ['app'], classes: [] });
});

test('E3: a missing selector is diagnosed with the exact missing state', () => {
  const msg = diagnoseSelector(captureSnapshot(checkoutPage), '#submit-btn');
  assert.match(msg, /^selector "#submit-btn" not found/);
  assert.match(msg, /3 element\(s\)/);
  assert.match(msg, /no element has id "submit-btn"/);
  assert.match(msg, /button#continue-btn "Continue"/, 'names the nearest element by name');
});

test('E3: an empty snapshot says the page rendered nothing (blank / un-hydrated)', () => {
  const msg = diagnoseSelector(captureSnapshot({ url: 'https://x.test/', title: '', elements: [] }), '.checkout-form');
  assert.match(msg, /selector "\.checkout-form" not found/);
  assert.match(msg, /rendered 0 elements/);
  assert.match(msg, /blank page|hydrated/);
});

test('E3: a whole missing tag is named with the page tally', () => {
  const msg = diagnoseSelector(captureSnapshot(checkoutPage), 'section.receipt');
  assert.match(msg, /no <section> elements exist/);
  assert.match(msg, /1 a, 1 button, 1 input/);
  assert.match(msg, /no element has class "receipt"/);
});

test('E3: an existing id that the full selector still misses is named as such', () => {
  const msg = diagnoseSelector(captureSnapshot(checkoutPage), '#continue-btn.disabled');
  assert.match(msg, /element #continue-btn exists but fails another part of the selector/);
  assert.match(msg, /no element has class "disabled"/);
});
