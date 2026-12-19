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
import zlib from "node:zlib";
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

export function pngSize(file) {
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

// ───────────────────────── node-native PNG scoring (no Pillow needed) ─────────────────────────
//
// The done-contract visual check (harness/done/verify.mjs) scores frames
// in-process on every Stop hook: decoding 8-bit PNGs with node:zlib and
// computing the SAME matchPercent as SCORE_PY above — % of pixels within
// ±tolerance on every channel over the common (top-left shared) area. Exotic
// PNGs (palette, 16-bit, interlaced) return null and the caller falls back to
// the Pillow scorer. No subprocess, no new dependency, deterministic.

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decode an 8-bit non-interlaced PNG (gray / RGB / gray+alpha / RGBA) into raw
 *  rows. Returns { width, height, channels, data } or null when the file is
 *  missing, not a PNG, or uses a variant this decoder does not claim. */
export function decodePNG(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return null; }
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  for (let off = 8; off + 8 <= buf.length;) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const start = off + 8;
    if (start + len + 4 > buf.length) return null; // truncated chunk
    const data = buf.subarray(start, start + len);
    if (type === "IHDR" && len >= 13) {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === "IDAT") idat.push(Buffer.from(data));
    off = start + len + 4;
    if (type === "IEND") break;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!width || !height || bitDepth !== 8 || interlace !== 0 || !channels || !idat.length) return null;
  let raw;
  try { raw = zlib.inflateSync(Buffer.concat(idat)); } catch { return null; }
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return null;
  const out = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride); // the all-zero row above the first scanline
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    if (filter > 4) return null;
    const line = Buffer.from(raw.subarray(rowStart + 1, rowStart + 1 + stride));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0;   // left (already reconstructed)
      const b = prev[x];                                  // above
      const c = x >= channels ? prev[x - channels] : 0;   // upper-left
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) pred = paeth(a, b, c);
      line[x] = (line[x] + pred) & 0xff;
    }
    line.copy(out, y * stride);
    prev = line;
  }
  return { width, height, channels, data: out };
}

/** Normalize decoded rows to RGB (gray replicates, alpha dropped) — what
 *  Pillow's convert("RGB") does, so both scorers judge the same pixels. */
function toRGB(img) {
  const { width, height, channels, data } = img;
  if (channels === 3) return data;
  const out = Buffer.alloc(width * height * 3);
  for (let i = 0, p = 0; i < width * height; i++, p += channels) {
    out[i * 3] = data[p];
    out[i * 3 + 1] = channels >= 3 ? data[p + 1] : data[p];
    out[i * 3 + 2] = channels >= 3 ? data[p + 2] : data[p];
  }
  return out;
}

/** Craft-family matchPercent (% of pixels within ±tolerance on every channel,
 *  common top-left area) computed in pure node: integer 0-100, or null when
 *  either file is not a decodable 8-bit PNG. Same rounding as scoreImages. */
export function scorePairNative(aPath, bPath, opts = {}) {
  const a = decodePNG(aPath); const b = decodePNG(bPath);
  if (!a || !b) return null;
  const tol = Number(opts.tolerance ?? 12);
  const w = Math.min(a.width, b.width), h = Math.min(a.height, b.height);
  if (w < 1 || h < 1) return null;
  const A = toRGB(a), B = toRGB(b);
  let changed = 0;
  for (let y = 0; y < h; y++) {
    const ra = y * a.width * 3, rb = y * b.width * 3;
    for (let x = 0; x < w; x++) {
      const ia = ra + x * 3, ib = rb + x * 3;
      if (Math.abs(A[ia] - B[ib]) > tol || Math.abs(A[ia + 1] - B[ib + 1]) > tol ||
          Math.abs(A[ia + 2] - B[ib + 2]) > tol) changed++;
    }
  }
  return Math.max(0, Math.min(100, Math.round(100 * (1 - changed / (w * h)))));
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
