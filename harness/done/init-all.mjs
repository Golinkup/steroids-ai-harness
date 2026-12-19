// init-all.mjs — `run.mjs init-all`: the monorepo walker (ROADMAP X6).
//
// Walks a monorepo, expands the SAME condition-gated presets `done init --preset`
// uses into a per-package steroids.contract.json, and writes one ROOT contract —
// the "contract of contracts" — whose checks reference every package contract.
// Same rule as `done init`: a preset that matches nothing is an ERROR, never an
// empty contract. Nothing is written until every contract has validated.
//
//   init-all [--preset <name>] [--goal <text>] [--force]
//
// The root contract's file checks prove each package contract exists and is a
// real contract (contains "checks"); a package's own checks run where the
// package lives:  cd <package> && done verify. Zero dependencies.

import fs from "node:fs";
import path from "node:path";
import { CONTRACT_FILE, normalize, projectRoot, writeContract } from "./contract.mjs";
import { expandPreset, availablePresets } from "./presets.mjs";
import { parseArgs } from "./cli.mjs";

const ROOT_GOAL = "Monorepo: every package's steroids.contract.json exists and is a real contract — verify each package with: cd <package> && done verify";

/** Directories that never contain a package worth a contract. */
const SKIP_DIRS = new Set(["node_modules", ".git", ".steroids", "dist", "build", "out", "coverage", ".next", "__pycache__", ".venv", "venv", "target"]);
const MAX_DEPTH = 5;

/** Marker file → preset, in detection priority order. First match wins. */
const DETECT = [
  { preset: "nextjs", any: ["next.config.js", "next.config.mjs", "next.config.ts"] },
  { preset: "node", any: ["package.json"] },
  { preset: "rust", any: ["Cargo.toml"] },
  { preset: "python-uv", any: ["pyproject.toml", "uv.lock"] },
];

/** The preset a directory's marker files imply, or null when none match. */
export function detectPreset(dir) {
  for (const d of DETECT) if (d.any.some((f) => fs.existsSync(path.join(dir, f)))) return d.preset;
  return null;
}

/** Every subdirectory of root that looks like a package (has a marker file). */
export function detectPackages(root) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (detectPreset(full)) found.push(full);
      walk(full, depth + 1); // a package may still hold nested packages
    }
  };
  walk(root, 1);
  return found.sort();
}

// Same id scheme `done init` gives a preset's checks, so both writers produce
// identical contract shapes. (cli.mjs keeps its copy private; this is one line.)
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "check";
const withIds = (checks) => {
  const used = new Set();
  return checks.map((c) => {
    let id = c.id || slug(c.run || c.url || c.path || "check"), n = 2;
    while (used.has(id)) id = `${c.id || "check"}-${n++}`;
    used.add(id);
    return { ...c, id };
  });
};

/** One root check per package contract: it must exist and be a real contract. */
const rootChecks = (written) => written.map((w) => ({
  id: `contract-${slug(w.rel)}`,
  type: "file",
  path: `${w.rel.split(path.sep).join("/")}/${CONTRACT_FILE}`,
  contains: '"checks"',
}));

/**
 * Walk `root`, write every package contract + the root contract of contracts.
 * All-or-nothing: any error (unknown/inapplicable preset, hollow contract,
 * existing file without --force) writes nothing. Never throws.
 * → { ok, errors, written: [{dir, rel, preset, checks}], root: {checks} | null }
 */
export function initAll(root, opts = {}) {
  const rootDir = path.resolve(root);
  const errors = [];
  const packages = detectPackages(rootDir);
  if (!packages.length) {
    return { ok: false, errors: [`no packages found under ${rootDir} (a directory with package.json / Cargo.toml / pyproject.toml / uv.lock, or next.config.*) — for a single project use: done init`], written: [], root: null };
  }
  const targets = [...packages.map((p) => path.join(p, CONTRACT_FILE)), path.join(rootDir, CONTRACT_FILE)];
  if (!opts.force) {
    const existing = targets.filter((f) => fs.existsSync(f));
    if (existing.length) {
      return { ok: false, errors: existing.map((f) => `${CONTRACT_FILE} already exists at ${path.relative(rootDir, f) || "."} — use --force to overwrite`), written: [], root: null };
    }
  }
  // Phase 1: expand + normalize everything; write nothing until all of it is valid.
  const written = [];
  for (const pkg of packages) {
    const rel = path.relative(rootDir, pkg) || ".";
    const preset = opts.preset || detectPreset(pkg);
    if (!preset) { errors.push(`${rel}: no marker file to auto-detect a preset from (pass --preset ${availablePresets().join("|")})`); continue; }
    const exp = expandPreset(preset, pkg);
    if (exp.error) { errors.push(`${rel}: ${exp.error}`); continue; }
    const norm = normalize({ goal: exp.goal, checks: withIds(exp.checks) });
    if (!norm.ok) { errors.push(`${rel}: contract would be invalid: ${norm.errors.join("; ")}`); continue; }
    written.push({ dir: pkg, rel, preset, contract: norm.contract });
  }
  if (errors.length) return { ok: false, errors, written: [], root: null };
  // Phase 2: write. Same on-disk shape `done init` produces (goal, checks, limits).
  for (const w of written) {
    const c = w.contract;
    writeContract(w.dir, { goal: c.goal, checks: c.checks, limits: c.limits });
  }
  const rootNorm = normalize({ goal: String(opts.goal || ROOT_GOAL), checks: rootChecks(written) });
  if (!rootNorm.ok) return { ok: false, errors: [`root contract would be invalid: ${rootNorm.errors.join("; ")}`], written: [], root: null };
  writeContract(rootDir, { goal: rootNorm.contract.goal, checks: rootNorm.contract.checks, limits: rootNorm.contract.limits });
  return {
    ok: true, errors: [],
    written: written.map(({ dir, rel, preset, contract }) => ({ dir, rel, preset, checks: contract.checks.length })),
    root: { checks: rootNorm.contract.checks.length },
  };
}

/** `run.mjs init-all` entrypoint. Exit 0 written, 2 error — same codes as done init. */
export function initAllMain(argv) {
  const { flags } = parseArgs(argv);
  const one = (k) => (flags[k] ? flags[k][flags[k].length - 1] : undefined);
  const res = initAll(projectRoot(), { preset: one("preset"), goal: one("goal"), force: flags.force !== undefined });
  if (!res.ok) { for (const e of res.errors) console.error(e); return 2; }
  for (const w of res.written) console.log(`wrote ${w.rel}/${CONTRACT_FILE}  (${w.preset} preset, ${w.checks} checks)`);
  console.log(`wrote ${CONTRACT_FILE}  (contract of contracts: ${res.root.checks} package references)`);
  console.log("\nNext:\n  1. cd <package> && node harness/run.mjs done verify    # one package's contract, where it lives\n  2. node harness/run.mjs done lock               # freeze the root contract");
  return 0;
}