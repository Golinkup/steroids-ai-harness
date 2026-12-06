#!/usr/bin/env node
import { NODE } from './node-bin.mjs';
// visual-compare.mjs — visual parity between a target and a build.
//
//   node visual-compare.mjs --target <url-or-file> --build <url-or-file> \
//        --sizes WxH,WxH --label name [--tolerance 12]
//
// URLs are captured by the sibling harness-shot.mjs; local files are copied
// (and resized when Pillow is available) into $HOME/HARNESS-SHOTS so parityStatus
// can stat them later. Exactly one JSON object goes to stdout:
//   { ts, score, label, widths: [{ width, height, similarity, targetPath, buildPath,
//       differenceFraction, layoutSimilarity, perceptualSimilarity }] }
//
// SCORING (adopted from craft-anything's web-pixels-compare, 2026-12-06): the
// old metric — mean abs diff of both images downscaled to 320×200 — collapsed
// a whole page into one number and could not say WHAT differed. The score is
// now the craft-family trio over the common (top-left shared) area:
//   similarity          = % of pixels matching within ±tolerance (12) —
//                         verified byte-identical to craft's difference_fraction
//   layoutSimilarity    = share of 16×16 tiles whose per-channel mean colour
//                         matches within ±tolerance (structural parity)
//   perceptualSimilarity = mean SSIM of luminance (BT.601), 8×8 uniform window,
//                         classic C1/C2 constants (Wang 2004) — documented as
//                         OURS: craft's exact window/constants are not in the
//                         binary, so this number is a documented approximation,
//                         not a copy (observed 0.92 vs craft 0.57 on the same
//                         pair — craft's is the stricter one).
// The legacy 320×200 mean-abs score is kept per width as `legacyMeanAbsScore`
// so old records stay interpretable.

import fs from "node:fs";
import { realpathSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOME = process.env.HOME;
const SHOT_DIR = path.join(HOME || "", "HARNESS-SHOTS");
const SHOT_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "harness-shot.mjs");
const argv = process.argv.slice(2);

const fail = (message) => {
  process.stderr.write(`visual-compare failed: ${message}\n`);
  process.exit(1);
};

function flag(name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

const stampOf = () => new Date().toISOString().replace(/[:.]/g, "-");

const safeLabel = (value) =>
  String(value || "parity")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "parity";

const isUrl = (value) => /^https?:\/\//i.test(String(value || ""));

function parseSize(value) {
  const m = /^(\d{1,5})[xX](\d{1,5})$/.exec(String(value ?? "").trim());
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

function pngSize(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return null; }
  if (buf.length < 24 || buf[0] !== 0x89 || buf.slice(1, 4).toString() !== "PNG" ||
      buf.slice(12, 16).toString() !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function describe(file) {
  const st = fs.statSync(file);
  if (!st.isFile() || st.size <= 100) throw new Error(`image missing or under 100 bytes: ${file}`);
  const dims = pngSize(file) || { width: 0, height: 0 };
  return { path: file, bytes: st.size, width: dims.width, height: dims.height };
}

const PREP_PY = `
import sys
from PIL import Image
src, dst, w, h = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
Image.open(src).convert("RGB").resize((w, h)).save(dst, format="PNG")
`;

/** Local file -> persistent PNG under HARNESS-SHOTS, resized if Pillow exists. */
function prepareLocal(arg, width, height, dest) {
  const src = path.isAbsolute(arg) ? arg : path.join(process.cwd(), arg);
  if (!fs.existsSync(src)) throw new Error(`local image not found: ${src}`);
  const tmp = `${dest}.tmp-${process.pid}.png`;
  try { fs.unlinkSync(tmp); } catch { /* fresh temp file */ }
  let made = false;
  try {
    const r = spawnSync("python3", ["-c", PREP_PY, src, tmp, String(width), String(height)], {
      encoding: "utf8", timeout: 60000,
    });
    const dims = r.status === 0 ? pngSize(tmp) : null;
    if (dims && dims.width === width && dims.height === height) {
      fs.renameSync(tmp, dest);
      made = true;
    }
  } catch { /* Pillow absent or failed: fall through to a plain copy */ }
  finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed or never written */ }
  }
  if (!made) fs.copyFileSync(src, dest);
  return describe(dest);
}

/** Delegate URL captures to harness-shot.mjs sitting next to this file. */
function captureUrl(url, label, width, height) {
  const r = spawnSync(NODE, [
    SHOT_SCRIPT, "url", url, label, `${width}x${height}`,
  ], { encoding: "utf8", timeout: 180000 });
  let data = null;
  try { data = JSON.parse(String(r.stdout || "").trim()); } catch { /* reported below */ }
  if (!data?.path || r.status !== 0) {
    throw new Error(`capture failed for ${url}: ${String(r.stderr || r.error?.message || "no output").trim().slice(0, 300)}`);
  }
  const shots = Array.isArray(data.shots) ? data.shots : [];
  const chosen = shots.find((s) => Number(s.width) === width && Number(s.height) === height) ||
    shots[0] || data;
  const file = path.isAbsolute(chosen.path || "") ? chosen.path : path.join(HOME, chosen.path || "");
  return describe(file);
}

const SCORE_PY = `
import sys, json
from PIL import Image, ImageChops, ImageStat

tol = float(sys.argv[3]) if len(sys.argv) > 3 else 12.0

a = Image.open(sys.argv[1]).convert("RGB")
b = Image.open(sys.argv[2]).convert("RGB")
w, h = min(a.width, b.width), min(a.height, b.height)
if w < 1 or h < 1:
    print(json.dumps({"error": "empty common area"}))
    sys.exit(0)
a = a.crop((0, 0, w, h))
b = b.crop((0, 0, w, h))

# --- similarity: % of pixels matching within tol on ANY channel (craft's
#     difference_fraction, inverted — verified identical to 6 decimals) ---
d = ImageChops.difference(a, b)
mask = Image.new("L", (w, h), 0)
for ch in range(3):
    dc = d.getchannel(ch)
    mask = ImageChops.lighter(mask, dc.point(lambda v, t=tol: 255 if v > t else 0))
changed = sum(mask.histogram()[1:])
frac = changed / float(w * h)

# --- layoutSimilarity: share of 16x16 tiles whose per-channel mean matches ---
K = 16
w2, h2 = (w // K) * K, (h // K) * K
if w2 >= K and h2 >= K:
    ma = a.crop((0, 0, w2, h2)).resize((w2 // K, h2 // K), Image.BOX)
    mb = b.crop((0, 0, w2, h2)).resize((w2 // K, h2 // K), Image.BOX)
    da, db = list(ma.getdata()), list(mb.getdata())
    matched = 0
    for i in range(len(da)):
        if (abs(da[i][0] - db[i][0]) <= tol and abs(da[i][1] - db[i][1]) <= tol and
                abs(da[i][2] - db[i][2]) <= tol):
            matched += 1
    layout = matched / float(len(da))
else:
    layout = 1.0 if w2 == 0 and h2 == 0 else 0.0

# --- perceptualSimilarity: mean SSIM of BT.601 luminance, 8x8 window ---
W = 8
w8, h8 = (w // W) * W, (h // W) * W
if w8 >= W and h8 >= W:
    ga = a.crop((0, 0, w8, h8)).convert("L")
    gb = b.crop((0, 0, w8, h8)).convert("L")
    n = (w8 // W) * (h8 // W)
    m1 = ga.resize((w8 // W, h8 // W), Image.BOX).getdata()
    m2 = gb.resize((w8 // W, h8 // W), Image.BOX).getdata()
    s1 = ImageChops.multiply(ga, ga).resize((w8 // W, h8 // W), Image.BOX).getdata()
    s2 = ImageChops.multiply(gb, gb).resize((w8 // W, h8 // W), Image.BOX).getdata()
    cr = ImageChops.multiply(ga, gb).resize((w8 // W, h8 // W), Image.BOX).getdata()
    C1, C2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    tot = 0.0
    for i in range(len(m1)):
        mu1, mu2 = m1[i], m2[i]
        v1 = s1[i] - mu1 * mu1
        v2 = s2[i] - mu2 * mu2
        cov = cr[i] - mu1 * mu2
        tot += ((2 * mu1 * mu2 + C1) * (2 * cov + C2)) / (
            (mu1 * mu1 + mu2 * mu2 + C1) * (v1 + v2 + C2))
    ssim = tot / float(len(m1))
else:
    ssim = 1.0 if w8 == 0 else 0.0

# --- legacy 320x200 mean-abs score, kept for old-record continuity ---
mean = sum(ImageStat.Stat(ImageChops.difference(a.resize((320, 200)), b.resize((320, 200)))).mean) / 3.0

print(json.dumps({
    "matchPercent": 100.0 * (1.0 - frac),
    "differenceFraction": frac,
    "layoutSimilarity": layout,
    "perceptualSimilarity": ssim,
    "legacyMeanAbsScore": 100.0 * (1.0 - mean / 255.0),
}))
`;

/** Full craft-family measurement of one prepared pair, or null when Pillow
 *  cannot decode it. scoreImages above is the gate-visible subset. */
function measurePair(target, build, tolerance) {
  const r = spawnSync("python3", ["-c", SCORE_PY, target.path, build.path, String(tolerance)], {
    encoding: "utf8", timeout: 120000,
  });
  if (r.status !== 0) return null;
  let data = null;
  try { data = JSON.parse(String(r.stdout || "").trim()); } catch { return null; }
  if (data?.error || !Number.isFinite(data?.matchPercent)) return null;
  return data;
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

/** Craft-family pixel score (% of pixels matching within tolerance), or null
 *  when Pillow cannot decode the pair. parityStatus recomputes through this
 *  same function, so the tolerance default must stay 12. */
export function scoreImages(target, build, opts = {}) {
  const tol = String(opts.tolerance ?? 12);
  const r = spawnSync("python3", ["-c", SCORE_PY, target.path, build.path, tol], {
    encoding: "utf8", timeout: 120000,
  });
  if (r.status !== 0) return null;
  let data = null;
  try { data = JSON.parse(String(r.stdout || "").trim()); } catch { return null; }
  if (data?.error || !Number.isFinite(data?.matchPercent)) return null;
  return Math.max(0, Math.min(100, Math.round(data.matchPercent)));
}

/** Fail-closed fallback: byte size/shape only, capped below a normal gate. */
function degradedScore(target, build) {
  const max = Math.max(target.bytes, build.bytes, 1);
  let score = Math.round(100 * (1 - Math.abs(target.bytes - build.bytes) / max));
  if (target.width && build.width && (target.width !== build.width || target.height !== build.height)) {
    score = Math.min(score, 50);
  }
  return Math.max(0, Math.min(90, score));
}

function main() {
  if (!HOME) fail("HOME is not set");
  const target = flag("target");
  const build = flag("build");
  if (!target || !build) {
    fail("usage: visual-compare.mjs --target <url-or-file> --build <url-or-file> [--sizes WxH,WxH] [--label name]");
  }
  const sizes = [];
  const seen = new Set();
  for (const raw of (flag("sizes") ?? "1440x900").split(",").map((s) => s.trim()).filter(Boolean)) {
    const size = parseSize(raw);
    if (!size) fail(`invalid size: ${raw} (expected WxH)`);
    const key = `${size.width}x${size.height}`;
    if (!seen.has(key)) { seen.add(key); sizes.push(size); }
  }
  if (!sizes.length) fail("no valid sizes");

  const label = flag("label") ?? "parity";
  const tolerance = Number(flag("tolerance") ?? 12);
  const safe = safeLabel(label);
  const stamp = stampOf();
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  const widths = [];
  for (const { width, height } of sizes) {
    const tag = `${stamp}-${safe}-${width}x${height}`;
    const targetShot = isUrl(target)
      ? captureUrl(target, `${safe}-target`, width, height)
      : prepareLocal(target, width, height, path.join(SHOT_DIR, `${tag}-target.png`));
    const buildShot = isUrl(build)
      ? captureUrl(build, `${safe}-build`, width, height)
      : prepareLocal(build, width, height, path.join(SHOT_DIR, `${tag}-build.png`));

    const metrics = measurePair(targetShot, buildShot, tolerance);
    let similarity = metrics === null ? null : Math.round(metrics.matchPercent);
    let degraded = false;
    if (similarity === null) {
      similarity = degradedScore(targetShot, buildShot);
      degraded = true;
    }
    // Parity is judged on files that are actually on disk, not on a claim.
    describe(targetShot.path);
    describe(buildShot.path);
    widths.push({
      width,
      height,
      similarity,
      targetPath: targetShot.path,
      buildPath: buildShot.path,
      ...(metrics ? {
        differenceFraction: round6(metrics.differenceFraction),
        layoutSimilarity: round6(metrics.layoutSimilarity),
        perceptualSimilarity: round6(metrics.perceptualSimilarity),
        legacyMeanAbsScore: Math.round(metrics.legacyMeanAbsScore),
      } : {}),
      ...(degraded ? { degraded: true } : {}),
    });
  }

  const score = Math.min(...widths.map((w) => w.similarity));
  const degraded = widths.some((w) => w.degraded);
  process.stdout.write(`${JSON.stringify({
    ts: new Date().toISOString(),
    score,
    label,
    tolerance,
    scoring: "craft-family: matchPercent (gate) + 16px-tile layout + 8x8 SSIM luminance",
    widths,
    ...(degraded ? { degraded: true } : {}),
  })}\n`);
}

// argv[1] may be a symlink (e.g. ~/visual-compare.mjs -> the repo copy); Node
// resolves import.meta.url, so compare real paths or this silently no-ops.
const isCLI = Boolean(process.argv[1]) && (() => {
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return import.meta.url === pathToFileURL(process.argv[1]).href; }
})();
if (isCLI) {
  try {
    main();
  } catch (e) {
    fail(e?.message ?? String(e));
  }
}
