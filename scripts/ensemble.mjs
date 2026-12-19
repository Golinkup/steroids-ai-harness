// ensemble.mjs — wave-23 FEATURE-AMBITION #2: best-of-K brain attempts with
// executed arbitration. "Checks are the authority" extended to model diversity:
// K attempts toward the SAME goal+checks, each with a different prompt
// framing, each run on an isolated copy of the workdir so candidates never
// contaminate each other; the executed checks pick the winner.
//
// Contract (see evals/ensemble.test.mjs):
//   - BRAIN_ENSEMBLE_K default 1 = today's exact serial path (the worker only
//     reaches this module when K > 1 survives the lease-fit + eligibility
//     clamps; K=1 never calls runBestOfK). BRAIN_ENSEMBLE_MAX is a hard
//     ceiling of 3 — K attempts = K× brain calls, cost must stay bounded.
//   - First attempt whose executed checks ALL pass wins; its writes are
//     adopted into the real workdir (added/modified only — a candidate that
//     deletes anything is refused adoption, fail closed).
//   - If none pass, nothing is adopted (the workdir stays pristine) and the
//     best attempt (most checks passed, then smallest diff, then lowest
//     index) is returned as retry context. This module never declares done.
//   - No ledger writes here: the worker's existing rateTask/gate path emits
//     the same chained ledger row shapes as today, at K× frequency.
//
// node: builtins only (evals/deps.test.mjs discipline).

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

// K knob. Default 1 (today's serial path = the rollback knob). Hard ceiling
// 3 regardless of BRAIN_ENSEMBLE_MAX: a fat-fingered MAX=100 must not be able
// to multiply spend without bound — the ceiling lives in code, not just env.
export function ensembleK(env = process.env) {
  const maxRaw = Number(env.BRAIN_ENSEMBLE_MAX);
  const max = Number.isFinite(maxRaw) ? Math.min(maxRaw, 3) : 3;
  const raw = Number(env.BRAIN_ENSEMBLE_K);
  const k = Number.isFinite(raw) ? Math.floor(raw) : 1;
  return Math.max(1, Math.min(k, max));
}

// Lease-fit clamp: the worker's spawnSync blocks the heartbeat timer, so the
// queue claim TTL must cover K worst-case attempt walls or stall->repin could
// re-pin the item mid-ensemble. Fail toward fewer attempts (toward K=1).
export function leaseFitK(k, leaseTtlMs, wallMs, marginMs = 5 * 60 * 1000) {
  if (!Number.isFinite(leaseTtlMs) || !Number.isFinite(wallMs) || wallMs <= 0) return 1;
  return Math.max(1, Math.floor((leaseTtlMs - marginMs) / wallMs));
}

// Attempt framings. Index 0 MUST stay null: attempt 1 uses today's exact
// prompt (byte-identical serial contract). Same goal+checks+prevFailures for
// all K — only the instruction wrapper differs.
export const FRAMINGS = [
  null,
  "Framing: checks-first. Before writing anything, enumerate each check below and the exact file + content that satisfies it. Then reply with the complete set of files in one JSON map. A check you cannot satisfy means the goal is not done.",
  "Framing: minimal-diff. Change as little as possible: write only the files the checks below require. Do not rewrite, reformat, or add anything else. A smaller, focused reply is preferred.",
];
export const FRAMING_NAMES = ["baseline", "checks-first", "minimal-diff"];

// Copy exclusions: node_modules is symlinked back (read-only dep for checks —
// copying 215M per attempt is waste); .git is excluded outright so no check
// can reach the real repo's history (fail closed for git-dependent checks).
const EXCLUDED = new Set(["node_modules", ".git"]);

export function copyWorkdir(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (s) => s === src || !EXCLUDED.has(path.basename(s)),
    errorOnExist: false,
  });
  const nm = path.join(src, "node_modules");
  if (fs.existsSync(nm) && !fs.existsSync(path.join(dst, "node_modules"))) {
    fs.symlinkSync(nm, path.join(dst, "node_modules"), "dir");
  }
  return dst;
}

// Content-hash tree walk. cpSync does NOT preserve mtimes on this Node, so
// mtime/size heuristics would flag every copied file as modified — hash
// contents instead. Symlinks compare by target string; exotic types are
// conservatively recorded as "other" (never silently equal).
export function hashTree(dir) {
  const out = new Map();
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (EXCLUDED.has(ent.name)) continue;
      const a = path.join(abs, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      try {
        if (ent.isSymbolicLink()) out.set(r, `link:${fs.readlinkSync(a)}`);
        else if (ent.isDirectory()) walk(a, r);
        else if (ent.isFile()) out.set(r, crypto.createHash("sha256").update(fs.readFileSync(a)).digest("hex"));
        else out.set(r, "other");
      } catch { out.set(r, "unreadable"); }
    }
  };
  walk(dir, "");
  return out;
}

export function diffTrees(baseline, dir) {
  const now = hashTree(dir);
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [r, h] of now) {
    if (!baseline.has(r)) added.push(r);
    else if (baseline.get(r) !== h) modified.push(r);
  }
  for (const r of baseline.keys()) if (!now.has(r)) deleted.push(r);
  return { added, modified, deleted };
}

// Adoption copies added/modified files from the attempt dir into the real
// workdir. Writes only — never deletes (a candidate that removed anything is
// refused wholesale, fail closed), and every dest is re-checked inside toDir.
export function adoptDiff(fromDir, toDir, diff) {
  if (diff.deleted.length) {
    return { adopted: false, reason: `attempt deletes ${diff.deleted.length} path(s) — refusing adoption` };
  }
  // Validate EVERY path before copying ANY: a refused partial adoption would
  // itself leak unverified files into the workdir.
  const root = path.resolve(toDir) + path.sep;
  const rels = [...diff.added, ...diff.modified];
  for (const rel of rels) {
    if (!path.resolve(toDir, rel).startsWith(root)) return { adopted: false, reason: `unsafe path in diff: ${rel}` };
  }
  for (const rel of rels) {
    const dest = path.resolve(toDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(fromDir, rel), dest);
  }
  return { adopted: true };
}

/**
 * Best-of-K arbitration loop. All side effects go through injected seams so
 * tests run it with scripted fakes (no model, no queue, no worker state):
 *   opts.k               attempt count (>=1; the worker only calls with K>1)
 *   opts.workdir         pristine dir the brain writes toward and checks read
 *   opts.prevFailures    lastFailures array for prompt context (may be [])
 *   opts.buildPrompt     (framing, prevFailures) => prompt text
 *   opts.spawnBrain      (attemptDir, promptText, n) => spawn result {status,...}
 *   opts.executeChecks   (attemptDir, n) => [{name,pass,output}] — the SAME
 *                        executed checks as the serial rating path
 *   opts.framings        default FRAMINGS; copyWorkdir/diffTrees/adoptDiff
 *                        default to the exports above; opts.scratchDir default
 *                        a mkdtemp under os.tmpdir() (always removed in finally)
 * Returns:
 *   { adopted, winningAttempt, brain, brainCalls, best, attempts }
 *   brain = the winning attempt's spawn result, or the BEST attempt's when
 *   none passed (its brainErrTail is the retry context). Never throws for a
 *   failing attempt: a per-attempt error is recorded and the loop continues.
 */
export function deterministicEnsembleDecision(best, why = "deterministic-fallback") {
  const passed = Number(best?.passed ?? 0);
  return {
    action: passed > 0 ? "continue-fix" : "escalate-human",
    source: "deterministic-fallback",
    why,
    uncertain: true,
    proposal: null,
    vega: null,
  };
}

export async function runBestOfK(opts) {
  const k = Math.max(1, Math.floor(opts.k || 1));
  const framings = opts.framings || FRAMINGS;
  const copy = opts.copyWorkdir || copyWorkdir;
  const diff = opts.diffTrees || ((baseline, dir) => diffTrees(baseline, dir));
  const adopt = opts.adoptDiff || adoptDiff;
  const scratch = opts.scratchDir || fs.mkdtempSync(path.join(os.tmpdir(), "steroids-ensemble-"));
  const attempts = [];
  let brainCalls = 0;
  let best = null;
  let bestBrain = null;
  try {
    const baseline = hashTree(opts.workdir); // pristine: nothing touches workdir until adoption
    for (let n = 1; n <= k; n += 1) {
      const framing = framings[(n - 1) % framings.length];
      const dir = path.join(scratch, `attempt-${n}`);
      const rec = { n, framing: FRAMING_NAMES[(n - 1) % FRAMING_NAMES.length] || `framing-${n}`,
        brainExit: null, passed: 0, total: 0, diffBytes: 0, adopted: false };
      let pushed = false;
      try {
        copy(opts.workdir, dir);
        const promptText = opts.buildPrompt(framing, opts.prevFailures || []);
        const r = opts.spawnBrain(dir, promptText, n);
        brainCalls += 1;
        rec.brainExit = r?.status ?? null;
        let results = [];
        try {
          results = (await opts.executeChecks(dir, n)) || [];
        } catch (err) {
          results = [{ name: "check-runner", pass: false, output: String(err?.message || err).slice(0, 300) }];
        }
        const d = diff(baseline, dir);
        rec.passed = results.filter((x) => x.pass).length;
        rec.total = results.length;
        rec.diffBytes = [...d.added, ...d.modified]
          .reduce((sum, rel) => { try { return sum + fs.statSync(path.join(dir, rel)).size; } catch { return sum; } }, 0);
        const failures = results.filter((x) => !x.pass).map((x) => (x.output ? `${x.name} — ${x.output}` : x.name));
        const won = results.length > 0 && rec.passed === rec.total;
        if (won) {
          const a = adopt(dir, opts.workdir, d);
          rec.adopted = a.adopted;
          if (!a.adopted) rec.reason = a.reason;
        }
        attempts.push(rec);
        pushed = true;
        if (won && rec.adopted) {
          return { adopted: true, winningAttempt: n, brain: r, brainCalls, best: null, attempts };
        }
        if (!best || rec.passed > best.passed
          || (rec.passed === best.passed && rec.diffBytes < best.diffBytes)) {
          best = { attempt: n, passed: rec.passed, total: rec.total, diffBytes: rec.diffBytes, failures };
          bestBrain = r;
        }
      } catch (err) {
        rec.reason = String(err?.message || err).slice(0, 300);
        if (!pushed) attempts.push(rec);
        // a broken attempt (copy/prompt/checks blew up) is a failed attempt,
        // never a crash of the whole ensemble — fail toward best-effort.
      }
    }
    // Dual-engine decide hook: only runs when every attempt failed checks
    // (executed checks are the authority when any attempt wins). The hook sees
    // structured attempt summaries, not raw outputs; a throwing hook degrades
    // to an honest deterministic fallback instead of crashing the worker.
    let decision;
    if (typeof opts.decide === "function") {
      try {
        const d = await opts.decide({
          attempts: attempts.map((a) => ({ ...a })),
          best,
          k,
          prevFailures: opts.prevFailures || [],
        });
        decision = d && typeof d === "object" ? d : deterministicEnsembleDecision(best, "decide-hook-empty");
      } catch (err) {
        decision = deterministicEnsembleDecision(best, `decide-hook-error: ${String(err?.message || err).slice(0, 200)}`);
      }
    }
    return {
      adopted: false, winningAttempt: null, brain: bestBrain, brainCalls, best, attempts,
      ...(decision !== undefined ? { decision } : {}),
    };
  } finally {
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}
