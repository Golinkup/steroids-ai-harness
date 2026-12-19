// done-artifacts-visual.test.mjs — D6 per-check artifacts + E5 visual-diff check.
//
// D6: a check may declare `artifacts: [paths]`; when it FAILS, renderFailure must
// name those files as the ones the agent reads next (present vs missing).
// E5: `type: "visual"` compares a current frame against a baseline image and
// passes when parity >= threshold; `update_baseline` accepts the new frame.
//
// Synthetic PNGs are generated in-test with node:zlib only — no external assets,
// no dependencies, fully deterministic. Run: node --test evals/done-artifacts-visual.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { normalize } from "../harness/done/contract.mjs";
import { verifyContract, renderFailure, likelyCause } from "../harness/done/verify.mjs";
import { decodePNG, scorePairNative } from "../visual-compare.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "steroids-dav-"));

// ── minimal PNG encoder (8-bit, filter None/Sub, RGB/RGBA/gray) ──────────────

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

const CHANNELS = { 0: 1, 2: 3, 6: 4 };

/** pixel(x, y) returns one byte per channel; colorType 0=gray, 2=RGB, 6=RGBA.
 *  filter 1 (Sub) is encoded per the PNG spec so the decoder's unfilter is pinned. */
function makePNG(width, height, pixel, { colorType = 2, filter = 0 } = {}) {
  const channels = CHANNELS[colorType];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = width * channels;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const orig = Buffer.alloc(stride);
    for (let x = 0; x < width; x++) {
      const vals = pixel(x, y);
      for (let ch = 0; ch < channels; ch++) orig[x * channels + ch] = vals[ch] & 0xff;
    }
    rows.push(orig);
  }
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = filter;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? rows[y][x - channels] : 0;
      raw[rowStart + 1 + x] = filter === 1 ? (rows[y][x] - left) & 0xff : rows[y][x];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ── D6: normalize() accepts/validates artifacts ──────────────────────────────

test("normalize: artifacts accept a string or an array and are trimmed", () => {
  const one = normalize({ checks: [{ id: "a", run: "x", artifacts: "out/a.txt" }] });
  assert.ok(one.ok);
  assert.deepEqual(one.contract.checks[0].artifacts, ["out/a.txt"]);
  const many = normalize({ checks: [{ id: "a", run: "x", artifacts: [" out/a.txt ", "", "  "] }] });
  assert.deepEqual(many.contract.checks[0].artifacts, ["out/a.txt"]);
  const none = normalize({ checks: [{ id: "a", run: "x" }] });
  assert.deepEqual(none.contract.checks[0].artifacts, []);
  assert.match(normalize({ checks: [{ id: "a", run: "x", artifacts: 5 }] }).errors.join(), /artifacts/);
});

// ── D6: a failing check's artifacts render in renderFailure ─────────────────

test("D6: failing check names its artifacts for the agent to read next", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "out"), { recursive: true });
  fs.writeFileSync(path.join(dir, "out", "present.txt"), "evidence");
  const norm = normalize({ checks: [
    { id: "shot", run: "false", artifacts: ["out/present.txt", "out/gone.png"] },
    { id: "ok", run: "node --version", artifacts: ["out/never.txt"] },
  ] });
  assert.ok(norm.ok, norm.errors.join("; "));
  const report = await verifyContract(norm.contract, dir);
  const shot = report.results.find((r) => r.id === "shot");
  assert.equal(shot.status, "fail");
  assert.deepEqual(shot.artifacts, [
    { path: "out/present.txt", exists: true },
    { path: "out/gone.png", exists: false },
  ]);
  const out = renderFailure(report, { goal: "g" });
  assert.ok(out.includes("artifacts to read next: out/present.txt"), out);
  assert.ok(out.includes("missing artifacts: out/gone.png"), out);
  assert.ok(!out.includes("out/never.txt"), "a passing check's artifacts must not render");
});

// ── E5: contract validation for type "visual" ────────────────────────────────

test("normalize: visual check requires baseline + current and validates its knobs", () => {
  const errs = (c) => normalize({ checks: [c] }).errors.join("; ");
  assert.equal(normalize({ checks: [{ id: "v", type: "visual", current: "a.png", baseline: "b.png" }] }).ok, true);
  assert.match(errs({ id: "v", type: "visual", current: "a.png" }), /baseline/);
  assert.match(errs({ id: "v", type: "visual", baseline: "b.png" }), /current/);
  assert.match(errs({ id: "v", type: "visual", current: "a", baseline: "b", threshold: 101 }), /threshold/);
  assert.match(errs({ id: "v", type: "visual", current: "a", baseline: "b", threshold: 0 }), /threshold/);
  assert.match(errs({ id: "v", type: "visual", current: "a", baseline: "b", tolerance: 300 }), /tolerance/);
  assert.match(errs({ id: "v", type: "visual", current: "a", baseline: "b", update_baseline: "yes" }), /update_baseline/);
});

// ── E5: node-native decoder + scorer ─────────────────────────────────────────

test("decodePNG round-trips RGB rows and rejects non-PNG input", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "a.png");
  fs.writeFileSync(file, makePNG(4, 3, (x, y) => [x * 10, y * 10, 7]));
  const img = decodePNG(file);
  assert.ok(img);
  assert.deepEqual([img.width, img.height, img.channels], [4, 3, 3]);
  const o = (1 * 4 + 2) * 3; // pixel (x=2, y=1)
  assert.deepEqual([img.data[o], img.data[o + 1], img.data[o + 2]], [20, 10, 7]);
  assert.equal(decodePNG(path.join(dir, "nope.png")), null);
  const txt = path.join(dir, "t.png");
  fs.writeFileSync(txt, "not a png");
  assert.equal(decodePNG(txt), null);
});

test("decodePNG reconstructs Sub-filtered rows per the PNG spec", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sub.png");
  fs.writeFileSync(file, makePNG(5, 4, (x, y) => [x * 20, y * 20, 100], { filter: 1 }));
  const img = decodePNG(file);
  assert.ok(img);
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 5; x++) {
      const o = (y * 5 + x) * 3;
      assert.deepEqual([img.data[o], img.data[o + 1], img.data[o + 2]], [x * 20, y * 20, 100], `pixel ${x},${y}`);
    }
  }
});

test("scorePairNative: 100 identical, 0 opposite, deterministic, tolerance boundary", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a.png"), b = path.join(dir, "b.png"), c = path.join(dir, "c.png");
  fs.writeFileSync(a, makePNG(4, 4, () => [100, 100, 100]));
  fs.writeFileSync(b, makePNG(4, 4, () => [100, 100, 100])); // same content, separate file
  fs.writeFileSync(c, makePNG(4, 4, () => [0, 0, 0]));
  assert.equal(scorePairNative(a, b), 100);
  assert.equal(scorePairNative(a, c), 0);
  assert.equal(scorePairNative(a, b), scorePairNative(a, b), "same input scores identically twice");
  assert.equal(scorePairNative(a, path.join(dir, "missing.png")), null);
  // tolerance 12: a diff of 12 still matches, 13 does not (same rule as SCORE_PY)
  const near = path.join(dir, "near.png"), far = path.join(dir, "far.png");
  fs.writeFileSync(near, makePNG(2, 2, () => [112, 112, 112]));
  fs.writeFileSync(far, makePNG(2, 2, () => [113, 113, 113]));
  assert.equal(scorePairNative(a, near, { tolerance: 12 }), 100);
  assert.equal(scorePairNative(a, far, { tolerance: 12 }), 0);
});

test("scorePairNative: gray and RGBA are judged on RGB like Pillow convert('RGB')", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rgb = path.join(dir, "rgb.png"), gray = path.join(dir, "gray.png"), rgba = path.join(dir, "rgba.png");
  const red = path.join(dir, "red.png");
  fs.writeFileSync(rgb, makePNG(2, 2, () => [128, 128, 128]));
  fs.writeFileSync(gray, makePNG(2, 2, () => [128], { colorType: 0 }));
  fs.writeFileSync(rgba, makePNG(2, 2, () => [200, 10, 10, 0], { colorType: 6 })); // alpha dropped
  fs.writeFileSync(red, makePNG(2, 2, () => [200, 10, 10]));
  assert.equal(scorePairNative(rgb, gray), 100);
  assert.equal(scorePairNative(rgb, red), 0);
  assert.equal(scorePairNative(rgba, red), 100);
});

// ── E5: the visual check through verifyContract ──────────────────────────────

function visualCheck(o = {}) {
  return { id: "look", type: "visual", current: "out/frame.png", baseline: "evidence/baseline.png", ...o };
}

async function runVisual(dir, o) {
  const norm = normalize({ checks: [visualCheck(o)] });
  assert.ok(norm.ok, norm.errors.join("; "));
  return (await verifyContract(norm.contract, dir)).results[0];
}

function seed(dir, { baseline = [128, 128, 128], frame = [128, 128, 128], size = 4, frameSize = size } = {}) {
  fs.mkdirSync(path.join(dir, "out"), { recursive: true });
  fs.mkdirSync(path.join(dir, "evidence"), { recursive: true });
  fs.writeFileSync(path.join(dir, "evidence", "baseline.png"), makePNG(size, size, () => baseline));
  fs.writeFileSync(path.join(dir, "out", "frame.png"),
    typeof frame === "function" ? makePNG(frameSize, frameSize, frame) : makePNG(frameSize, frameSize, () => frame));
}

test("visual check passes at/above threshold and fails below, deterministically", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 4x4 grid, one pixel changed -> parity 100 * (1 - 1/16) = 93.75 -> rounds to 94
  seed(dir, { frame: (x, y) => (x === 0 && y === 0 ? [255, 0, 0] : [128, 128, 128]) });
  const at = await runVisual(dir, { threshold: 94 });
  assert.equal(at.status, "pass");
  assert.equal(at.evidence.similarity, 94);
  const below = await runVisual(dir, { threshold: 95 });
  assert.equal(below.status, "fail");
  assert.match(below.detail, /parity 94% is below threshold 95%/);
  // identical frames: 100% both times
  const same = tmp();
  t.after(() => fs.rmSync(same, { recursive: true, force: true }));
  seed(same);
  assert.equal((await runVisual(same, {})).status, "pass");
  assert.equal((await runVisual(same, {})).evidence.similarity, 100);
});

test("visual check fails honestly when current or baseline is missing", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "out"), { recursive: true });
  fs.writeFileSync(path.join(dir, "out", "frame.png"), makePNG(2, 2, () => [1, 2, 3]));
  assert.match((await runVisual(dir, {})).detail, /baseline image not found/);
  const empty = tmp();
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  assert.match((await runVisual(empty, {})).detail, /current frame not found/);
});

test("visual check caps a size-mismatched frame below a normal gate", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // same colour, different size: the shared area is identical, but that is a
  // layout regression — the score must not pass a 95 gate on it
  seed(dir, { size: 8, frameSize: 4 });
  const r = await runVisual(dir, { threshold: 95 });
  assert.equal(r.status, "fail");
  assert.equal(r.evidence.similarity, 50);
  assert.match(r.detail, /size differs \(4x4 vs 8x8\)/);
});

test("update_baseline accepts the current frame; the next run passes", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  seed(dir, { baseline: [255, 0, 0], frame: [0, 0, 255] });
  const first = await runVisual(dir, { threshold: 95, update_baseline: true });
  assert.equal(first.status, "fail", "this run still compares against the OLD baseline");
  assert.equal(first.evidence.baseline_updated, true);
  assert.equal(Buffer.compare(
    fs.readFileSync(path.join(dir, "evidence", "baseline.png")),
    fs.readFileSync(path.join(dir, "out", "frame.png")),
  ), 0, "baseline file now holds the current frame");
  const second = await runVisual(dir, { threshold: 95, update_baseline: true });
  assert.equal(second.status, "pass");
  assert.equal(second.evidence.similarity, 100);
});

// ── D6 + E5 together: a failing visual check renders parity AND artifacts ────

test("renderFailure shows the parity comparison and the check's artifacts", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  seed(dir, { baseline: [255, 0, 0], frame: [0, 0, 255] });
  fs.writeFileSync(path.join(dir, "out", "render.log"), "frame written");
  const norm = normalize({ checks: [{ ...visualCheck({ threshold: 95 }), artifacts: ["out/frame.png", "out/render.log"] }] });
  assert.ok(norm.ok, norm.errors.join("; "));
  const report = await verifyContract(norm.contract, dir);
  assert.equal(report.verdict, "DONE_FAIL");
  const out = renderFailure(report, { goal: "the UI looks right" });
  assert.match(out, /parity 0% \(threshold 95%/);
  assert.ok(out.includes("compare: out/frame.png vs baseline evidence/baseline.png"), out);
  assert.ok(out.includes("artifacts to read next: out/frame.png, out/render.log"), out);
  const cause = likelyCause(report.results[0]);
  assert.ok(cause, "parity failure gets a likely cause");
  assert.match(cause.cause, /baseline/i);
  assert.match(cause.next, /update_baseline/);
});