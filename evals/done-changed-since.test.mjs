// done-changed-since.test.mjs — ROADMAP D8: `done verify --changed-since <ref>`.
// Only checks whose INPUTS changed re-run. verifyContract hashes each check's
// spec + the contents of its declared/inferred input files, stores passing
// results in .steroids/verify-cache.json, and — with a git ref — re-runs just
// the checks touched by `git diff --name-only <ref>` (+ untracked files).
// Everything here is real: real git repos, real files, real verifyContract runs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

process.env.STEROIDS_DISABLE_BROWSER = "1"; // D8 checks are command/file only; hermeticity

const { verifyContract, verifyChangedSince, changedFilesSince, checkInputs, inputSpecsForCheck } =
  await import("../harness/done/verify.mjs");
const { normalize } = await import("../harness/done/contract.mjs");

const git = (dir, ...args) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
const dirs = [];
const tmpProject = (files, contract) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-changed-"));
  dirs.push(dir);
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), body);
  }
  if (contract) fs.writeFileSync(path.join(dir, "steroids.contract.json"), JSON.stringify(contract, null, 2));
  fs.writeFileSync(path.join(dir, ".gitignore"), ".steroids/\n"); // harness state never counts as a "change"
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-qm", "init").status, 0);
  return dir;
};
test.after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } } });

const OK_CMD = "node -e \"process.exit(0)\"";
const CONTRACT = {
  goal: "g",
  checks: [
    { id: "f", type: "file", path: "input.txt" },          // inputs inferred from type
    { id: "cmd", run: OK_CMD, inputs: ["input.txt"] },     // explicit inputs
    { id: "free", run: OK_CMD },                           // no inputs at all
    { id: "bad", run: "exit 1" },                          // always fails: never cached as pass
  ],
};

test("changedFilesSince: tracked modifications + untracked files, POSIX paths; null on bad ref", () => {
  const dir = tmpProject({ "x.txt": "1" }, null);
  assert.deepEqual(changedFilesSince(dir, "HEAD"), [], "a clean tree changes nothing");
  fs.writeFileSync(path.join(dir, "x.txt"), "2");
  fs.writeFileSync(path.join(dir, "new.txt"), "untracked");
  assert.deepEqual(changedFilesSince(dir, "HEAD"), ["new.txt", "x.txt"], "modified + untracked, sorted");
  assert.equal(changedFilesSince(dir, "no-such-ref-xyz"), null, "an unknown ref degrades to a full run, never a silent skip");
  assert.equal(changedFilesSince(dir, ""), null);
  assert.equal(changedFilesSince(dir, "--force"), null, "a flag-looking ref is not a ref");
  const norepo = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-norepo-"));
  dirs.push(norepo);
  assert.equal(changedFilesSince(norepo, "HEAD"), null, "not a git repo: full run");
});

test("checkInputs / inputSpecsForCheck: type-inferred + explicit + glob inputs, content-hash stability", () => {
  const dir = tmpProject({ "src/a.ts": "a", "src/b.ts": "b", "src/c.txt": "c" }, null);
  assert.deepEqual(inputSpecsForCheck({ type: "file", path: "src/a.ts" }), ["src/a.ts"]);
  assert.deepEqual(inputSpecsForCheck({ type: "visual", baseline: "ev/b.png", current: "ev/c.png", auth: { storage_state: "auth.json" } }),
    ["ev/b.png", "ev/c.png", "auth.json"]);
  assert.deepEqual(inputSpecsForCheck({ type: "web", url: "http://x", auth: { storage_state: "auth.json" } }), ["auth.json"]);
  assert.deepEqual(inputSpecsForCheck({ run: "x", inputs: ["a", "a", "b"] }), ["a", "b"], "deduped");

  const globbed = checkInputs({ id: "g", run: "x", inputs: ["src/**/*.ts"] }, dir);
  assert.deepEqual(globbed.files, ["src/a.ts", "src/b.ts"], "** glob expands to matching files only");
  const before = checkInputs({ id: "s", type: "file", path: "src/a.ts" }, dir);
  assert.equal(checkInputs({ id: "s", type: "file", path: "src/a.ts" }, dir).inputHash, before.inputHash, "stable while untouched");
  fs.writeFileSync(path.join(dir, "src/a.ts"), "changed");
  assert.notEqual(checkInputs({ id: "s", type: "file", path: "src/a.ts" }, dir).inputHash, before.inputHash, "content change flips the hash");
  assert.equal(checkInputs({ id: "s", type: "file", path: "gone.txt" }, dir).files.includes("gone.txt"), true,
    "a missing input is still tracked (as missing) so its appearance re-runs the check");
});

test("--changed-since: cached passes are skipped, the failing check always re-runs", async () => {
  const dir = tmpProject({ "input.txt": "v1", "other.txt": "keep" }, CONTRACT);
  const full = await verifyContract(normalize(CONTRACT).contract, dir);
  assert.equal(full.verdict, "DONE_FAIL", "bad fails the full run");
  assert.ok(fs.existsSync(path.join(dir, ".steroids", "verify-cache.json")), "cache lives in .steroids/");

  // clean tree vs HEAD: nothing changed → every passing check is a cached pass
  const clean = await verifyChangedSince(normalize(CONTRACT).contract, dir, "HEAD");
  assert.equal(clean.verdict, "DONE_FAIL", "the failing check still decides the verdict");
  const byId = Object.fromEntries(clean.results.map((r) => [r.id, r]));
  assert.equal(byId.f.cached, true);
  assert.equal(byId.cmd.cached, true);
  assert.equal(byId.free.cached, true);
  assert.equal(byId.bad.cached, undefined, "a failing check is never a cached pass");
  assert.equal(byId.bad.status, "fail");
  assert.match(byId.f.cached ? byId.f.detail : "", /cached pass/);

  // an UNRELATED tracked change: input-bearing checks stay cached; the
  // no-inputs check cannot prove it is unaffected, so it re-runs.
  fs.writeFileSync(path.join(dir, "other.txt"), "changed");
  const unrelated = await verifyChangedSince(normalize(CONTRACT).contract, dir, "HEAD");
  const u = Object.fromEntries(unrelated.results.map((r) => [r.id, r]));
  assert.equal(u.f.cached, true, "input.txt untouched → still a cached pass");
  assert.equal(u.cmd.cached, true);
  assert.equal(u.free.cached, undefined, "no declared inputs → any change re-runs it");

  // the declared input changed → its check re-runs (and still passes: file exists)
  fs.writeFileSync(path.join(dir, "input.txt"), "v2");
  const touched = await verifyChangedSince(normalize(CONTRACT).contract, dir, "HEAD");
  const t = Object.fromEntries(touched.results.map((r) => [r.id, r]));
  assert.equal(t.f.cached, undefined, "input.txt changed → re-ran");
  assert.equal(t.f.status, "pass");
  assert.equal(t.cmd.cached, undefined);

  // delete the input: the file check must FAIL, not ride the cache
  fs.rmSync(path.join(dir, "input.txt"));
  const deleted = await verifyChangedSince(normalize(CONTRACT).contract, dir, "HEAD");
  const d = Object.fromEntries(deleted.results.map((r) => [r.id, r]));
  assert.equal(d.f.cached, undefined);
  assert.equal(d.f.status, "fail", "a deleted input re-runs the check and fails it");
  assert.match(d.f.detail, /does not exist/);

  // restore: the previous fail entry is not a pass, so it re-runs and passes again
  // (input.txt still differs from HEAD, so every input-bearing check re-runs)
  fs.writeFileSync(path.join(dir, "input.txt"), "v2");
  const restored = await verifyChangedSince(normalize(CONTRACT).contract, dir, "HEAD");
  const r = Object.fromEntries(restored.results.map((x) => [x.id, x]));
  assert.equal(r.f.cached, undefined);
  assert.equal(r.f.status, "pass");
  assert.equal(r.cmd.cached, undefined, "input.txt still differs from HEAD → re-runs");
  assert.equal(r.cmd.status, "pass");
  // commit the new state: now the tree is clean and the fresh passes are cached
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-qm", "v2").status, 0);
  const settled = await verifyChangedSince(normalize(CONTRACT).contract, dir, "HEAD");
  const s = Object.fromEntries(settled.results.map((x) => [x.id, x]));
  assert.equal(s.f.cached, true, "once inputs settle, the re-run pass is cached again");
  assert.equal(s.cmd.cached, true);
});

test("--changed-since: an all-pass contract goes DONE_PASS entirely from cache", async () => {
  const dir = tmpProject({ "input.txt": "v1" }, { goal: "g", checks: [{ id: "f", type: "file", path: "input.txt" }] });
  const first = await verifyContract(normalize({ goal: "g", checks: [{ id: "f", type: "file", path: "input.txt" }] }).contract, dir);
  assert.equal(first.verdict, "DONE_PASS");
  const cached = await verifyChangedSince(normalize({ goal: "g", checks: [{ id: "f", type: "file", path: "input.txt" }] }).contract, dir, "HEAD");
  assert.equal(cached.verdict, "DONE_PASS");
  assert.equal(cached.results[0].cached, true);
  assert.equal(cached.results[0].status, "pass");
  assert.equal(cached.results[0].ms, 0, "a skipped check does no work (result ms is exactly 0)");
  assert.equal(first.results[0].cached, undefined, "the first run really executed");
});

test("--changed-since: a changed check SPEC invalidates its cache entry even with no file changes", async () => {
  const dir = tmpProject({ "input.txt": "v1" }, CONTRACT);
  await verifyContract(normalize(CONTRACT).contract, dir);
  const spec = normalize(CONTRACT).contract;
  const mutated = { ...spec, checks: spec.checks.map((c) => (c.id === "cmd" ? { ...c, run: "exit 1" } : c)) };
  const rep = await verifyChangedSince(mutated, dir, "HEAD");
  const cmd = rep.results.find((r) => r.id === "cmd");
  assert.equal(cmd.cached, undefined, "the spec hash changed → it must run, whatever the files say");
  assert.equal(cmd.status, "fail");
});

test("--changed-since with a bad ref or no repo: honest full run, nothing cached", async () => {
  const dir = tmpProject({ "input.txt": "v1" }, CONTRACT);
  await verifyContract(normalize(CONTRACT).contract, dir); // seeds the cache
  const rep = await verifyChangedSince(normalize(CONTRACT).contract, dir, "no-such-ref-xyz");
  assert.equal(rep.results.every((r) => !r.cached), true, "an unverifiable ref must never produce cached verdicts");
  assert.equal(rep.verdict, "DONE_FAIL");
  const norepo = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-changed-norepo-"));
  dirs.push(norepo);
  fs.writeFileSync(path.join(norepo, "steroids.contract.json"), JSON.stringify(CONTRACT));
  const nr = await verifyChangedSince(normalize(CONTRACT).contract, norepo, "HEAD");
  assert.equal(nr.results.every((r) => !r.cached), true, "outside git: full run");
});

test("normalize: a check's `inputs` field is preserved for D8 hashing", () => {
  const n = normalize({ checks: [{ id: "c", run: "x", inputs: ["src/**", "package.json"] }] });
  assert.equal(n.ok, true);
  assert.deepEqual(n.contract.checks[0].inputs, ["src/**", "package.json"]);
});