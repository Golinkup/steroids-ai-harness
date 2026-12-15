import test from 'node:test';
import assert from 'node:assert/strict';
import { pageReady, waitForPage, isStaleElementError, runBrowserGoal, buildDecisionInput, decide } from '../harness/browser-agent.mjs';

test('pageReady requires a complete document AND at least one element', () => {
  assert.equal(pageReady({ readyState: 'loading', elements: 12 }), false);
  assert.equal(pageReady({ readyState: 'interactive', elements: 12 }), false);
  assert.equal(pageReady({ readyState: 'complete', elements: 0 }), false);
  assert.equal(pageReady({ readyState: 'complete', elements: 3 }), true);
  assert.equal(pageReady({ readyState: 'complete', elements: '7' }), true); // strings from WebDriver
  assert.equal(pageReady({}), false);
});

test('waitForPage resolves as soon as the page is ready', async () => {
  let calls = 0;
  const started = Date.now();
  const result = await waitForPage('ses_fake', {
    timeoutMs: 5000,
    pollMs: 5,
    probe: async () => {
      calls += 1;
      return calls < 3 ? { readyState: 'loading', elements: 0 } : { readyState: 'complete', elements: 20 };
    },
  });
  assert.equal(result.ready, true);
  assert.equal(result.elements, 20);
  assert.equal(calls, 3);
  assert.ok(result.waitedMs >= 0 && result.waitedMs < 5000, `waitedMs=${result.waitedMs}`);
  assert.ok(Date.now() - started < 5000, 'must not wait for the full timeout');
});

test('waitForPage gives up (does not hang) on a page that never renders', async () => {
  const started = Date.now();
  const result = await waitForPage('ses_fake', {
    timeoutMs: 60,
    pollMs: 10,
    probe: async () => ({ readyState: 'complete', elements: 0 }),
  });
  assert.equal(result.ready, false);
  assert.equal(result.elements, 0);
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`);
});

test('a DOM race is recognised as stale, not as a real failure', () => {
  assert.equal(isStaleElementError('WebDriver 404 POST /session/x/element — {"value":{"error":"no such element"}}'), true);
  assert.equal(isStaleElementError('stale element reference: element is not attached to the page document'), true);
  assert.equal(isStaleElementError('element not interactable'), false);
  assert.equal(isStaleElementError('WebDriver 500 POST /session/x/url — internal error'), false);
  assert.equal(isStaleElementError(''), false);
});

test('waitForPage survives a probe that throws and keeps polling', async () => {
  let calls = 0;
  const result = await waitForPage('ses_fake', {
    timeoutMs: 2000,
    pollMs: 5,
    probe: async () => {
      calls += 1;
      if (calls < 2) throw new Error('stale element reference');
      return { readyState: 'complete', elements: 1 };
    },
  });
  assert.equal(result.ready, true);
  assert.equal(calls, 2);
});

test('buildDecisionInput throws the honest errors instead of guessing', () => {
  assert.throws(() => buildDecisionInput({ goal: 'x', elements: [] }), /no elements to choose from/);
  assert.throws(() => buildDecisionInput({ goal: '', elements: [{ label: 'A' }] }), /goal is required/);
});

test('buildDecisionInput builds 1-based criteria plus a DONE option', () => {
  const { criteria, options, stateText } = buildDecisionInput({
    goal: 'book a flight',
    elements: [{ label: 'Go', role: 'button' }, { label: 'From', role: 'textbox', op: 'type', value: 'JFK' }],
    page: 'home',
    history: ['click Go'],
  });
  assert.equal(criteria.a1, 'Click Go (button)');
  assert.equal(criteria.a2, 'Type into From (textbox, current value "JFK")');
  assert.match(criteria.done, /DONE/);
  assert.equal(options[0].index, 1);
  assert.equal(options[options.length - 1].key, 'done');
  assert.equal(options[options.length - 1].index, null);
  assert.match(stateText, /book a flight/);
  assert.match(stateText, /1\. click Go/);
});

test('buildDecisionInput caps the option list at maxOptions (plus DONE)', () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ label: `E${i + 1}` }));
  const { options } = buildDecisionInput({ goal: 'g', elements: many, maxOptions: 40 });
  assert.equal(options.length, 41); // 40 elements + DONE
  assert.equal(options[39].index, 40);
});

// Real behaviour, injected fakes: no browser, no Laya server, no VM. Proves the
// documented "retry once when a live SPA re-renders mid-click" path actually
// reruns — the thing the old placeholder test only pretended to check.
test('runBrowserGoal retries once when a live SPA re-renders mid-click', async () => {
  const page = { url: 'https://spa.test/', title: 'SPA', text: 'body', elements: [{ index: 1, label: 'Alpha', op: 'click' }, { index: 2, label: 'Beta', op: 'click' }] };
  let actCalls = 0;
  let decideCalls = 0;
  const deps = {
    wd: async () => true,
    loadSession: async () => 'ses_test',
    waitForPage: async () => ({ ready: true, readyState: 'complete', elements: 2 }),
    readPage: async () => page,
    decide: async () => { decideCalls += 1; return { action: 'click', element: (decideCalls % 2) + 1, label: 'pick', confidence: 0.9, elapsedMs: 1 }; },
    act: async () => {
      actCalls += 1;
      if (actCalls === 1) throw new Error('WebDriver 404 POST /session/ses_test/element — {"value":{"error":"no such element"}}');
      if (actCalls === 2) return { done: false, action: 'click', label: 'pick' };
      return { done: true, action: 'click', label: 'pick' };
    },
  };
  const result = await runBrowserGoal({ goal: 'click through the SPA', url: page.url, maxSteps: 8, deps });
  assert.equal(result.steps.length, 2);
  assert.equal(actCalls, 3);
  assert.equal(decideCalls, 3);
  assert.ok(result.history.some((h) => h.startsWith("retry 1:")), 'expected a recorded DOM-race retry');
  assert.equal(result.steps[0].retries, 1, 'first step carries the retry count');
  assert.equal(result.steps[1].result.done, true, 'loop stops when an action reports done');
});

// --- decide() Vega gate: fake `ask` only, no server -------------------------
const decideInput = {
  goal: 'click Go',
  elements: [{ label: 'Go', role: 'button' }, { label: 'Other', role: 'button' }],
  page: 'page text',
  history: [],
};
const goodReply = (over = {}) => ({
  choice: 'a1',
  confidence: 0.9,
  route: 'auto',
  predictionSet: ['a1'],
  probabilities: { a1: 0.9, a2: 0.1, done: 0 },
  elapsedMs: 12,
  ...over,
});
const fakeAsk = (reply) => async () => reply;

test('decide accepts a route-auto singleton a1 and maps it to click', async () => {
  const result = await decide(decideInput, { ask: fakeAsk(goodReply()) });
  assert.equal(result.action, 'click');
  assert.equal(result.element, 1);
  assert.equal(result.label, 'Go');
  assert.equal(result.route, 'auto');
  assert.equal(result.why, 'route-auto-singleton');
  assert.deepEqual(result.predictionSet, ['a1']);
  assert.equal(result.abstain, false);
});

test('decide accepts a route-auto singleton done and maps it to done', async () => {
  const result = await decide(decideInput, { ask: fakeAsk(goodReply({ choice: 'done', predictionSet: ['done'] })) });
  assert.equal(result.action, 'done');
  assert.equal(result.element, null);
  assert.equal(result.why, 'route-auto-singleton');
});

test('decide turns a throwing ask into an error result, not a throw', async () => {
  const result = await decide(decideInput, { ask: async () => { throw new Error('server down'); } });
  assert.equal(result.action, 'error');
  assert.equal(result.error, 'server down');
});

const noConfidenceReply = goodReply();
delete noConfidenceReply.confidence;

const gatedCases = [
  ['abstain', goodReply({ abstain: true }), 'abstain'],
  ['unbound', goodReply({ unbound: true }), 'unbound'],
  ['route-review', goodReply({ route: 'review' }), 'route-review'],
  ['route-null', goodReply({ route: null }), 'no-route-fields'],
  ['prediction-set empty', goodReply({ predictionSet: [] }), 'prediction-set-not-singleton'],
  ['prediction-set multi', goodReply({ predictionSet: ['a1', 'a2'] }), 'prediction-set-not-singleton'],
  ['prediction-set mismatch', goodReply({ predictionSet: ['a2'] }), 'prediction-set-not-singleton'],
  ['confidence 0.4', goodReply({ confidence: 0.4 }), 'confidence'],
  ['confidence missing', noConfidenceReply, 'confidence'],
  ['unknown choice', goodReply({ choice: 'a99' }), 'no-choice'],
];

for (const [name, reply, why] of gatedCases) {
  test(`decide gates out ${name} -> vega-gated:${why}`, async () => {
    const result = await decide(decideInput, { ask: fakeAsk(reply) });
    assert.equal(result.action, 'error');
    assert.equal(result.why, why);
    assert.equal(result.error, `vega-gated:${why}`);
    assert.equal(result.choice, reply.choice ?? null);
    assert.equal(result.route, reply.route ?? null);
    assert.deepEqual(result.predictionSet, reply.predictionSet ?? null);
    assert.ok(Array.isArray(result.top));
  });
}

test('runBrowserGoal never calls act when decide is vega-gated', async () => {
  const page = { url: 'https://spa.test/', title: 'SPA', text: 'body', elements: [{ index: 1, label: 'Alpha', op: 'click' }] };
  let actCalls = 0;
  const deps = {
    wd: async () => true,
    loadSession: async () => 'ses_test',
    waitForPage: async () => ({ ready: true, readyState: 'complete', elements: 1 }),
    readPage: async () => page,
    decide: (input) => decide(input, { ask: fakeAsk(goodReply({ route: 'review' })) }),
    act: async () => { actCalls += 1; return { done: false }; },
  };
  await assert.rejects(
    () => runBrowserGoal({ goal: 'click Alpha', url: page.url, deps }),
    /vega-gated:route-review/,
  );
  assert.equal(actCalls, 0);
});
