// vision-core.mjs — give Laya the ability to "see" images.
// Provider chain (first that works wins):
//   1. ollama  (local VLM, e.g. moondream) -> http://127.0.0.1:11434/api/generate
//   2. dsweb / deepseek-vision (OpenAI-compatible) -> http://127.0.0.1:1234/v1/chat/completions
//   3. Pillow structural analysis (always available fallback, no semantics)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const HOME = process.env.HOME || '/home/TWIG';
const OLLAMA = process.env.LAYA_OLLAMA_URL || 'http://127.0.0.1:11434';
const DSWEB = process.env.LAYA_VISION_URL || 'http://127.0.0.1:1234/v1/chat/completions';
const CACHE_DIR = path.join(HOME, '.steroids/harness/vision-cache');
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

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
    if (fs.existsSync(key)) return fs.readFileSync(key, 'utf8').trim();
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
    catch (e1) { try { out = await viaDsweb(b64, prompt, mime); provider = 'dsweb:deepseek-vision'; } catch (e2) { out = viaPillow(file); provider = 'pillow:structural'; } }
    out = String(out).replace(/\\s+/g, ' ').trim().slice(0, 400);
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

