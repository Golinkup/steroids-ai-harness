// evals/repo-wiring.test.mjs — v014-wire: the repo wiring registry
// (docs/repo-wiring.json + docs/REPO-WIRING.md) must stay in sync with the
// REAL directories under ~/Projects (top-level + ~/Projects/scout/*, scout
// container excluded). Zero dependencies: node:test + node:assert/strict +
// node builtins only (see evals/deps.test.mjs zero-dep guard).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOME = os.homedir();
const PROJECTS = path.join(HOME, "Projects");
const EXPECTED_TOTAL = 66;

const ALLOWED_CLASSES = ["WIRED-JOIN", "BLOCKED-KEY", "OWNER", "LOCAL", "REFERENCE-ONLY"];

function scanRealDirs() {
  const rows = [];
  for (const e of fs.readdirSync(PROJECTS, { withFileTypes: true }).filter((x) => x.isDirectory())) {
    const name = e.name;
    const abs = path.join(PROJECTS, name);
    if (name === "scout") {
      // scout container itself is NOT a row; its child repos are.
      for (const sub of fs.readdirSync(abs, { withFileTypes: true }).filter((x) => x.isDirectory())) {
        rows.push({ name: sub.name, relPath: `~/Projects/scout/${sub.name}`, abs: path.join(abs, sub.name) });
      }
      continue;
    }
    rows.push({ name, relPath: `~/Projects/${name}`, abs });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.relPath.localeCompare(b.relPath));
}

function resolveRowPath(relPath) {
  if (relPath.startsWith("~/")) return path.join(HOME, relPath.slice(2));
  if (path.isAbsolute(relPath)) return relPath;
  return path.join(REPO_ROOT, relPath);
}

const jsonPath = path.join(REPO_ROOT, "docs", "repo-wiring.json");
const docPath = path.join(REPO_ROOT, "docs", "REPO-WIRING.md");
const json = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
const rows = json.repos;

test("registry is valid JSON with the expected schema and summary", () => {
  assert.equal(json.schema, "steroids.repo-wiring.v1");
  assert.ok(json.generatedAt, "generatedAt must be present");
  assert.ok(json.summary && typeof json.summary === "object");
  assert.equal(json.summary.total, rows.length, "summary.total must equal repo count");
  const byClass = {};
  for (const r of rows) byClass[r.class] = (byClass[r.class] || 0) + 1;
  for (const [cls, n] of Object.entries(byClass)) {
    assert.equal(json.summary[cls], n, `summary[${cls}] must equal counted rows`);
  }
  const summed = Object.values(byClass).reduce((a, b) => a + b, 0);
  assert.equal(summed, rows.length);
});

test("scan: one row per real repo/dir, no missing, no extras, scout container excluded", () => {
  const real = scanRealDirs();
  assert.equal(real.length, EXPECTED_TOTAL, `scan must find exactly ${EXPECTED_TOTAL} real rows`);
  assert.equal(rows.length, EXPECTED_TOTAL, "JSON must have exactly one row per real repo/dir");
  const realPaths = new Set(real.map((r) => r.relPath));
  const jsonPaths = rows.map((r) => r.path);
  for (const rp of realPaths) assert.ok(jsonPaths.includes(rp), `missing row for real repo: ${rp}`);
  for (const jp of jsonPaths) assert.ok(realPaths.has(jp), `stale row not backed by a real dir: ${jp}`);
  const names = rows.map((r) => r.path);
  assert.equal(new Set(names).size, names.length, "duplicate row paths");
  assert.ok(!names.includes("~/Projects/scout"), "scout container must not be a row");
});

test("every row has all 8 fields non-empty, path exists, class allowed", () => {
  for (const r of rows) {
    for (const f of ["name", "path", "origin", "license", "purpose", "class", "reason", "evidence"]) {
      assert.ok(r[f] && String(r[f]).trim(), `${r.path}: field "${f}" must be non-empty`);
    }
    assert.ok(ALLOWED_CLASSES.includes(r.class), `${r.path}: class "${r.class}" not allowed`);
    const abs = resolveRowPath(r.path);
    assert.ok(fs.existsSync(abs), `path must exist on disk: ${r.path}`);
    assert.ok(fs.statSync(abs).isDirectory(), `${r.path} must be a directory`);
  }
});

test("WIRED-JOIN set is exactly {basic-memory, playwright-mcp}", () => {
  const wired = rows.filter((r) => r.class === "WIRED-JOIN").map((r) => r.name).sort();
  assert.deepEqual(wired, ["basic-memory", "playwright-mcp"]);
});

test("BLOCKED-KEY set is exactly {brave-search-mcp-server}", () => {
  const blocked = rows.filter((r) => r.class === "BLOCKED-KEY").map((r) => r.name).sort();
  assert.deepEqual(blocked, ["brave-search-mcp-server"]);
});

test("WIRED-JOIN evidence references a real observed artifact", () => {
  for (const r of rows.filter((x) => x.class === "WIRED-JOIN")) {
    const tokens = r.evidence.match(/(?:~\/[^\s;"']+|[\w./-]+\.(?:mjs|md|json|toml|js|yaml|yml|lock))/g) ?? [];
    assert.ok(tokens.length > 0, `${r.name}: evidence names no artifact path`);
    let found = false;
    for (const t of tokens) {
      const abs = t.startsWith("~/") ? path.join(HOME, t.slice(2)) : (path.isAbsolute(t) ? t : path.join(REPO_ROOT, t));
      if (fs.existsSync(abs)) { found = true; break; }
    }
    assert.ok(found, `${r.name}: none of the evidence artifact paths exist (${tokens.join(", ")})`);
  }
});

test("BLOCKED-KEY: required env var named and unset at test time", () => {
  const REQUIRED = { "brave-search-mcp-server": "BRAVE_API_KEY" };
  for (const r of rows.filter((x) => x.class === "BLOCKED-KEY")) {
    const required = REQUIRED[r.name];
    assert.ok(required, `${r.name}: no known required env var in test`);
    assert.ok(r.evidence.includes(required), `${r.name}: evidence must name ${required}`);
    assert.ok(!process.env[required], `${r.name}: ${required} must be unset (got a value — re-check this test)`);
  }
});

test("REFERENCE-ONLY rows state clone-policy A18 reason + evidence", () => {
  for (const r of rows.filter((x) => x.class === "REFERENCE-ONLY")) {
    assert.match(r.reason, /clean-room/i, `${r.name}: reason must state the clean-room/reference stance`);
    assert.match(r.evidence, /clone-policy\.md A18/i, `${r.name}: evidence must cite clone-policy A18`);
    assert.match(r.evidence, /evals\/deps\.test\.mjs/, `${r.name}: evidence must cite the zero-dep guard`);
  }
});

test("LOCAL rows are no-git fixtures with local/none origin", () => {
  for (const r of rows.filter((x) => x.class === "LOCAL")) {
    const abs = resolveRowPath(r.path);
    assert.equal(r.origin, "local/none", `${r.name}: LOCAL origin must be local/none`);
    assert.ok(!fs.existsSync(path.join(abs, ".git")), `${r.name}: LOCAL row must have no .git`);
  }
});

test("OWNER rows are git repos under Golinkup", () => {
  for (const r of rows.filter((x) => x.class === "OWNER")) {
    const abs = resolveRowPath(r.path);
    assert.ok(fs.existsSync(path.join(abs, ".git")), `${r.name}: OWNER row must be a git repo`);
    assert.match(r.origin, /github\.com\/Golinkup\//i, `${r.name}: OWNER origin must be a Golinkup repo`);
  }
});

test("REPO-WIRING.md counts match the JSON summary", () => {
  const text = fs.readFileSync(docPath, "utf8");
  for (const cls of ALLOWED_CLASSES) {
    const line = text.split("\n").find((l) => new RegExp(`\\b${cls}\\b`).test(l));
    assert.ok(line, `doc must mention a line containing "${cls}"`);
    const m = line.match(/(\d+)/);
    assert.ok(m, `doc line for "${cls}" must contain a number`);
    assert.equal(Number(m[1]), json.summary[cls], `doc ${cls} count must match JSON (doc line: ${line.trim()})`);
  }
  assert.ok(text.includes(String(json.summary.total)), "doc must contain the total row count");
  const totalLine = text.split("\n").find((l) => /total/i.test(l) && l.includes(String(json.summary.total)));
  assert.ok(totalLine, "doc must contain a total line with the total row count");
});
