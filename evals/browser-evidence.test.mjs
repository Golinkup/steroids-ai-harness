// browser-evidence.test.mjs — ROADMAP E2 (video), E3 (element tree), E4 (HAR).
// Everything runs against fake browser/page emitters: no Playwright install,
// no network, no real HOME. The fakes mirror Playwright's real contract at the
// points harness/evidence.mjs touches it:
//   - recordVideo is requested at context creation and may be REJECTED by the
//     browser (graceful fallback must keep the check running);
//   - the video file only exists after context.close() (Playwright writes it
//     on close), so finalizeVideo must run last;
//   - request/response objects expose sync getters + async allHeaders(), and
//     failure() is { errorText };
//   - page.evaluate(collectElementTreeInPage) returns the raw in-page tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  webEvidencePaths,
  createHarCapture,
  startHarCapture,
  openWebEvidencePage,
  normalizeElementTree,
  captureElementTree,
  writeElementTree,
  describeMissingSelector,
  ELEMENT_TREE_SCHEMA,
} from '../harness/evidence.mjs';

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// --- fake page emitter (Playwright page event surface) ------------------------
function fakePage({ evaluateImpl = null, videoSrc = null } = {}) {
  const listeners = new Map();
  return {
    title: 'Fake page',
    on(event, fn) { listeners.set(event, [...(listeners.get(event) || []), fn]); },
    off(event, fn) { listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn)); },
    emit(event, ...args) { for (const fn of listeners.get(event) || []) fn(...args); },
    listenerCount(event) { return (listeners.get(event) || []).length; },
    async evaluate(fn, arg) {
      if (evaluateImpl) return evaluateImpl(fn, arg);
      return { url: 'https://app.test/', title: 'Fake page', nodes: [] };
    },
    video() { return videoSrc ? { path: async () => videoSrc } : null; },
  };
}

function fakeRequest({ url = 'https://app.test/api/quote', method = 'POST', status = 200, failWith = null } = {}) {
  const req = {
    url: () => url,
    method: () => method,
    postData: () => '{"from":"NBO"}',
    resourceType: () => 'xhr',
    failure: () => failWith,
    allHeaders: async () => ({ 'content-type': 'application/json' }),
  };
  const resp = {
    request: () => req,
    status: () => (failWith ? 0 : status),
    statusText: () => (failWith ? '' : 'OK'),
    url: () => url,
    allHeaders: async () => ({ 'content-type': 'application/json', 'content-length': '42' }),
  };
  return { req, resp };
}

// --- fake browser (newContext surface + video support toggle) -----------------
function fakeBrowser({ videoSupported = true, dir } = {}) {
  const sessions = [];
  return {
    sessions,
    async newContext(options = {}) {
      if (options.recordVideo && !videoSupported) {
        throw new Error('Record video is not supported in this build');
      }
      const recording = Boolean(options.recordVideo);
      const videoSrc = recording ? path.join(dir, `video-${sessions.length}.webm`) : null;
      const page = fakePage({ videoSrc });
      const context = {
        recording,
        closed: false,
        async newPage() { return page; },
        async close() {
          context.closed = true;
          // Playwright semantics: the video lands on disk at context close.
          if (recording && videoSrc && !fs.existsSync(videoSrc)) {
            fs.writeFileSync(videoSrc, Buffer.from('FAKE-WEBM-BYTES'));
          }
        },
      };
      const session = { context, page };
      sessions.push(session);
      return context;
    },
  };
}

// --- E4: HAR capture -----------------------------------------------------------
test('HAR capture records requests into a HAR 1.2 log and writes it atomically', async () => {
  const dir = tmp('har-');
  const file = path.join(dir, 'sub', 'net.har');
  const page = fakePage();
  const capture = startHarCapture(page, file);
  const { req, resp } = fakeRequest();
  page.emit('request', req);
  page.emit('response', resp);
  page.emit('requestfinished', req);
  const result = await capture.stop();
  assert.equal(result.ok, true);
  assert.equal(result.written, true);
  assert.equal(result.entries, 1);
  assert.equal(result.file, file);
  const har = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.entries.length, 1);
  const entry = har.log.entries[0];
  assert.equal(entry.request.method, 'POST');
  assert.equal(entry.request.url, 'https://app.test/api/quote');
  assert.deepEqual(entry.request.queryString, []);
  assert.equal(entry.request.postData, '{"from":"NBO"}');
  assert.equal(entry.response.status, 200);
  assert.equal(entry.response.content.mimeType, 'application/json');
  assert.ok(entry.timings.wait >= 0);
  assert.ok(Number.isFinite(Date.parse(entry.startedDateTime)));
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp-')).length, 0,
    'no temp files may remain');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('HAR capture keeps failed requests with their error text and detaches listeners', async () => {
  const dir = tmp('har-fail-');
  const page = fakePage();
  const capture = createHarCapture(page);
  const { req } = fakeRequest({ url: 'https://app.test/track', failWith: { errorText: 'net::ERR_CONNECTION_RESET' } });
  page.emit('request', req);
  page.emit('requestfailed', req);
  assert.equal(capture.count(), 1);
  const stopped = await capture.stop({ write: false });
  assert.equal(stopped.entries, 1);
  assert.equal(stopped.har.log.entries[0]._failureText, 'net::ERR_CONNECTION_RESET');
  assert.equal(page.listenerCount('request'), 0, 'stop() must detach every listener');
  page.emit('request', req); // late event after detach must not record
  assert.equal(capture.count(), 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- E3: element tree ----------------------------------------------------------
const rawTree = {
  url: 'https://app.test/checkout',
  title: 'Checkout',
  truncated: false,
  nodes: [
    { tag: 'h1', selector: 'h1', path: 'h1', text: 'Checkout', visible: true, attrs: {} },
    { tag: 'button', selector: '#pay', path: 'body > button#pay', text: 'Pay now', visible: true, attrs: { id: 'pay' } },
    { tag: 'input', selector: 'input[name="card"]', path: 'body > input[name="card"]', text: '', visible: false, attrs: { name: 'card' }, value: '4111' },
  ],
};

test('normalizeElementTree pins the snapshot schema and caps nodes', () => {
  const tree = normalizeElementTree(rawTree, { maxNodes: 2 });
  assert.equal(tree.schema, ELEMENT_TREE_SCHEMA);
  assert.equal(tree.url, 'https://app.test/checkout');
  assert.equal(tree.count, 2);
  assert.equal(tree.truncated, true);
  assert.equal(tree.nodes[1].selector, '#pay');
});

test('describeMissingSelector names the exact missing state with nearest candidates', () => {
  const tree = normalizeElementTree(rawTree);
  const missing = describeMissingSelector('#submit-order', tree);
  assert.equal(missing.found, false);
  assert.equal(missing.count, 3);
  assert.match(missing.message, /"#submit-order" not found in element tree/);
  assert.match(missing.message, /3 node\(s\)/);
  assert.match(missing.message, /2 visible/);
  assert.match(missing.message, /nearest:/);
  // The pay button is the nearest actionable candidate for a submit selector.
  assert.ok(missing.nearby.some((n) => n.attrs?.id === 'pay'), 'nearest must include the pay button');

  const found = describeMissingSelector('#pay', tree);
  assert.equal(found.found, true);
  assert.match(found.message, /matched 1 node/);

  // Collected trees carry full paths (body > button#pay); a compound selector
  // must still resolve to the real element instead of being called missing.
  assert.equal(describeMissingSelector('button#pay', tree).found, true);
  assert.equal(describeMissingSelector('input[name="card"]', tree).found, true);
  assert.equal(describeMissingSelector('input[name="unknown"]', tree).found, false);
});

test('captureElementTree normalizes page.evaluate output and reports evaluate failures', async () => {
  const page = fakePage({ evaluateImpl: async () => rawTree });
  const tree = await captureElementTree(page);
  assert.equal(tree.url, 'https://app.test/checkout');
  assert.equal(tree.count, 3);
  assert.ok(Number.isFinite(Date.parse(tree.capturedAt)));

  const broken = await captureElementTree({ evaluate: async () => { throw new Error('Execution context was destroyed'); } });
  assert.match(broken.error, /Execution context was destroyed/);
  assert.equal(broken.count, 0);

  const noEvaluate = await captureElementTree({});
  assert.match(noEvaluate.error, /page\.evaluate unavailable/);
});

test('writeElementTree persists a JSON snapshot atomically', async () => {
  const dir = tmp('tree-');
  const file = path.join(dir, 'snap.elements.json');
  const page = fakePage({ evaluateImpl: async () => rawTree });
  const result = await writeElementTree(page, file);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.file, file);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.schema, ELEMENT_TREE_SCHEMA);
  assert.equal(onDisk.count, 3);
  // An explicit tree skips evaluate entirely.
  const again = await writeElementTree(null, file, { tree: rawTree });
  assert.equal(again.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).count, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- E2: video + the combined evidence page ------------------------------------
test('webEvidencePaths derives stable, safe artifact paths from id + timestamp', () => {
  const paths = webEvidencePaths('/tmp/ev', 'web check!#1', Date.UTC(2026, 11, 23, 10, 30, 0));
  assert.equal(paths.dir, '/tmp/ev');
  assert.match(paths.base, /^web_check_1-2026-12-23T10-30-00-000Z$/);
  assert.ok(paths.screenshot.endsWith('.png'));
  assert.ok(paths.video.endsWith('.webm'));
  assert.ok(paths.har.endsWith('.har'));
  assert.ok(paths.elementTree.endsWith('.elements.json'));
});

test('openWebEvidencePage keeps video + HAR + element tree for failures', async () => {
  const dir = tmp('webfail-');
  const evidenceDir = path.join(dir, 'evidence');
  const browser = fakeBrowser({ dir });
  const opened = await openWebEvidencePage(browser, { id: 'web', evidenceDir, now: Date.UTC(2026, 11, 23) });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.video.enabled, true);
  const { req, resp } = fakeRequest();
  opened.page.emit('request', req);
  opened.page.emit('response', resp);
  const closed = await opened.close({ failed: true });
  assert.equal(closed.ok, true);
  assert.equal(closed.video.kept, true);
  assert.equal(closed.video.file, opened.paths.video);
  assert.equal(fs.readFileSync(closed.video.file, 'utf8'), 'FAKE-WEBM-BYTES');
  assert.equal(closed.har.written, true);
  const har = JSON.parse(fs.readFileSync(closed.har.file, 'utf8'));
  assert.equal(har.log.entries.length, 1, 'HAR must be built while the page is alive');
  assert.equal(closed.elementTree.ok, true);
  assert.equal(fs.existsSync(closed.elementTree.file), true);
  assert.equal(browser.sessions[0].context.closed, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('openWebEvidencePage discards video + HAR on a passing close', async () => {
  const dir = tmp('webpass-');
  const browser = fakeBrowser({ dir });
  const opened = await openWebEvidencePage(browser, { id: 'web', evidenceDir: path.join(dir, 'evidence') });
  const { req, resp } = fakeRequest();
  opened.page.emit('request', req);
  opened.page.emit('response', resp);
  const closed = await opened.close({ failed: false });
  assert.equal(closed.video.kept, false);
  assert.equal(fs.existsSync(opened.paths.video), false);
  assert.equal(closed.har.written, false);
  assert.equal(fs.existsSync(opened.paths.har), false);
  assert.equal(closed.elementTree, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('openWebEvidencePage degrades gracefully when the browser rejects recordVideo', async () => {
  const dir = tmp('webnovid-');
  const browser = fakeBrowser({ videoSupported: false, dir });
  const opened = await openWebEvidencePage(browser, { id: 'web', evidenceDir: path.join(dir, 'evidence') });
  assert.equal(opened.ok, true, 'a missing video feature must not fail the check');
  assert.equal(opened.video.enabled, false);
  assert.match(opened.video.error, /not supported/);
  const closed = await opened.close({ failed: true });
  assert.equal(closed.ok, true);
  assert.equal(closed.video.recorded, false);
  assert.equal(closed.video.kept, false);
  // HAR + element tree still work without video.
  assert.equal(closed.har.written, true);
  assert.equal(closed.elementTree.ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('openWebEvidencePage reports an unusable browser instead of throwing', async () => {
  const result = await openWebEvidencePage(null, {});
  assert.equal(result.ok, false);
  assert.match(result.reason, /browser unavailable/);
});