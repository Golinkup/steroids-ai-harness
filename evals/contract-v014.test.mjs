// contract-v014.test.mjs — D7 contract schema versioning + D8 done verify --changed-since.
//
// Zero dependencies. Every test runs in its own temp project/git repo with its
// own STEROIDS_HOME. The changed-since tests use real temp git repos; the
// git-missing test runs the CLI with a PATH that contains no git binary.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RUN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "harness", "run.mjs");
process.env.STEROIDS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-v014-home-"));
process.env.STEROIDS_DISABLE_BROWSER = "1";

const {
  normalize, loadContract, lock, lockStatus, migrateContract, CONTRACT_SCHEMA_VERSION,
} = await import("../harness/done/contract.mjs");
const { decideStop } = await import("../harness/done/hook.mjs");

const tmp = (prefix = "steroids-v014-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function project(files = {}) {
  const dir = tmp("steroids-proj-");
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return dir;
}

const cli = (cwd, ...args) => spawnSync(process.execPath, [RUN, "done", ...args], {
  cwd, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
});
const cliEnv = (cwd, env, ...args) => spawnSync(process.execPath, [RUN, "done", ...args], {
  cwd, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, ...env },
});

function git(cwd, ...args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}
function initRepo(dir) {
  assert.equal(git(dir, "init", "-q").status, 0, "git init failed");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Steroids Test");
  git(dir, "config", "commit.gpgsign", "false");
  assert.equal(git(dir, "add", "-A").status, 0, "git add failed");
  const c = git(dir, "commit", "-q", "-m", "initial");
  assert.equal(c.status, 0, `git commit failed: ${c.stderr}`);
}

// ── D7: schema versioning + migration ───────────────────────────────────────

test("D7: legacy (no schema) and schema-1 contracts migrate to schema 2 in normalized output", () => {
  assert.equal(CONTRACT_SCHEMA_VERSION, 2);
  const legacy = normalize({ goal: "g", checks: [{ id: "a", run: "true" }] });
  assert.equal(legacy.ok, true, legacy.errors.join("; "));
  assert.equal(legacy.contract.schema, 2, "normalized output includes schema version");
  assert.equal(legacy.contract.checks[0].id, "a");

  const v1 = normalize({ schema: 1, goal: "g", checks: [{ run: "node --version", inputs: ["src/**"] }] });
  assert.equal(v1.ok, true, v1.errors.join("; "));
  assert.equal(v1.contract.schema, 2);
  assert.deepEqual(v1.contract.checks[0].inputs, ["src/**"]);

  const v2 = normalize({ schema: 2, goal: "g", checks: [{ id: "a", run: "true", inputs: "src/**/*.js" }] });
  assert.equal(v2.ok, true, v2.errors.join("; "));
  assert.equal(v2.contract.schema, 2);
  assert.deepEqual(v2.contract.checks[0].inputs, ["src/**/*.js"]);

  const migrated = migrateContract({ goal: "g", checks: [] });
  assert.equal(migrated.schema, 2);
  assert.equal(migrated.goal, "g");
  const untouched = { goal: "g", checks: [] };
  migrateContract(untouched);
  assert.equal(untouched.schema, undefined, "migration must not mutate the input object");
});

test("D7: loadContract migrates in memory without rewriting disk or changing the lock fingerprint", () => {
  const dir = project({ "steroids.contract.json": JSON.stringify({ goal: "g", checks: [{ id: "a", run: "true" }] }, null, 2) });
  const file = path.join(dir, "steroids.contract.json");
  const before = fs.readFileSync(file, "utf8");
  const loaded = loadContract(dir);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.contract.schema, 2);
  assert.equal(loaded.sourceSchema, 1);
  assert.equal(loaded.migrated, true);
  assert.equal(loaded.raw.schema, undefined, "raw stays the on-disk legacy shape");
  assert.equal(fs.readFileSync(file, "utf8"), before, "load must not rewrite the contract on disk");
  lock(dir, loaded.fingerprint, 4);
  assert.equal(lockStatus(dir, loadContract(dir).fingerprint), "locked", "existing lock fingerprint stays valid");

  const v1Dir = project({ "steroids.contract.json": JSON.stringify({ schema: 1, goal: "g", checks: [{ id: "a", run: "true" }] }) });
  const v1 = loadContract(v1Dir);
  assert.equal(v1.ok, true);
  assert.equal(v1.sourceSchema, 1);
  assert.equal(v1.contract.schema, 2);
  lock(v1Dir, v1.fingerprint, 4);
  assert.equal(lockStatus(v1Dir, loadContract(v1Dir).fingerprint), "locked");

  const v2Dir = project({ "steroids.contract.json": JSON.stringify({ schema: 2, goal: "g", checks: [{ id: "a", run: "true", inputs: ["src/**"] }] }) });
  const v2 = loadContract(v2Dir);
  assert.equal(v2.ok, true);
  assert.equal(v2.sourceSchema, 2);
  assert.equal(v2.migrated, false);
  assert.equal(v2.contract.schema, 2);
  assert.equal(lockStatus(v2Dir, v2.fingerprint), "unlocked");
});

test("D7: unknown future/invalid schema numbers fail closed with a clear schema error", () => {
  for (const bad of [3, 99, 0, -1, "2", 1.5, null, true, []]) {
    const r = normalize({ schema: bad, checks: [{ run: "true" }] });
    assert.equal(r.ok, false, `schema ${JSON.stringify(bad)} must be rejected`);
    assert.equal(r.contract, null, `schema ${JSON.stringify(bad)} must fail closed`);
    assert.match(r.errors.join(" | "), /schema/i);
    if (bad === 3) assert.match(r.errors.join(" | "), /unsupported future contract schema/i);
  }
  const dir = project({ "steroids.contract.json": JSON.stringify({ schema: 3, goal: "g", checks: [{ run: "true" }] }) });
  const loaded = loadContract(dir);
  assert.equal(loaded.ok, false);
  assert.match(loaded.errors.join(" | "), /schema/i);
  const run = cli(dir, "verify");
  assert.equal(run.status, 2, "CLI verify refuses a future schema");
  assert.match(run.stderr, /schema/i);
  assert.equal(fs.existsSync(path.join(dir, ".steroids", "evidence", "latest.json")), false, "no verdict written for a refused schema");
});

test("D7: a locked project fails closed if its contract is edited to an unknown schema", async () => {
  const dir = project({ "steroids.contract.json": JSON.stringify({ goal: "g", checks: [{ id: "a", run: "true" }] }) });
  lock(dir, loadContract(dir).fingerprint, 5);
  const file = path.join(dir, "steroids.contract.json");
  // Same semantic checks, unknown future schema: still invalid + hash changed.
  fs.writeFileSync(file, JSON.stringify({ schema: 3, goal: "g", checks: [{ id: "a", run: "true" }] }));
  const stop = await decideStop({ root: dir, input: { session_id: "future-schema" } });
  assert.equal(stop.action, "block");
  assert.equal(stop.verdict, "DONE_TAMPERED");
});

test("D7: inputs validation accepts string/array and rejects wrong shapes", () => {
  assert.equal(normalize({ checks: [{ run: "true", inputs: 5 }] }).ok, false);
  assert.match(normalize({ checks: [{ run: "true", inputs: [1] }] }).errors.join(), /inputs/);
  const ok = normalize({ checks: [{ id: "a", run: "true", inputs: [" src/** ", "src/**", ""] }] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.contract.checks[0].inputs, ["src/**"]);
});

// ── D8: done verify --changed-since <ref> ───────────────────────────────────

const SRC_CMD = `node -e "require('node:fs').appendFileSync('ran.log','src;')"`;
const DOCS_CMD = `node -e "require('node:fs').appendFileSync('ran.log','docs;')"`;
const ALWAYS_CMD = `node -e "require('node:fs').appendFileSync('ran.log','always;')"`;

function contractWith(checks, extra = {}) {
  return JSON.stringify({ schema: 2, goal: "changed-since", checks, ...extra });
}

test("D8: --changed-since runs only checks whose declared inputs changed, conservative for unknown mapping", (t) => {
  const dir = project({
    ".gitignore": "ran.log\n.steroids/\n",
    "src/a.txt": "a1\n",
    "docs/b.md": "b1\n",
    "steroids.contract.json": contractWith([
      { id: "src-check", run: SRC_CMD, inputs: ["src/**"] },
      { id: "docs-check", run: DOCS_CMD, inputs: ["docs/**"] },
      { id: "always-check", run: ALWAYS_CMD },
    ]),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initRepo(dir);

  // Modify one tracked file in src/.
  fs.writeFileSync(path.join(dir, "src", "a.txt"), "a2\n");
  const r1 = cli(dir, "verify", "--changed-since", "HEAD", "--json");
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.partial, true);
  assert.equal(out1.changed_since, "HEAD");
  assert.deepEqual(out1.ran.map((x) => x.id), ["src-check", "always-check"]);
  assert.deepEqual(out1.skipped.map((x) => x.id), ["docs-check"]);
  assert.deepEqual(out1.results.map((x) => x.id), ["src-check", "always-check"]);
  assert.match(out1.ran.find((x) => x.id === "src-check").reason, /changed|inputs/i);
  assert.match(out1.ran.find((x) => x.id === "always-check").reason, /conservative|unknown/i);
  assert.match(out1.skipped.find((x) => x.id === "docs-check").reason, /unchanged/i);
  const ranLog1 = fs.readFileSync(path.join(dir, "ran.log"), "utf8");
  assert.match(ranLog1, /src;/);
  assert.match(ranLog1, /always;/);
  assert.doesNotMatch(ranLog1, /docs;/);

  // Untracked new file under src/ must count as changed.
  fs.rmSync(path.join(dir, "ran.log"), { force: true });
  fs.writeFileSync(path.join(dir, "src", "new.txt"), "new\n");
  const r2 = cli(dir, "verify", "--changed-since", "HEAD", "--json");
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  const out2 = JSON.parse(r2.stdout);
  assert.deepEqual(out2.ran.map((x) => x.id), ["src-check", "always-check"]);
  assert.deepEqual(out2.skipped.map((x) => x.id), ["docs-check"]);

  // Now only docs changed: src-check is skipped, docs-check runs.
  fs.rmSync(path.join(dir, "src", "new.txt"), { force: true });
  assert.equal(git(dir, "checkout", "--", "src/a.txt").status, 0);
  fs.rmSync(path.join(dir, "ran.log"), { force: true });
  fs.writeFileSync(path.join(dir, "docs", "b.md"), "b2\n");
  const r3 = cli(dir, "verify", "--changed-since", "HEAD", "--json");
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  const out3 = JSON.parse(r3.stdout);
  assert.deepEqual(out3.ran.map((x) => x.id), ["docs-check", "always-check"]);
  assert.deepEqual(out3.skipped.map((x) => x.id), ["src-check"]);

  // Input hashes were cached under .steroids/.
  const cachePath = path.join(dir, ".steroids", "input-hashes.json");
  assert.ok(fs.existsSync(cachePath), "input hash cache written under .steroids/");
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  assert.match(cache.checks["docs-check"].digest, /^[0-9a-f]{64}$/);
  assert.match(cache.checks["src-check"].digest, /^[0-9a-f]{64}$/);

  // Committed change (clean working tree): diff vs HEAD~1 still selects docs-check.
  assert.equal(git(dir, "add", "-A").status, 0);
  assert.equal(git(dir, "commit", "-q", "-m", "docs change").status, 0);
  fs.rmSync(path.join(dir, "ran.log"), { force: true });
  const r4 = cli(dir, "verify", "--changed-since", "HEAD~1", "--json");
  assert.equal(r4.status, 0, r4.stdout + r4.stderr);
  const out4 = JSON.parse(r4.stdout);
  assert.deepEqual(out4.ran.map((x) => x.id), ["docs-check", "always-check"]);
  assert.deepEqual(out4.skipped.map((x) => x.id), ["src-check"]);
});

test("D8: changed-since records a partial verdict, never overwrites latest.json, hook still runs full contract", async (t) => {
  const dir = project({
    ".gitignore": "ran.log\n.steroids/\n",
    "src/a.txt": "a1\n",
    "docs/b.md": "b1\n",
    "steroids.contract.json": contractWith([
      { id: "good", run: SRC_CMD, inputs: ["src/**"] },
      { id: "bad", run: "exit 1", inputs: ["docs/**"] },
    ]),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initRepo(dir);
  fs.writeFileSync(path.join(dir, "src", "a.txt"), "a2\n");

  // Full verify runs BOTH checks and writes latest.json.
  const full = cli(dir, "verify", "--json");
  assert.equal(full.status, 1, full.stdout + full.stderr);
  const fullOut = JSON.parse(full.stdout);
  assert.equal(fullOut.verdict, "DONE_FAIL");
  assert.deepEqual(fullOut.results.map((x) => x.id), ["good", "bad"]);
  const latestPath = path.join(dir, ".steroids", "evidence", "latest.json");
  const latestBefore = fs.readFileSync(latestPath, "utf8");
  assert.match(latestBefore, /DONE_FAIL/);

  // Changed-since: only good runs and passes; skipped bad is NOT run; partial.
  const part = cli(dir, "verify", "--changed-since", "HEAD", "--json");
  assert.equal(part.status, 0, part.stdout + part.stderr);
  const partOut = JSON.parse(part.stdout);
  assert.equal(partOut.partial, true);
  assert.equal(partOut.verdict, "DONE_PASS");
  assert.equal(partOut.partial_verdict, "PARTIAL_DONE_PASS");
  assert.deepEqual(partOut.ran.map((x) => x.id), ["good"]);
  assert.deepEqual(partOut.skipped.map((x) => x.id), ["bad"]);
  assert.deepEqual(partOut.results.map((x) => x.id), ["good"]);
  assert.equal(fs.readFileSync(latestPath, "utf8"), latestBefore, "changed-since partial must not overwrite latest.json");
  const ledger = fs.readFileSync(path.join(dir, ".steroids", "ledger.jsonl"), "utf8");
  assert.match(ledger, /"kind":"verify-partial"/);
  assert.match(ledger, /PARTIAL_DONE_PASS/);
  assert.match(ledger, /"changed_since":"HEAD"/);

  // The Stop hook ignores partial runs and re-runs the FULL contract: bad still fails.
  const stop = await decideStop({ root: dir, input: { session_id: "d8-hook" } });
  assert.equal(stop.action, "block", "partial pass must not satisfy the Stop hook");
  assert.equal(stop.verdict, "DONE_FAIL");
  const latestAfterHook = JSON.parse(fs.readFileSync(latestPath, "utf8"));
  assert.equal(latestAfterHook.verdict, "DONE_FAIL");
  assert.deepEqual(latestAfterHook.results.map((x) => x.id), ["good", "bad"], "hook ran the full contract, not the subset");

  // Human output for changed-since names RAN/SKIPPED and the partial verdict.
  const human = cli(dir, "verify", "--changed-since", "HEAD");
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /RAN \(1\)/);
  assert.match(human.stdout, /SKIPPED \(1\)/);
  assert.match(human.stdout, /PARTIAL_DONE_PASS/);
});

test("D8: checks without declared inputs all run conservatively under --changed-since", (t) => {
  const dir = project({
    ".gitignore": ".steroids/\n",
    "a.txt": "a\n",
    "steroids.contract.json": contractWith([{ id: "one", run: "true" }, { id: "two", run: "true" }]),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initRepo(dir);
  const r = cli(dir, "verify", "--changed-since", "HEAD", "--json");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.ran.map((x) => x.id), ["one", "two"]);
  assert.deepEqual(out.skipped, []);
  assert.ok(out.ran.every((x) => /conservative|unknown/i.test(x.reason)));
  assert.equal(fs.existsSync(path.join(dir, ".steroids", "evidence", "latest.json")), false, "partial-style run never writes latest.json");
});

test("D8: git missing, non-repo, unknown ref and missing ref are clear errors, never a silent pass", (t) => {
  const dir = project({
    ".gitignore": ".steroids/\n",
    "a.txt": "a\n",
    "steroids.contract.json": contractWith([{ id: "one", run: "true", inputs: ["a.txt"] }]),
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initRepo(dir);

  // No git on PATH -> explicit error, exit 2, no verdict.
  const noGit = cliEnv(dir, { PATH: "/nonexistent-steroids-path" }, "verify", "--changed-since", "HEAD", "--json");
  assert.equal(noGit.status, 2, noGit.stdout + noGit.stderr);
  assert.match(noGit.stderr, /git is not available/i);
  assert.doesNotMatch(noGit.stdout, /DONE_PASS/);
  assert.equal(fs.existsSync(path.join(dir, ".steroids", "evidence", "latest.json")), false);

  // Unknown ref -> explicit error, exit 2.
  const badRef = cli(dir, "verify", "--changed-since", "refs/heads/does-not-exist", "--json");
  assert.equal(badRef.status, 2, badRef.stdout + badRef.stderr);
  assert.match(badRef.stderr, /unknown git ref/i);
  assert.doesNotMatch(badRef.stdout, /DONE_PASS/);
  assert.equal(fs.existsSync(path.join(dir, ".steroids", "evidence", "latest.json")), false);

  // Missing ref value -> usage error, exit 2.
  const noRef = cli(dir, "verify", "--changed-since", "--json");
  assert.equal(noRef.status, 2, noRef.stdout + noRef.stderr);
  assert.match(noRef.stderr, /requires a git ref/i);
  assert.doesNotMatch(noRef.stdout, /DONE_PASS/);

  // Not a git repository -> explicit error, exit 2.
  const plain = project({
    "steroids.contract.json": contractWith([{ id: "one", run: "true", inputs: ["a.txt"] }]),
    "a.txt": "a\n",
  });
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  const notRepo = cli(plain, "verify", "--changed-since", "HEAD", "--json");
  assert.equal(notRepo.status, 2, notRepo.stdout + notRepo.stderr);
  assert.match(notRepo.stderr, /not a git repository/i);
  assert.doesNotMatch(notRepo.stdout, /DONE_PASS/);
  assert.equal(fs.existsSync(path.join(plain, ".steroids", "evidence", "latest.json")), false);
});
