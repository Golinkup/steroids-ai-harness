#!/usr/bin/env node
import { NODE } from './node-bin.mjs';
// visual-compare.mjs — visual parity between a target and a build.
//
//   node visual-compare.mjs --target <url-or-file> --build <url-or-file> \
//        --sizes WxH,WxH --label name
//
// URLs are captured by the sibling harness-shot.mjs; local files are copied
// (and resized when Pillow is available) into $HOME/HARNESS-SHOTS so parityStatus
// can stat them later. Exactly one JSON object goes to stdout:
//   { ts, score, label, widths: [{ width, height, similarity, targetPath, buildPath }] }

import fs from "node:fs";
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
import sys
from PIL import Image, ImageChops, ImageStat
a = Image.open(sys.argv[1]).convert("RGB").resize((320, 200))
b = Image.open(sys.argv[2]).convert("RGB").resize((320, 200))
d = ImageChops.difference(a, b)
mean = sum(ImageStat.Stat(d).mean) / 3.0
print(round(100.0 * (1.0 - mean / 255.0)))
`;

/** Pixel similarity, or null when Pillow cannot decode the pair. */
export function scoreImages(target, build) {
  const r = spawnSync("python3", ["-c", SCORE_PY, target.path, build.path], {
    encoding: "utf8", timeout: 60000,
  });
  if (r.status !== 0) return null;
  const n = Number(String(r.stdout || "").trim());
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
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

    let similarity = scoreImages(targetShot, buildShot);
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
      ...(degraded ? { degraded: true } : {}),
    });
  }

  const score = Math.min(...widths.map((w) => w.similarity));
  const degraded = widths.some((w) => w.degraded);
  process.stdout.write(`${JSON.stringify({
    ts: new Date().toISOString(),
    score,
    label,
    widths,
    ...(degraded ? { degraded: true } : {}),
  })}\n`);
}

const isCLI = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCLI) {
  try {
    main();
  } catch (e) {
    fail(e?.message ?? String(e));
  }
}
