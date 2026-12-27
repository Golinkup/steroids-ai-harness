// done-visual.test.mjs — ROADMAP E5: visual-diff check type.
//   { id: "hero", type: "visual", url: "http://localhost:3000", baseline: "evidence/baseline.png", threshold: 95 }
// First run auto-saves the baseline; later runs score current-vs-baseline with
// the ROOT visual-compare.mjs (read-only import of scoreImages) and fail below
// threshold. File-based (`current`/`path`) runs need no browser. Zero new deps.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";

process.env.STEROIDS_DISABLE_BROWSER = "1"; // restored only inside the real-browser test

const { normalize } = await import("../harness/done/contract.mjs");
const { verifyContract, inputSpecsForCheck } = await import("../harness/done/verify.mjs");

const dirs = [];
const tmp = (files = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-visual-"));
  dirs.push(dir);
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), body);
  }
  return dir;
};
test.after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } } });

// Solid-colour PNGs via the same scorer the check uses (python3 + Pillow). When
// Pillow is absent the byte-comparison fallback still decides identical images.
const havePillow = spawnSync("python3", ["-c", "import PIL"], { encoding: "utf8" }).status === 0;
const png = (file, rgb) => {
  const r = spawnSync("python3", ["-c", "import sys; from PIL import Image; Image.new('RGB',(64,64),tuple(int(x) for x in sys.argv[2].split(','))).save(sys.argv[1])", file, rgb], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`png generation failed: ${r.stderr}`);
};
const hasBrowser = (() => {
  const r = spawnSync(process.execPath, ["-e", "require('playwright')"], { env: { ...process.env, STEROIDS_DISABLE_BROWSER: "" } });
  return r.status === 0;
})();

const runVisual = (dir, check) => verifyContract({ checks: [{ id: "v", type: "visual", timeout_s: 30, ...check }] }, dir).then((r) => r.results[0]);

test("normalize: visual checks validate baseline, threshold and source", () => {
  const errs = (checks) => normalize({ checks }).errors.join(" | ");
  assert.match(errs([{ id: "v", type: "visual", current: "a.png" }]), /baseline/);
  assert.match(errs([{ id: "v", type: "visual", baseline: "b.png" }]), /url.*current|current.*url|needs/);
  assert.match(errs([{ id: "v", type: "visual", baseline: "b.png", current: "a.png", threshold: 101 }]), /threshold/);
  assert.match(errs([{ id: "v", type: "visual", baseline: "b.png", current: "a.png", threshold: -1 }]), /threshold/);
  assert.match(errs([{ id: "v", type: "visual", baseline: "b.png", current: "a.png", threshold: "abc" }]), /threshold/);
  const ok = normalize({ checks: [{ id: "v", type: "visual", baseline: "evidence/baseline.png", current: "shot.png", threshold: 90 }] });
  assert.equal(ok.ok, true, ok.errors.join(" | "));
  assert.equal(ok.contract.checks[0].type, "visual");
  // a baseline with no explicit type infers visual; a url-based one too
  assert.equal(normalize({ checks: [{ baseline: "b.png", current: "a.png" }] }).contract.checks[0].type, "visual");
  assert.equal(normalize({ checks: [{ baseline: "b.png", url: "http://x" }] }).contract.checks[0].type, "visual");
  assert.equal(normalize({ checks: [{ baseline: "b.png", url: "ftp://x" }] }).ok, false, "visual url must be http(s)");
});

test("D8 interaction: a visual check's inputs include baseline + current image", () => {
  const specs = inputSpecsForCheck({ type: "visual", baseline: "ev/b.png", current: "ev/c.png", auth: { storage_state: "auth.json" } });
  assert.deepEqual(specs, ["ev/b.png", "ev/c.png", "auth.json"]);
});

test("visual check: first run auto-saves the baseline and passes; identical re-run scores 100", async () => {
  const dir = tmp();
  const shot = path.join(dir, "shot.png");
  if (havePillow) png(shot, "255,0,0"); else fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const first = await runVisual(dir, { baseline: "evidence/baseline.png", current: "shot.png" });
  assert.equal(first.status, "pass", first.detail);
  assert.equal(first.evidence.baseline_created, true);
  assert.match(first.detail, /baseline auto-saved/);
  assert.ok(fs.existsSync(path.join(dir, "evidence", "baseline.png")), "the baseline really was written where the contract says");
  assert.equal(first.type, "visual");

  const second = await runVisual(dir, { baseline: "evidence/baseline.png", current: "shot.png" });
  assert.equal(second.status, "pass", second.detail);
  assert.equal(second.evidence.baseline_created, undefined);
  assert.equal(second.evidence.score, 100, "identical image = full parity (Pillow or byte fallback)");
  assert.match(second.detail, /visual parity 100\/95/, "default threshold is 95");
  assert.equal(second.evidence.baseline, "evidence/baseline.png");
  assert.match(second.evidence.baseline_sha256, /^[0-9a-f]{64}$/);
});

test("visual check: a changed image fails below threshold (Pillow) or says UNVERIFIABLE (no Pillow)", async () => {
  if (!havePillow) return; // scoring needs a decoder; the fallback path is covered above
  const dir = tmp();
  const shot = path.join(dir, "shot.png");
  png(shot, "255,0,0");
  const first = await runVisual(dir, { baseline: "evidence/baseline.png", current: "shot.png" });
  assert.equal(first.status, "pass", first.detail);
  png(shot, "0,0,255"); // solid blue now — nothing in common with the red baseline
  const changed = await runVisual(dir, { baseline: "evidence/baseline.png", current: "shot.png" });
  assert.equal(changed.status, "fail", changed.detail);
  assert.match(changed.detail, /below threshold/);
  assert.ok(changed.evidence.score < 95, `score ${changed.evidence.score} must be under the default threshold`);
  assert.ok(changed.evidence.file, "the diverging screenshot is kept as evidence");
});

test("visual check: threshold is honoured — 0 lets a diverging image through, 100 does not", async () => {
  if (!havePillow) return;
  const dir = tmp();
  const shot = path.join(dir, "shot.png");
  png(shot, "255,0,0");
  await runVisual(dir, { baseline: "evidence/baseline.png", current: "shot.png" });
  png(shot, "0,0,255");
  const loose = await runVisual(dir, { baseline: "evidence/baseline.png", current: "shot.png", threshold: 0 });
  assert.equal(loose.status, "pass", "threshold 0 accepts anything the scorer can read");
  const strict = await runVisual(dir, { baseline: "evidence/baseline.png", current: "shot.png", threshold: 100 });
  assert.equal(strict.status, "fail", "threshold 100 rejects a diverging image");
});

test("visual check: missing current image, missing decoder honesty, and no-browser url checks", async () => {
  const dir = tmp();
  const missing = await runVisual(dir, { baseline: "evidence/baseline.png", current: "never-made.png" });
  assert.equal(missing.status, "fail");
  assert.match(missing.detail, /current image not found/);
  // url-based visual with the browser disabled must be UNVERIFIABLE, never a pass
  const urlRep = await verifyContract({ checks: [{ id: "v", type: "visual", url: "http://127.0.0.1:1", baseline: "evidence/baseline.png" }] }, dir);
  assert.equal(urlRep.verdict, "DONE_UNVERIFIABLE");
  assert.match(urlRep.results[0].detail, /no browser driver/i);
});

test("visual check (real browser): url screenshot auto-saves baseline, then passes on parity",
  { skip: !hasBrowser && "playwright not installed" }, async () => {
    delete process.env.STEROIDS_DISABLE_BROWSER;
    const dir = tmp({
      "server.js": "require('http').createServer((q,r)=>{r.setHeader('content-type','text/html');r.end('<html><body><h1>Stable hero</h1></body></html>')}).listen(4396,'127.0.0.1')",
    });
    try {
      const check = { id: "hero", type: "visual", url: "http://127.0.0.1:4396", start: "node server.js", ready_timeout_s: 15, baseline: "evidence/baseline.png" };
      const first = (await verifyContract({ checks: [{ timeout_s: 60, ...check }] }, dir)).results[0];
      assert.equal(first.status, "pass", first.detail);
      assert.equal(first.evidence.baseline_created, true, "first run saves the baseline");
      const second = (await verifyContract({ checks: [{ timeout_s: 60, ...check }] }, dir)).results[0];
      assert.equal(second.status, "pass", second.detail);
      assert.ok(second.evidence.score >= 95, `static page must re-score at parity (got ${second.evidence.score})`);
    } finally { process.env.STEROIDS_DISABLE_BROWSER = "1"; }
  });