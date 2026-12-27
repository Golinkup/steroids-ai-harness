// init-all.mjs — `steroids init-all`: write contracts across a monorepo.
//
// Walks workspace packages (package.json `workspaces` or pnpm-workspace.yaml,
// falling back to nested package.json directories) and writes one
// steroids.contract.json per package. Then writes a root steroids.contract.json
// — the contract of contracts — whose checks run `done verify` in each package
// cwd. Existing contracts are left alone unless --force; --dry-run shows the
// plan without writing.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_FILE, contractPath, loadContract, writeContract } from "../done/contract.mjs";
import { stableStringify } from "./json-output.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RUN_MJS = path.resolve(HERE, "..", "run.mjs");

export const IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "coverage", ".next", ".nuxt",
  ".steroids", ".cache", "target", "vendor", ".venv", "venv", "__pycache__",
]);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return null; }
}

export function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "package";
}

function shellQuote(value) {
  const s = String(value);
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function globToRegExp(pattern) {
  let p = String(pattern).trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        i += 1;
        if (p[i + 1] === "/") { i += 1; re += "(?:.*/)?"; }
        else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Workspace patterns from package.json or pnpm-workspace.yaml. */
export function workspacePatterns(root) {
  const pkg = readJson(path.join(root, "package.json"));
  const patterns = [];
  if (pkg) {
    const ws = pkg.workspaces;
    if (Array.isArray(ws)) patterns.push(...ws);
    else if (ws && Array.isArray(ws.packages)) patterns.push(...ws.packages);
  }
  const yamlPath = path.join(root, "pnpm-workspace.yaml");
  if (fs.existsSync(yamlPath)) {
    let inPackages = false;
    for (const line of fs.readFileSync(yamlPath, "utf8").split(/\r?\n/)) {
      if (/^packages\s*:/.test(line)) { inPackages = true; continue; }
      if (inPackages && /^\S/.test(line)) inPackages = false;
      if (!inPackages) continue;
      const m = line.match(/^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/);
      if (m && m[1].trim()) patterns.push(m[1].trim());
    }
  }
  return patterns.filter((p) => typeof p === "string" && p.trim() && !p.startsWith("!"));
}

/** Walk every directory that holds a package.json (root excluded). */
export function walkPackageDirs(root, { maxDepth = 6, ignoreDirs = IGNORED_DIRS } = {}) {
  const found = [];
  const walk = (dir, rel, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || ignoreDirs.has(entry.name)) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childAbs = path.join(dir, entry.name);
      if (fs.existsSync(path.join(childAbs, "package.json"))) found.push(childRel);
      walk(childAbs, childRel, depth + 1);
    }
  };
  walk(root, "", 1);
  return found;
}

/** Discover packages in a monorepo. Returns [{ rel, abs, pkg }] sorted by rel. */
export function discoverPackages(root, opts = {}) {
  const patterns = workspacePatterns(root);
  const candidates = walkPackageDirs(root, opts);
  let rels = candidates;
  if (patterns.length) {
    const matchers = patterns.map(globToRegExp);
    rels = candidates.filter((rel) => matchers.some((re) => re.test(rel)));
  }
  const packages = [];
  for (const rel of [...new Set(rels)].sort()) {
    const abs = path.join(root, rel);
    const pkg = readJson(path.join(abs, "package.json"));
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) continue;
    packages.push({ rel, abs, pkg });
  }
  return packages;
}

/** Checks for one package contract derived from its package.json scripts. */
export function packageChecks(pkg) {
  const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
  const checks = [];
  const add = (id, run) => checks.push({ id, run, expect: { exit: 0 } });
  if (typeof scripts.test === "string" && scripts.test.trim() && !/no test specified/i.test(scripts.test)) add("test", "npm test");
  if (typeof scripts.lint === "string" && scripts.lint.trim()) add("lint", "npm run lint");
  if (typeof scripts.typecheck === "string" && scripts.typecheck.trim()) add("typecheck", "npm run typecheck");
  else if (typeof scripts["type-check"] === "string" && scripts["type-check"].trim()) add("typecheck", "npm run type-check");
  if (typeof scripts.build === "string" && scripts.build.trim()) add("build", "npm run build");
  if (checks.length === 0) {
    const js = `const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));if(!p.name)process.exit(1);if(p.name!==${JSON.stringify(String(pkg?.name || ""))})process.exit(1)`;
    add("package-json", `node -e ${shellQuote(js)}`);
  }
  return checks;
}

export function packageContract(rel, pkg, { goal } = {}) {
  return {
    goal: goal || `${pkg?.name || rel}: every package check passes`,
    checks: packageChecks(pkg),
    limits: { max_blocks: 12, timeout_s: 300 },
  };
}

/** Root contract of contracts: one command check per package, in its cwd. */
export function rootContract(packages, { goal } = {}) {
  const used = new Set();
  const checks = packages.map(({ rel }) => {
    let id = `pkg-${slugify(rel)}`;
    let n = 2;
    while (used.has(id)) id = `pkg-${slugify(rel)}-${n++}`;
    used.add(id);
    return {
      id,
      run: `CLAUDE_PROJECT_DIR= ${shellQuote(process.execPath)} ${shellQuote(RUN_MJS)} done verify --json`,
      cwd: rel,
      expect: { exit: 0, stdout_contains: '"verdict": "DONE_PASS"' },
    };
  });
  return {
    goal: goal || `monorepo: ${packages.length} package contract${packages.length === 1 ? "" : "s"} pass`,
    checks,
    limits: { max_blocks: 12, timeout_s: 300 },
  };
}

/**
 * Write per-package contracts + root contract of contracts. Respects existing
 * files unless force, supports dryRun. Returns a plan/result object.
 */
export function initAll({ root, force = false, dryRun = false, goal } = {}) {
  const packages = discoverPackages(root);
  const rows = [];
  for (const { rel, abs, pkg } of packages) {
    const file = contractPath(abs);
    const exists = fs.existsSync(file);
    const contract = packageContract(rel, pkg);
    let action = exists && !force ? "exists" : dryRun ? "would-write" : "write";
    if (action === "write") writeContract(abs, contract);
    rows.push({
      rel,
      name: pkg.name || rel,
      contract: CONTRACT_FILE,
      exists,
      written: action === "write",
      action,
      checks: contract.checks.map((c) => c.id),
    });
  }
  const rootFile = contractPath(root);
  const rootExists = fs.existsSync(rootFile);
  const rootPlan = rootContract(rows.map((r) => ({ rel: r.rel })), { goal });
  let rootAction = rootExists && !force ? "exists" : dryRun ? "would-write" : "write";
  if (rootAction === "write") writeContract(root, rootPlan);
  return {
    schema: "steroids.init-all.v1",
    root,
    dryRun,
    force,
    packages: rows,
    rootContract: {
      file: CONTRACT_FILE,
      exists: rootExists,
      written: rootAction === "write",
      action: rootAction,
      checks: rootPlan.checks.map((c) => ({ id: c.id, cwd: c.cwd })),
      goal: rootPlan.goal,
    },
  };
}

export function parseInitAllArgs(argv = []) {
  const out = { force: false, dryRun: false, json: false, help: false };
  for (const a of argv) {
    if (a === "--force") out.force = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

/** CLI entrypoint for `steroids init-all`. */
export async function cmdInitAll(argv = [], ctx = {}) {
  const opts = parseInitAllArgs(argv);
  if (opts.help) {
    console.log("usage: steroids init-all [--force] [--dry-run] [--json]\n  Walk a monorepo, write a steroids.contract.json per package + a root contract of contracts.");
    return 0;
  }
  const root = ctx.root || process.cwd();
  const result = initAll({ root, force: opts.force, dryRun: opts.dryRun, goal: ctx.goal });
  if (opts.json) {
    (ctx.write || ((s) => process.stdout.write(s)))(`${stableStringify(result)}\n`);
    return result.packages.length ? 0 : 1;
  }
  const write = ctx.write || ((s) => process.stdout.write(s));
  if (!result.packages.length) {
    (ctx.writeError || ((s) => process.stderr.write(s)))(`steroids init-all: no packages found under ${root} (workspaces or nested package.json)\n`);
    return 1;
  }
  const wrote = result.packages.filter((p) => p.written).length;
  write(`init-all ${root}: ${result.packages.length} package${result.packages.length === 1 ? "" : "s"} (${wrote} written) + root contract (${result.rootContract.action})\n`);
  for (const row of result.packages) {
    write(`  ${row.rel}: ${row.action === "exists" ? "kept existing" : row.action} ${row.contract} — ${row.checks.join(", ")}\n`);
  }
  write(`  root: ${result.rootContract.action} ${result.rootContract.file} — ${result.rootContract.checks.length} package check${result.rootContract.checks.length === 1 ? "" : "s"}\n`);
  return 0;
}
