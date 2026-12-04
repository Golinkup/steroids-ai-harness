#!/usr/bin/env node
// harness-shot.mjs — real macOS screenshots for the harness.
//
//   node harness-shot.mjs screen <label> [WxH ...]
//   node harness-shot.mjs url <url> <label> [WxH ...]
//
// Every capture is written under $HOME/HARNESS-SHOTS and stays there: the
// harness stats these paths later when it validates evidence. Exactly one
// JSON object goes to stdout; anything else (including an error) goes to
// stderr. Node stdlib + macOS screencapture/open + optional Python Pillow only.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const HOME = process.env.HOME;
const SHOT_DIR = path.join(HOME || "", "HARNESS-SHOTS");

const fail = (message) => {
  process.stderr.write(`harness-shot failed: ${message}\n`);
  process.exit(1);
};

const stampOf = () => new Date().toISOString().replace(/[:.]/g, "-");

const safeLabel = (value) =>
  String(value || "shot")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "shot";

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
  if (!st.isFile() || st.size <= 100) throw new Error(`screenshot missing or under 100 bytes: ${file}`);
  const dims = pngSize(file);
  if (!dims) throw new Error(`not a valid PNG: ${file}`);
  return { path: file, bytes: st.size, width: dims.width, height: dims.height };
}

/** Capture the real screen, then name the file with the dimensions from IHDR. */
function capturePrimary(stamp, label) {
  // macOS screencapture refuses dot-prefixed paths; keep the temp name visible.
  const tmp = path.join(SHOT_DIR, `capture-${stamp}-${label}-${process.pid}.png`);
  try { fs.unlinkSync(tmp); } catch { /* fresh temp file */ }
  const r = spawnSync("screencapture", ["-x", tmp], { encoding: "utf8", timeout: 60000 });
  let shot;
  try {
    shot = describe(tmp);
  } catch (e) {
    const why = String(r.stderr || r.error?.message || e.message).trim().slice(0, 300);
    try { fs.unlinkSync(tmp); } catch { /* nothing usable was written */ }
    throw new Error(`screencapture did not produce a valid PNG: ${why}`);
  }
  const final = path.join(SHOT_DIR, `${stamp}-${label}-${shot.width}x${shot.height}.png`);
  fs.renameSync(tmp, final);
  return { ...shot, path: final };
}

const RESIZE_PY = `
import sys
from PIL import Image
src, dst, w, h = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
Image.open(src).resize((w, h)).save(dst, format="PNG")
`;

/** Best-effort Pillow resize. Returns a shot record, or null when unavailable. */
function resizeShot(src, dest, width, height) {
  const tmp = `${dest}.tmp-${process.pid}.png`;
  try { fs.unlinkSync(tmp); } catch { /* fresh temp file */ }
  const r = spawnSync("python3", ["-c", RESIZE_PY, src, tmp, String(width), String(height)], {
    encoding: "utf8", timeout: 60000,
  });
  try {
    if (r.status !== 0) return null;
    const dims = pngSize(tmp);
    if (!dims || dims.width !== width || dims.height !== height) return null;
    const shot = describe(tmp);
    fs.renameSync(tmp, dest);
    return { ...shot, path: dest };
  } catch {
    return null;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed or never written */ }
  }
}

/** Open the URL in Safari (then the default browser); never block capture. */
function openUrl(url) {
  let r = spawnSync("open", ["-a", "Safari", url], { encoding: "utf8", timeout: 15000 });
  if (r.status !== 0) r = spawnSync("open", [url], { encoding: "utf8", timeout: 15000 });
  if (r.status !== 0) {
    process.stderr.write(`harness-shot: browser open failed; capturing the current screen anyway\n`);
  }
  // ~2s for the page to paint. Synchronous wait keeps this CLI one-shot.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
}

function main() {
  if (!HOME) fail("HOME is not set");
  const args = process.argv.slice(2);
  const [mode, first, second] = args;
  if (mode !== "screen" && mode !== "url") {
    fail("usage: harness-shot.mjs screen <label> [WxH ...] | url <url> <label> [WxH ...]");
  }
  const url = mode === "url" ? first : null;
  const label = mode === "url" ? second : first;
  // screen: args = [mode, label, ...sizes]; url: [mode, url, label, ...sizes]
  const sizeArgs = args.slice(mode === "url" ? 3 : 2);
  if (!label || (mode === "url" && !url)) fail("missing label or url");

  const sizes = [];
  const seen = new Set();
  for (const raw of sizeArgs) {
    const size = parseSize(raw);
    if (!size) fail(`invalid size: ${raw} (expected WxH)`);
    const key = `${size.width}x${size.height}`;
    if (!seen.has(key)) { seen.add(key); sizes.push(size); }
  }

  fs.mkdirSync(SHOT_DIR, { recursive: true });
  if (mode === "url") openUrl(url);

  const stamp = stampOf();
  const safe = safeLabel(label);
  const primary = capturePrimary(stamp, safe);
  const shots = [primary];

  for (const { width, height } of sizes) {
    // A duplicate of the native capture would also duplicate proofs downstream.
    if (width === primary.width && height === primary.height) continue;
    const dest = path.join(SHOT_DIR, `${stamp}-${safe}-${width}x${height}.png`);
    const variant = resizeShot(primary.path, dest, width, height);
    if (variant) shots.push(variant);
    // No Pillow: the original capture still stands as evidence.
  }

  process.stdout.write(`${JSON.stringify({ path: primary.path, bytes: primary.bytes, shots })}\n`);
}

try {
  main();
} catch (e) {
  fail(e?.message ?? String(e));
}
