#!/usr/bin/env node
// evidence.mjs — pure validation for task-bound screenshot + Laya evidence.
// No side effects here so the gate and the test suite share one verdict.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const MIN_BYTES = 100;
export const DEFAULT_HOME = process.env.HOME || "/home/TWIG";

/** Evidence file matching a pinned task: per-session file, else the global one. */
export function evidencePathFor(task, home = DEFAULT_HOME) {
  const file = task?.taskFile;
  if (file && path.basename(file) !== "HARNESS-TASK.json") {
    return path.join(path.dirname(file), `${path.basename(file, ".json")}.evidence.json`);
  }
  return path.join(home, "HARNESS-TASK.evidence.json");
}

export function comparePathFor(task, home = DEFAULT_HOME) {
  const file = task?.taskFile;
  if (file && path.basename(file) !== "HARNESS-TASK.json") {
    return path.join(path.dirname(file), `${path.basename(file, ".json")}.compare.json`);
  }
  return path.join(home, "HARNESS-TASK.compare.json");
}

export function readEvidence(file, fsm = fs) {
  try { return JSON.parse(fsm.readFileSync(file, "utf8")); }
  catch { return null; }
}

/**
 * Prove a screenshot is a real, non-uniform image. A fixed Laya sentence and
 * an arbitrary >=100-byte file proved only that *something* existed; a blank
 * or truncated file passed. Magic bytes plus a Pillow colour count prove an
 * actual frame was captured. No semantics are claimed — a human still judges
 * whether the content is correct.
 */
export function imageProofOf(file, home = DEFAULT_HOME) {
  const p = path.isAbsolute(file || "") ? file : path.join(home, file || "");
  let buf;
  try { buf = fs.readFileSync(p); } catch { return { ok: false, reason: `screenshot file gone: ${p}` }; }
  const png = buf.length > 8 && buf[0] === 0x89 && buf.slice(1, 4).toString() === "PNG";
  const jpg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (!png && !jpg) return { ok: false, reason: `not a PNG/JPEG image: ${p}`, bytes: buf.length };
  const py = `
from PIL import Image
import sys
im = Image.open(sys.argv[1]).convert('RGB')
im.thumbnail((96,96))
colors = len(set(im.getdata()))
print(colors)
`;
  let colors = 0;
  try {
    const r = spawnSync("python3", ["-c", py, p], { encoding: "utf8", timeout: 20000 });
    colors = Number(String(r.stdout || "").trim());
  } catch { return { ok: false, reason: "Pillow decode unavailable", bytes: buf.length }; }
  if (!Number.isFinite(colors) || colors < 2) {
    return { ok: false, reason: `image is blank/uniform (${colors} colours)`, bytes: buf.length };
  }
  return { ok: true, decodable: true, colors, bytes: buf.length, path: p };
}

/**
 * Checks, in order: record -> task match -> captured after pin -> real
 * screenshot still on disk -> Laya actually consulted. Any failure closes the
 * gate, the same fail-closed rule used for a stale VM score cache.
 */
export function evidenceStatus(ev, task, nowMs = Date.now(), fsm = fs, home = DEFAULT_HOME) {
  const checks = { record: false, task: false, fresh: false, screenshot: false, realImage: false };
  const fail = (reason) => ({ ok: false, reason, checks });
  if (!ev || typeof ev !== "object") return fail("no evidence record");
  checks.record = true;

  const taskId = task?.task?.id ?? task?.id ?? null;
  if (!taskId || !ev.taskId) return fail("evidence record has no task id");
  if (ev.taskId !== taskId) return fail(`evidence belongs to task ${ev.taskId}, not ${taskId}`);
  checks.task = true;

  const ts = Date.parse(ev.ts ?? "");
  if (!Number.isFinite(ts)) return fail("evidence has no valid timestamp");
  if (ts > nowMs + 60_000) return fail("evidence timestamp is in the future");
  const pinFile = task?.taskFile;
  if (!pinFile) return fail("task has no pin file to compare evidence against");
  // Prefer the stable pin time recorded in the task; fall back to the file
  // mtime for tasks pinned before pinnedAt existed.
  let pinMs = Date.parse(task?.pinnedAt ?? task?.task?.pinnedAt ?? "");
  if (!Number.isFinite(pinMs)) {
    try { pinMs = fsm.statSync(pinFile).mtimeMs; }
    catch { return fail(`cannot stat task pin ${pinFile}`); }
  }
  // 1s tolerance for filesystem timestamp rounding; evidence is written after
  // the pin, never before it.
  if (ts < pinMs - 1000) return fail("evidence predates the task pin");
  checks.fresh = true;

  const validateShot = (shot) => {
    if (!shot?.exists || !Number(shot.bytes) || Number(shot.bytes) < MIN_BYTES) {
      return `screenshot missing or under ${MIN_BYTES} bytes`;
    }
    const p = path.isAbsolute(shot.path ?? "") ? shot.path : path.join(home, shot.path ?? "");
    try {
      const st = fsm.statSync(p);
      if (!st.isFile() || st.size < MIN_BYTES) return `screenshot file invalid: ${p}`;
    } catch { return `screenshot file gone: ${p}`; }
    return null;
  };
  // Validate both the primary field and every extra width; an inconsistent
  // record must not pass by hiding behind a valid sibling.
  const allShots = Array.isArray(ev.screenshots) ? [...ev.screenshots] : [];
  if (ev.screenshot && Object.keys(ev.screenshot).length) allShots.push(ev.screenshot);
  if (!allShots.length) allShots.push({});
  // The same shot is often recorded in both `screenshots` and `screenshot`.
  const uniq = [...new Map(allShots.map((s) => [s.path || JSON.stringify(s), s])).values()];
  for (const shot of uniq) {
    const why = validateShot(shot);
    if (why) return fail(why);
  }
  checks.screenshot = true;

  // A real, non-uniform image is the evidence; Laya's sentence was constant
  // and proved nothing. Each recorded shot must carry its own image proof.
  const proofs = Array.isArray(ev.imageProofs) && ev.imageProofs.length ? ev.imageProofs : [];
  if (!proofs.length) {
    const single = ev.imageProof || (ev.screenshot?.proof ?? null);
    if (single) proofs.push(single);
  }
  if (!proofs.length) return fail("no image proof — screenshot was not decoded");
  if (proofs.length !== uniq.length) return fail(`image proof count ${proofs.length} != screenshot count ${uniq.length}`);
  for (const proof of proofs) {
    if (!proof?.ok || proof.decodable !== true || Number(proof.colors) < 2) {
      return fail(`screenshot is not a real image: ${proof?.reason || "no proof"}`);
    }
  }
  checks.realImage = true;

  return {
    ok: true,
    reason: `task ${taskId}: ${uniq.length} real image(s), ${Math.min(...proofs.map((p) => p.colors))}+ colours`,
    checks,
  };
}

/**
 * Parity verdict from visual-compare.mjs: fresh, right task, every compared
 * width has both files, and the worst-width similarity clears the threshold.
 */
export function parityStatus(rec, task, nowMs = Date.now(), fsm = fs) {
  const checks = { record: false, task: false, fresh: false, shots: false, score: false };
  const fail = (reason) => ({ ok: false, reason, checks });
  if (!rec || typeof rec !== "object") return fail("no visual comparison record");
  checks.record = true;
  const taskId = task?.task?.id ?? task?.id ?? null;
  if (!taskId || !rec.taskId || rec.taskId !== taskId) return fail("visual comparison has the wrong task id");
  checks.task = true;
  const ts = Date.parse(rec.ts ?? "");
  if (!Number.isFinite(ts) || ts > nowMs + 60_000) return fail("visual comparison has no valid timestamp");
  const pinFile = task?.taskFile;
  if (!pinFile) return fail("task has no pin file");
  // Prefer the stable pin time recorded in the task; fall back to the file
  // mtime for tasks pinned before pinnedAt existed.
  let pinMs = Date.parse(task?.pinnedAt ?? task?.task?.pinnedAt ?? "");
  if (!Number.isFinite(pinMs)) {
    try { pinMs = fsm.statSync(pinFile).mtimeMs; }
    catch { return fail(`cannot stat task pin ${pinFile}`); }
  }
  if (ts < pinMs - 1000) return fail("visual comparison predates the task pin");
  checks.fresh = true;
  const widths = Array.isArray(rec.widths) ? rec.widths : [];
  if (!widths.length) return fail("visual comparison has no widths");
  for (const w of widths) {
    for (const p of [w.targetPath, w.buildPath]) {
      try {
        const st = fsm.statSync(p);
        if (!st.isFile() || st.size < MIN_BYTES) return fail(`comparison image invalid: ${p}`);
      } catch { return fail(`comparison image gone: ${p}`); }
    }
  }
  checks.shots = true;
  const threshold = Number(task?.parityThreshold ?? 95);
  const score = Number(rec.score);
  if (!Number.isFinite(score) || score < threshold) {
    return fail(`visual parity ${Number.isFinite(score) ? score : "?"}/${threshold} below threshold`);
  }
  checks.score = true;
  return {
    ok: true,
    reason: `task ${taskId}: visual parity ${score}/${threshold} across ${widths.length} width(s)`,
    checks,
  };
}
