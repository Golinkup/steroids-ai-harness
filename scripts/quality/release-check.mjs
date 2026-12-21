#!/usr/bin/env node
// release-check.mjs — zero-dependency release gates adapted from the
// release-gate and changelog-automation skills:
//   1. VERSION matches package.json version (single source of truth).
//   2. CHANGELOG.md has a non-empty section for that version.
//   3. Docs links/anchors resolve: spawns evals/docs.test.mjs when present,
//      otherwise applies the same published-doc link/anchor rules to the root
//      (used by temp-fixture tests and minimal checkouts).
//
// Usage: node scripts/quality/release-check.mjs [--root <dir>] [--json]
// Exit 0 PASS, 1 gate failure, 2 usage/unreadable root.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..", "..");

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function readVersionFile(root) {
  const file = path.join(root, "VERSION");
  if (!existsSync(file)) return { ok: false, detail: "VERSION file missing" };
  const raw = readFileSync(file, "utf8").trim();
  if (!raw) return { ok: false, detail: "VERSION file is empty" };
  return { ok: true, raw, normalized: raw.replace(/^v/i, "") };
}

function readPackage(root) {
  const file = path.join(root, "package.json");
  if (!existsSync(file)) return { ok: false, detail: "package.json missing" };
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    if (typeof pkg.version !== "string" || !pkg.version.trim()) {
      return { ok: false, detail: "package.json has no version" };
    }
    return { ok: true, version: pkg.version.trim(), pkg };
  } catch (error) {
    return { ok: false, detail: `package.json is not valid JSON: ${error.message}` };
  }
}

function checkChangelog(root, version) {
  if (!version) return { ok: false, detail: "cannot check changelog without a package.json version" };
  const file = path.join(root, "CHANGELOG.md");
  if (!existsSync(file)) return { ok: false, detail: "CHANGELOG.md missing" };
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const headingRe = new RegExp(`^##\\s+(?:\\[)?v?${escapeRegExp(version)}(?:\\])?(?=$|[\\s\\-—–(])`);
  const start = lines.findIndex((line) => headingRe.test(line));
  if (start < 0) {
    return { ok: false, detail: `CHANGELOG.md has no ## section for version ${version}` };
  }
  let hasContent = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) break;
    const line = lines[i].trim();
    if (line && !/^#{1,6}\s/.test(line) && line !== "---") {
      hasContent = true;
      break;
    }
  }
  if (!hasContent) {
    return { ok: false, detail: `CHANGELOG.md section for ${version} is empty` };
  }
  return { ok: true, detail: `CHANGELOG.md has a section for v${version}` };
}

// ── docs link/anchor check (mirrors evals/docs.test.mjs) ────────────────────

function publishedDocs(root) {
  const files = [];
  for (const name of readdirSync(root)) {
    if (name.endsWith(".md") && statSync(path.join(root, name)).isFile()) {
      files.push(path.join(root, name));
    }
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith(".md")) files.push(abs);
    }
  };
  for (const dir of ["docs", "agents"]) {
    const abs = path.join(root, dir);
    if (existsSync(abs) && statSync(abs).isDirectory()) walk(abs);
  }
  const recipes = path.join(root, "examples", "recipes", "README.md");
  if (existsSync(recipes)) files.push(recipes);
  return files.sort();
}

function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]*>/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N} -]/gu, "")
    .replace(/ /g, "-");
}

function anchorsOf(file) {
  const anchors = new Set();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^#{1,6}\s+(.*)$/);
    if (m) anchors.add(slug(m[1]));
  }
  return anchors;
}

export function checkDocsLinksBuiltin(root) {
  const docs = publishedDocs(root);
  const broken = [];
  for (const file of docs) {
    const text = readFileSync(file, "utf8");
    if (text.includes("/Users/")) broken.push(`${path.relative(root, file)}: stale /Users/ path`);
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const raw = m[1].replace(/^<|>$/g, "");
      if (/^(https?:|mailto:)/.test(raw)) continue;
      const [targetPath, anchor] = raw.split("#");
      const target = targetPath
        ? path.resolve(path.dirname(file), decodeURIComponent(targetPath))
        : file;
      const rel = path.relative(root, file);
      if (!existsSync(target)) {
        broken.push(`${rel} -> ${raw} (missing file)`);
        continue;
      }
      if (anchor && statSync(target).isFile() && target.endsWith(".md")) {
        const anchors = anchorsOf(target);
        if (
          !anchors.has(slug(decodeURIComponent(anchor).replace(/-/g, " "))) &&
          !anchors.has(decodeURIComponent(anchor))
        ) {
          broken.push(`${rel} -> ${raw} (missing anchor)`);
        }
      }
    }
  }
  if (broken.length) {
    return { ok: false, detail: `broken doc links: ${broken.join("; ")}` };
  }
  return { ok: true, detail: `relative links/anchors resolve in ${docs.length} published doc(s)` };
}

export function checkDocsLinks(root) {
  const testFile = path.join(root, "evals", "docs.test.mjs");
  if (existsSync(testFile)) {
    const env = { ...process.env, NO_COLOR: "1" };
    // Nested `node --test` inside an outer test runner inherits the child
    // context env and silently skips; strip it so the docs suite really runs.
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const r = spawnSync(process.execPath, ["--test", "evals/docs.test.mjs"], {
      cwd: root,
      encoding: "utf8",
      timeout: 120000,
      env,
    });
    if (r.status === 0) return { ok: true, detail: "evals/docs.test.mjs passed" };
    const tail = `${r.stdout || ""}${r.stderr || ""}`
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(-6)
      .join(" | ");
    return { ok: false, detail: `evals/docs.test.mjs failed (exit ${r.status ?? r.signal}): ${tail}` };
  }
  return checkDocsLinksBuiltin(root);
}

export function runReleaseCheck(root = DEFAULT_ROOT) {
  const pkg = readPackage(root);
  const ver = readVersionFile(root);
  let version = pkg.ok ? pkg.version : null;

  let versionCheck;
  if (!ver.ok) versionCheck = { ok: false, detail: ver.detail };
  else if (!pkg.ok) versionCheck = { ok: false, detail: pkg.detail };
  else if (ver.normalized !== pkg.version) {
    versionCheck = {
      ok: false,
      detail: `VERSION ${ver.raw} != package.json version ${pkg.version}`,
    };
  } else {
    versionCheck = { ok: true, detail: `VERSION ${ver.raw} matches package.json ${pkg.version}` };
  }

  const checks = [
    { id: "version-file", ...versionCheck },
    { id: "changelog-entry", ...checkChangelog(root, version) },
    { id: "docs-links", ...checkDocsLinks(root) },
  ];
  const failures = checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`);
  return {
    ok: failures.length === 0,
    root,
    version: version ?? (ver.ok ? ver.normalized : null),
    checks,
    failures,
  };
}

export function parseArgs(argv = []) {
  const opts = { json: false, root: DEFAULT_ROOT, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i]);
    if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--root") {
      const next = argv[i + 1];
      if (!next) return { ...opts, error: "--root requires a directory" };
      opts.root = path.resolve(next);
      i += 1;
    } else if (a.startsWith("--root=")) {
      opts.root = path.resolve(a.slice("--root=".length));
    } else {
      return { ...opts, error: `unknown option: ${a}` };
    }
  }
  return opts;
}

const USAGE = "usage: node scripts/quality/release-check.mjs [--root <dir>] [--json]";

export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const opts = parseArgs(argv);
  if (opts.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (opts.error) {
    io.stderr.write(`release-check: ${opts.error}\n${USAGE}\n`);
    return 2;
  }
  if (!existsSync(opts.root) || !statSync(opts.root).isDirectory()) {
    io.stderr.write(`release-check: root is not a directory: ${opts.root}\n`);
    return 2;
  }
  const report = runReleaseCheck(opts.root);
  if (opts.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const check of report.checks) {
      io.stdout.write(`${check.ok ? "PASS" : "FAIL"} ${check.id} — ${check.detail}\n`);
    }
    const passed = report.checks.filter((c) => c.ok).length;
    io.stdout.write(`release-check: ${report.ok ? "PASS" : "FAIL"} (${passed}/${report.checks.length})\n`);
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
