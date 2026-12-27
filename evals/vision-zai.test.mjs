// vision-zai.test.mjs — ROADMAP LA8: vision provider 3 is the z-ai SDK direct
// (in-process), tried before the Pillow structural fallback; the gateway stays
// optional. The SDK is an OPTIONAL dependency resolved at runtime, so the tests
// install a fake `z-ai-web-dev-sdk` package into a temp ZAI_SDK_PATH and point
// the ollama/dsweb providers at a dead port (127.0.0.1:1) to force the chain
// through to the SDK deterministically. HOME is redirected before import
// (vision-core mkdirs its cache dir at import time), so nothing touches the
// real home. No network beyond instant local ECONNREFUSEDs, no real SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-zai-home-'));
const SDK_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-zai-sdk-'));
const ZAI_LOG = path.join(SDK_ROOT, 'createVision.calls.jsonl');

// Fake optional SDK: same shape the real z-ai-web-dev-sdk exposes to this
// harness (create() -> client.chat.completions.createVision(messages)).
const pkgDir = path.join(SDK_ROOT, 'node_modules', 'z-ai-web-dev-sdk');
fs.mkdirSync(pkgDir, { recursive: true });
fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
  name: 'z-ai-web-dev-sdk', version: '0.0.0-test', type: 'module', main: 'index.mjs',
}));
fs.writeFileSync(path.join(pkgDir, 'index.mjs'), `import fs from 'node:fs';
export default {
  async create() {
    return {
      chat: {
        completions: {
          async createVision(args) {
            fs.appendFileSync(${JSON.stringify(ZAI_LOG)}, JSON.stringify({ contentTypes: (args?.messages?.[0]?.content || []).map((p) => p?.type) }) + '\\n');
            return { choices: [{ message: { content: 'FAKE ZAI VISION CAPTION' } }] };
          },
        },
      },
    };
  },
};
`);

process.env.HOME = HOME;
process.env.LAYA_OLLAMA_URL = 'http://127.0.0.1:1';       // dead port -> instant fail
process.env.LAYA_VISION_URL = 'http://127.0.0.1:1/v1/chat/completions'; // dead -> instant fail
process.env.ZAI_SDK_PATH = pkgDir;

const {
  captionImage,
  resolveZaiSdk,
  zaiAvailability,
  resetZaiClientCache,
} = await import('../harness/core/vision-core.mjs');

const shot = path.join(HOME, 'shot.png');
fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]));
const visionLedger = path.join(HOME, '.laya-vision.jsonl');

const callCount = () => {
  try { return fs.readFileSync(ZAI_LOG, 'utf8').trim().split('\n').filter(Boolean).length; } catch { return 0; }
};

test('resolveZaiSdk finds the optional SDK through ZAI_SDK_PATH', async () => {
  const mod = await resolveZaiSdk();
  assert.ok(mod, 'the fake SDK package must resolve');
  assert.equal(typeof mod.create, 'function');
});

test('zaiAvailability reports available / not-installed / disabled honestly', async () => {
  const available = await zaiAvailability({ loader: async () => ({ create() {} }) });
  assert.equal(available.available, true);
  assert.equal(available.reason, null);

  const missing = await zaiAvailability({ loader: async () => null });
  assert.equal(missing.available, false);
  assert.match(missing.reason, /z-ai-web-dev-sdk not installed/);

  process.env.LAYA_VISION_NO_ZAI = '1';
  try {
    const disabled = await zaiAvailability();
    assert.equal(disabled.available, false);
    assert.match(disabled.reason, /disabled/);
  } finally {
    delete process.env.LAYA_VISION_NO_ZAI;
  }
});

test('captionImage reaches the z-ai SDK after ollama and dsweb fail, then caches', async () => {
  resetZaiClientCache();
  const before = callCount();
  const caption = await captionImage(shot);
  assert.equal(caption, 'FAKE ZAI VISION CAPTION');
  assert.equal(callCount(), before + 1, 'exactly one in-process createVision call');

  // The provider is recorded in the vision ledger as zai:direct.
  const ledger = fs.readFileSync(visionLedger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const last = ledger[ledger.length - 1];
  assert.equal(last.provider, 'zai:direct');
  assert.equal(last.file, shot);

  // Second call: content-hash cache hit (LA7) — the SDK must NOT be re-invoked.
  const again = await captionImage(shot);
  assert.equal(again, 'FAKE ZAI VISION CAPTION');
  assert.equal(callCount(), before + 1, 'a cache hit must skip the provider chain');
});

test('with LAYA_VISION_NO_ZAI=1 the chain never touches the SDK', async () => {
  resetZaiClientCache();
  // A fresh, uncached image: a cache hit would skip the chain trivially.
  const fresh = path.join(HOME, 'fresh.png');
  fs.writeFileSync(fresh, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]));
  process.env.LAYA_VISION_NO_ZAI = '1';
  try {
    const before = callCount();
    // Pillow may or may not exist in this environment; either way the SDK is
    // skipped, so no createVision call may be recorded. (If Pillow is missing
    // captionImage returns null; if it exists it returns a structural caption.)
    await captionImage(fresh);
    assert.equal(callCount(), before, 'the SDK must not be consulted when disabled');
  } finally {
    delete process.env.LAYA_VISION_NO_ZAI;
    resetZaiClientCache();
  }
});