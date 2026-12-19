// init-all.test.mjs — ROADMAP X6: `steroids init-all`, the monorepo walker.
// Zero dependencies. Every fixture is its own temp monorepo; CLI spawns get
// their own STEROIDS_HOME / HARNESS_GRAPH_DIR so nothing touches the real home.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RUN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "harness", "run.mjs");
process.env.STEROIDS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-home-"));
process.env.STEROIDS_DISABLE_BROWSER = "1"; // browser behaviour is covered separately

const { initAll, detectPackages } = await import("../harness/done/init-all.mjs");
const { CONTRACT_FILE, loadContract } = await import("../harness/done/contract.mjs");
const { verifyContract } = await import("../harness/done/verify.mjs");

/** A 3-package fixture monorepo: node, nextjs and python-uv packages. */
const PKGS = {
  "packages/api": {
    "package.json": JSON.stringify({ name: "@mono/api", scripts: { lint: "node l.js", test: "node t.js" } }),
  },
  "packages/web": {
    "package.json": JSON.stringify({ name: "@mono/web", scripts: { lint: "node l.js", test: "node t.js", build: "node b.js", start: "node s.js" } }),
    "next.config.mjs": "export default {};",
  },
  "packages/py": {
    "uv.lock": "",
    "tests/test_smoke.py": "def test_ok(): pass\n",
  },
};

function monorepo(packages = PKGS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-mono-"));
  for (const [rel, files] of Object.entries(packages))
    for (const [f, body] of Object.entries(files)) {
      const full = path.join(dir, rel, f);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
  return dir;
}
const readContract = (dir, rel) => JSON.parse(fs.readFileSync(path.join(dir, rel, CONTRACT_FILE), "utf8"));
const cli = (dir, ...args) => spawnSync(process.execPath, [RUN, "init-all", ...args], {
  cwd: dir, encoding: "utf8",
  env: { ...process.env, CLAUDE_PROJECT_DIR: dir, HARNESS_GRAPH_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "steroids-graph-")) },
});

test("init-all: a fixture monorepo gets a per-package contract + a root contract referencing them", async () => {
  const dir = monorepo();
  const res = initAll(dir);
  assert.equal(res.ok, true, res.errors.join("; "));
  assert.equal(res.written.length, 3);
  assert.deepEqual(res.written.map((w) => w.rel).sort(), ["packages/api", "packages/py", "packages/web"]);

  // api: node preset; the build check is dropped — no build script (condition gating).
  const api = loadContract(path.join(dir, "packages/api"));
  assert.equal(api.ok, true, api.errors.join("; "));
  assert.deepEqual(api.contract.checks.map((c) => c.id), ["npm-run-lint", "npm-test"]);
  assert.match(api.contract.goal, /Node app/);

  // web: nextjs preset keeps the single web check.
  const web = loadContract(path.join(dir, "packages/web"));
  assert.equal(web.ok, true, web.errors.join("; "));
  assert.equal(web.contract.checks.filter((c) => c.type === "web").length, 1);
  assert.equal(web.contract.checks.find((c) => c.type === "web").start, "npm run start");

  // py: uv preset — locked sync + pytest through uv.
  const py = loadContract(path.join(dir, "packages/py"));
  assert.equal(py.ok, true, py.errors.join("; "));
  assert.deepEqual(py.contract.checks.map((c) => c.run), ["uv sync --frozen", "uv run pytest -q"]);

  // root: the contract of contracts — one file check per package contract.
  const root = loadContract(dir);
  assert.equal(root.ok, true, root.errors.join("; "));
  assert.equal(root.contract.checks.length, 3);
  assert.ok(root.contract.checks.every((c) => c.type === "file" && c.contains === '"checks"'));
  assert.deepEqual(root.contract.checks.map((c) => c.path).sort(), [
    "packages/api/steroids.contract.json",
    "packages/py/steroids.contract.json",
    "packages/web/steroids.contract.json",
  ]);

  // The references are real: the root contract verifies while every package
  // contract exists, and fails the moment one is missing.
  const rep = await verifyContract(root.contract, dir);
  assert.equal(rep.verdict, "DONE_PASS", JSON.stringify(rep.results));
  fs.rmSync(path.join(dir, "packages/api/steroids.contract.json"));
  const rep2 = await verifyContract(loadContract(dir).contract, dir);
  assert.equal(rep2.verdict, "DONE_FAIL");
});

test("init-all: node_modules and nested dirs are never turned into contracts", () => {
  const dir = monorepo({ ...PKGS, "node_modules/sneaky": { "package.json": "{}" }, "packages/api/node_modules/dep": { "package.json": "{}" } });
  const res = initAll(dir);
  assert.equal(res.ok, true, res.errors.join("; "));
  assert.equal(res.written.length, 3);
  assert.deepEqual(detectPackages(dir).map((p) => path.relative(dir, p)).sort(), ["packages/api", "packages/py", "packages/web"]);
  assert.ok(!fs.existsSync(path.join(dir, "node_modules/sneaky/steroids.contract.json")));
  assert.ok(!fs.existsSync(path.join(dir, "packages/api/node_modules/dep/steroids.contract.json")));
});

test("init-all: an inapplicable preset is an error, never an empty contract", () => {
  // --preset rust over a node/nextjs/python monorepo: every package fails to
  // match → error, and NOTHING is written (not even a hollow root contract).
  const dir = monorepo();
  const res = initAll(dir, { preset: "rust" });
  assert.equal(res.ok, false);
  assert.match(res.errors.join("; "), /rust/);
  assert.deepEqual(res.written, []);
  for (const rel of ["", "packages/api", "packages/web", "packages/py"])
    assert.ok(!fs.existsSync(path.join(dir, rel, CONTRACT_FILE)), `wrote a contract in ${rel || "."}`);

  // Unknown preset name: error naming the available presets.
  const bad = initAll(monorepo(), { preset: "nope" });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join("; "), /unknown preset/);

  // A marker that matches no check (npm's placeholder test script only) is an
  // error too — the preset's conditions all fail, and an empty contract is refused.
  const hollow = monorepo({ "packages/x": { "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) } });
  const h = initAll(hollow);
  assert.equal(h.ok, false);
  assert.match(h.errors.join("; "), /matched nothing/);
  assert.ok(!fs.existsSync(path.join(hollow, CONTRACT_FILE)));

  // An empty monorepo is an error, not a root contract over nothing.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-mono-"));
  const e = initAll(empty);
  assert.equal(e.ok, false);
  assert.match(e.errors.join("; "), /no packages/);
  assert.ok(!fs.existsSync(path.join(empty, CONTRACT_FILE)));
});

test("init-all: refuses to clobber existing contracts without --force", () => {
  const dir = monorepo();
  assert.equal(initAll(dir).ok, true);
  const again = initAll(dir);
  assert.equal(again.ok, false);
  assert.match(again.errors.join("; "), /already exists/);
  assert.equal(initAll(dir, { force: true }).ok, true);
});

test("CLI: run.mjs init-all works in a temp dir (and fails loudly on an inapplicable preset)", () => {
  const dir = monorepo();
  const ok = cli(dir);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /steroids\.contract\.json/);
  assert.ok(fs.existsSync(path.join(dir, CONTRACT_FILE)));
  for (const p of ["packages/api", "packages/web", "packages/py"])
    assert.ok(fs.existsSync(path.join(dir, p, CONTRACT_FILE)), `${p}/${CONTRACT_FILE} missing`);
  assert.deepEqual(readContract(dir, "").checks.length, 3, "root contract on disk references the 3 packages");

  // Second run refuses; --force proceeds; --goal overrides the root goal.
  assert.equal(cli(dir).status, 2);
  assert.equal(cli(dir, "--force").status, 0);
  const g = monorepo();
  assert.equal(cli(g, "--goal", "my monorepo").status, 0);
  assert.equal(readContract(g, "").goal, "my monorepo");

  // Inapplicable preset through the CLI: non-zero exit, nothing written.
  const fresh = monorepo();
  const bad = cli(fresh, "--preset", "rust");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /rust/);
  assert.ok(!fs.existsSync(path.join(fresh, CONTRACT_FILE)));
  for (const p of ["packages/api", "packages/web", "packages/py"])
    assert.ok(!fs.existsSync(path.join(fresh, p, CONTRACT_FILE)));
});