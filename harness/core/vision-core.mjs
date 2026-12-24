// vision-core.mjs — give Laya the ability to "see" images.
// Provider chain (first that works wins):
//   1. ollama  (local VLM, e.g. moondream) -> http://127.0.0.1:11434/api/generate
//   2. dsweb / deepseek-vision (OpenAI-compatible) -> http://127.0.0.1:1234/v1/chat/completions
//   3. z-ai SDK direct (in-process createVision) when the optional SDK is installed
//   4. Pillow structural analysis (always available fallback, no semantics)
// The z-ai SDK is OPTIONAL and resolved dynamically (never a hard dependency);
// when absent the chain falls through to Pillow exactly as before.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HOME = process.env.HOME || '/home/TWIG';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OLLAMA = process.env.LAYA_OLLAMA_URL || 'http://127.0.0.1:11434';
const DSWEB = process.env.LAYA_VISION_URL || 'http://127.0.0.1:1234/v1/chat/completions';
const CACHE_DIR = path.join(HOME, '.steroids/harness/vision-cache');
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const ZAI_PACKAGE = 'z-ai-web-dev-sdk';

fs.mkdirSync(CACHE_DIR, { recursive: true });

/**
 * Content-addressed cache key (ROADMAP LA7): sha256 of the file's bytes.
 * The old key was basename:size:mtime — wrong in both directions: a touched
 * or re-checked-out image missed the cache (re-caption = provider cost +
 * latency on the context path), and different content under the same
 * name+size+mtime (tar/rsync restore, a rebuilt screenshot) served a stale
 * caption as fresh evidence. Content hash: identical bytes always hit,
 * changed bytes always miss, and CI reruns of the same image stop
 * re-captioning. Old mtime-keyed entries are simply never hit again — the
 * cache is best effort, so the only cost of the switch is one re-caption.
 */
export function contentKey(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function cacheKey(file) {
  return path.join(CACHE_DIR, `${contentKey(file)}.txt`);
}

function readCache(file) {
  try {
    const key = cacheKey(file);
    if (fs.existsSync(key)) {
      const text = fs.readFileSync(key, 'utf8').trim();
      if (text) return text;
    }
    return { key };
  } catch { return null; }
}

function writeCache(key, text) {
  try { fs.writeFileSync(key, text); } catch { /* cache is best effort */ }
}

async function viaOllama(base64, prompt) {
  const res = await fetch(`${OLLAMA}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'moondream', prompt, images: [base64], stream: false }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`ollama HTTP ${res.status}`);
  const data = await res.json();
  const out = String(data.response || '').trim();
  if (!out) throw new Error('ollama empty response');
  return out;
}

async function viaDsweb(base64, prompt, mime) {
  const res = await fetch(DSWEB, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-vision',
      stream: false,
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } },
      ] }],
      max_tokens: 160,
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`dsweb HTTP ${res.status}`);
  const parsed = JSON.parse(await res.text());
  if (parsed?.error) throw new Error(`dsweb ${parsed.error.message || 'error'}`);
  const out = String(parsed?.choices?.[0]?.message?.content || '').trim();
  if (!out) throw new Error('dsweb empty response');
  return out;
}

async function loadSdkPackage(pkgDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  let entry = pkg.main || 'index.js';
  if (typeof pkg.exports === 'string') entry = pkg.exports;
  else if (pkg.exports && typeof pkg.exports === 'object') {
    const dot = pkg.exports['.'] ?? pkg.exports;
    const pick = typeof dot === 'string' ? dot : dot.import ?? dot.require ?? dot.default;
    if (typeof pick === 'string') entry = pick;
    else if (typeof pick === 'object' && pick) entry = pick.import ?? pick.require ?? pick.default ?? entry;
  }
  const mod = await import(pathToFileURL(path.join(pkgDir, entry)).href);
  return mod?.default ?? mod;
}

/**
 * Resolve the OPTIONAL z-ai SDK without a hard import: repo/global installs,
 * ZAI_SDK_PATH (a node_modules dir or the package dir itself), or absent.
 * Never throws; returns null when unavailable so Pillow remains the fallback.
 */
export async function resolveZaiSdk() {
  const candidates = [];
  const zPath = process.env.ZAI_SDK_PATH;
  if (zPath) {
    candidates.push({ kind: 'node_modules', dir: zPath });
    if (path.basename(zPath.replace(/\/+$/, '')) === ZAI_PACKAGE) {
      candidates.push({ kind: 'package', dir: zPath });
    }
  }
  candidates.push(
    { kind: 'node_modules', dir: path.join(HOME, '.bun/install/global/node_modules') },
    { kind: 'node_modules', dir: path.join(HOME, '.npm-global/lib/node_modules') },
    { kind: 'node_modules', dir: path.join(HERE, '..', '..') },
    { kind: 'node_modules', dir: path.join(HERE, '..', '..', 'node_modules') },
  );
  for (const candidate of candidates) {
    if (!candidate?.dir) continue;
    try {
      if (!fs.existsSync(candidate.dir)) continue;
      if (candidate.kind === 'package') {
        const mod = await loadSdkPackage(candidate.dir);
        if (mod) return mod;
        continue;
      }
      try {
        const req = createRequire(path.join(candidate.dir, 'resolver.cjs'));
        const mod = req(ZAI_PACKAGE);
        if (mod) return mod?.default ?? mod;
      } catch { /* try the package-dir form next */ }
      const pkgDir = path.join(candidate.dir, ZAI_PACKAGE);
      if (fs.existsSync(path.join(pkgDir, 'package.json'))) {
        const mod = await loadSdkPackage(pkgDir);
        if (mod) return mod;
      }
    } catch { /* keep looking */ }
  }
  return null;
}

/** Graceful availability probe for doctors/tests: never throws, never loads weights. */
export async function zaiAvailability({ loader = resolveZaiSdk } = {}) {
  if (process.env.LAYA_VISION_NO_ZAI === '1') {
    return { available: false, package: ZAI_PACKAGE, reason: 'disabled (LAYA_VISION_NO_ZAI=1)' };
  }
  try {
    const mod = await loader();
    return mod
      ? { available: true, package: ZAI_PACKAGE, reason: null }
      : { available: false, package: ZAI_PACKAGE, reason: `${ZAI_PACKAGE} not installed` };
  } catch (error) {
    return { available: false, package: ZAI_PACKAGE, reason: String(error?.message ?? error) };
  }
}

export async function zaiAvailable(opts = {}) {
  return (await zaiAvailability(opts)).available;
}

let zaiClient = null;
/** Test seam: clear the in-process SDK client cache. */
export function resetZaiClientCache() {
  zaiClient = null;
}

async function getZaiClient() {
  if (process.env.LAYA_VISION_NO_ZAI === '1') return null;
  if (zaiClient) return zaiClient;
  const mod = await resolveZaiSdk();
  if (!mod || typeof mod.create !== 'function') return null;
  try {
    zaiClient = await mod.create();
  } catch {
    zaiClient = null;
  }
  return zaiClient;
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

/** Provider 3: z-ai SDK direct in-process vision (before Pillow fallback). */
async function viaZai(base64, prompt, mime) {
  const client = await getZaiClient();
  if (!client) throw new Error('z-ai SDK unavailable');
  const completions = client?.chat?.completions;
  const content = [
    { type: 'text', text: prompt },
    { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } },
  ];
  const args = { messages: [{ role: 'user', content }], thinking: { type: 'disabled' }, max_tokens: 160 };
  let call;
  if (typeof completions?.createVision === 'function') call = completions.createVision(args);
  else if (typeof completions?.create === 'function') call = completions.create(args);
  else throw new Error('z-ai client has no vision completion');
  const requested = Number(process.env.LAYA_VISION_ZAI_TIMEOUT_MS || 120000);
  const timeoutMs = Number.isFinite(requested) && requested > 0 ? requested : 120000;
  const out = await withTimeout(call, timeoutMs, 'z-ai vision timeout');
  const text = String(
    out?.choices?.[0]?.message?.content ?? out?.choices?.[0]?.text ?? out?.response ?? out?.content ?? '',
  ).trim();
  if (!text) throw new Error('z-ai empty response');
  return text;
}

function viaPillow(file) {
  const py = `
from PIL import Image
import collections, json, sys
p = sys.argv[1]
im = Image.open(p).convert('RGB')
small = im.resize((64, 64))
px = list(small.getdata())
q = [(r//32*32, g//32*32, b//32*32) for (r,g,b) in px]
top = collections.Counter(q).most_common(4)
bright = sum((0.299*r + 0.587*g + 0.114*b) for (r,g,b) in px) / len(px)
edges = 0
for y in range(1, 63):
    for x in range(1, 63):
        a = px[y*64+x]; b = px[(y-1)*64+x]; c = px[y*64+x-1]
        if abs(a[0]-b[0])+abs(a[1]-b[1])+abs(a[2]-b[2]) > 90: edges += 1
print(json.dumps({"size": list(im.size), "brightness": round(bright,1), "dominant": ["#%02x%02x%02x" % c for c,_ in top], "edge_density": round(edges/(63*63),3)}))
`;
  const r = spawnSync('python3', ['-c', py, file], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) throw new Error('pillow failed');
  const m = JSON.parse(r.stdout.trim());
  const colors = m.dominant.join(', ');
  const bright = m.brightness > 170 ? 'bright' : m.brightness < 70 ? 'dark' : 'mid-tone';
  const detail = m.edge_density > 0.25 ? 'dense detail / text-heavy' : m.edge_density > 0.08 ? 'moderate structure' : 'mostly flat';
  return `Image ${m.size[0]}x${m.size[1]}, ${bright}, ${detail}, dominant colours ${colors}.`;
}

export async function captionImage(file, prompt = 'Describe this image in one short factual sentence. Mention any visible text.') {
  try {
    if (!file || !IMAGE_EXT.test(file) || !fs.existsSync(file)) return null;
    const hit = readCache(file);
    if (typeof hit === 'string') return hit;
    const key = hit?.key;
    const b64 = fs.readFileSync(file).toString('base64');
    const mime = path.extname(file).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg';
    let out = null, provider = null;
    try { out = await viaOllama(b64, prompt); provider = 'ollama:moondream'; }
    catch {
      try { out = await viaDsweb(b64, prompt, mime); provider = 'dsweb:deepseek-vision'; }
      catch {
        try { out = await viaZai(b64, prompt, mime); provider = 'zai:direct'; }
        catch { out = viaPillow(file); provider = 'pillow:structural'; }
      }
    }
    out = String(out).replace(/\s+/g, ' ').trim().slice(0, 400);
    if (key) writeCache(key, out);
    try { fs.appendFileSync(path.join(HOME, '.laya-vision.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), file, provider, caption: out })}\n`); } catch {}
    return out;
  } catch { return null; }
}

export function findImages(text) {
  if (!text) return [];
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  const found = new Set();
  const re = /([~\\/][\\w.\\-\\/ ]*?\\.(?:png|jpe?g|gif|webp|bmp))/gi;
  let m;
  while ((m = re.exec(s))) { const p = m[1].trim().replace(/\\s+/g, ''); if (p && fs.existsSync(p)) found.add(p); }
  return [...found].slice(0, 3);
}

export async function captionImagesIn(text, prompt) {
  const files = findImages(text);
  const out = [];
  for (const f of files) { const c = await captionImage(f, prompt); if (c) out.push({ file: f, caption: c }); }
  return out;
}

