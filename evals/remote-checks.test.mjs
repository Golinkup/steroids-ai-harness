// remote-checks.test.mjs — R6: cross-repo contracts gate on another checkout's verify.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  REMOTE_DEFAULT_TIMEOUT_S,
  isRemoteUrl,
  normalizeRemoteChecks,
  remoteCacheDir,
  resolveRemoteRepo,
  defaultClone,
  runRemoteCheck,
  runRemoteChecks,
  renderRemoteChecks,
} from "../harness/core/remote-checks.mjs";

const tmpDir = (t, prefix = "steroids-remote-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function makeCheckout(dir, files = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  return dir;
}

test("normalizeRemoteChecks validates entries and derives defaults", () => {
  assert.deepEqual(normalizeRemoteChecks(undefined), { ok: true, errors: [], entries: [] });
  assert.deepEqual(normalizeRemoteChecks(null), { ok: true, errors: [], entries: [] });
  assert.equal(normalizeRemoteChecks({ repo: "x", run: "y" }).ok, false);

  const norm = normalizeRemoteChecks([
    { repo: " ../other ", run: " node --test " },
    { id: "api", repo: "https://example.invalid/api.git", run: "npm test", cwd: "packages/api", timeout_s: 12 },
  ]);
  assert.equal(norm.ok, true, norm.errors.join("; "));
  assert.equal(norm.entries.length, 2);
  assert.deepEqual(norm.entries[0], { id: "remote-1", repo: "../other", run: "node --test", timeout_s: REMOTE_DEFAULT_TIMEOUT_S });
  assert.deepEqual(norm.entries[1], {
    id: "api",
    repo: "https://example.invalid/api.git",
    run: "npm test",
    cwd: "packages/api",
    timeout_s: 12,
  });

  const bad = normalizeRemoteChecks([
    { id: "dup", repo: "", run: "x" },
    { id: "dup", repo: "a", run: "" },
    { repo: "b", run: "y", timeout_s: 0 },
    { repo: "c", run: "z", timeout_s: 99999 },
    { repo: "d", run: "w", cwd: "  " },
    "not-an-object",
  ]);
  assert.equal(bad.ok, false);
  const joined = bad.errors.join("\n");
  assert.match(joined, /`repo` must be a non-empty string/);
  assert.match(joined, /`run` must be a non-empty string/);
  assert.match(joined, /duplicate id "dup"/);
  assert.match(joined, /`timeout_s` must be a number/);
  assert.match(joined, /`cwd` must be a non-empty string/);
  assert.match(joined, /remote_checks\[5\] must be an object/);
  assert.equal(bad.entries.length, 3, "entries with invalid optional fields are reported but never used while ok=false");
});

test("remote repo resolution: local paths, file URLs, URL cache keys, and clone failure", (t) => {
  const tmp = tmpDir(t);
  const root = path.join(tmp, "root");
  const checkout = makeCheckout(path.join(tmp, "checkout"));
  fs.mkdirSync(root, { recursive: true });

  assert.equal(isRemoteUrl("../local/path"), false);
  assert.equal(isRemoteUrl("/abs/path"), false);
  assert.equal(isRemoteUrl("https://example.invalid/repo.git"), true);
  assert.equal(isRemoteUrl("git@example.invalid:org/repo.git"), true);
  assert.equal(isRemoteUrl("file:///tmp/repo"), true);

  const local = resolveRemoteRepo({ repo: "../checkout" }, { root });
  assert.equal(local.ok, true);
  assert.equal(local.kind, "path");
  assert.equal(local.path, checkout);

  const fileUrl = resolveRemoteRepo({ repo: pathToFileURL(checkout).href }, { root });
  assert.equal(fileUrl.ok, true);
  assert.equal(fileUrl.kind, "file-url");
  assert.equal(fileUrl.path, checkout);

  const cacheDir = path.join(tmp, "cache");
  const url = "https://example.invalid/acme/widget.git";
  const dir = remoteCacheDir(url, { cacheDir });
  assert.equal(path.dirname(dir), cacheDir);
  assert.match(path.basename(dir), /^widget-[0-9a-f]{12}$/);
  assert.equal(remoteCacheDir(url, { cacheDir }), dir, "cache path is deterministic");

  const calls = [];
  const cloned = resolveRemoteRepo({ repo: url }, {
    root,
    cacheDir,
    clone: (repo, target) => {
      calls.push({ repo, target });
      makeCheckout(target, { ".git/HEAD": "ref: refs/heads/main\n" });
      return { ok: true, cloned: true };
    },
  });
  assert.equal(cloned.ok, true);
  assert.equal(cloned.kind, "url");
  assert.equal(cloned.path, dir);
  assert.equal(cloned.cloned, true);
  assert.deepEqual(calls, [{ repo: url, target: dir }]);

  const reused = resolveRemoteRepo({ repo: url }, {
    root,
    cacheDir,
    clone: () => { throw new Error("must not clone when cached"); },
  });
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);
  assert.equal(reused.cloned, false);

  const broken = resolveRemoteRepo({ repo: "https://example.invalid/broken.git" }, {
    root,
    cacheDir,
    clone: () => ({ ok: false, detail: "no network" }),
  });
  assert.equal(broken.ok, false);
  assert.match(broken.detail, /no network/);

  assert.equal(resolveRemoteRepo({ repo: "file://bad host" }, { root }).ok, false);
});

test("runRemoteCheck executes in the other checkout and is fail-closed", (t) => {
  const tmp = tmpDir(t);
  const root = path.join(tmp, "root");
  fs.mkdirSync(root, { recursive: true });
  makeCheckout(path.join(tmp, "other"), {
    "pass.mjs": "console.log('remote ok');\n",
    "fail.mjs": "console.error('boom: assertion failed'); process.exit(2);\n",
    "sub/sub.mjs": "console.log('sub cwd ok');\n",
    "env.mjs": "if (process.env.REMOTE_MARK !== 'yes') process.exit(7); console.log('env ok');\n",
    "slow.mjs": "setTimeout(() => console.log('late'), 5000);\n",
  });

  const pass = runRemoteCheck({ id: "tests", repo: "../other", run: "node pass.mjs" }, root);
  assert.equal(pass.id, "tests");
  assert.equal(pass.type, "remote");
  assert.equal(pass.label, "../other: node pass.mjs");
  assert.equal(pass.status, "pass");
  assert.match(pass.detail, /remote check passed: node pass\.mjs/);
  assert.match(pass.tail, /remote ok/);
  assert.equal(typeof pass.ms, "number");
  assert.equal(pass.remote.exitCode, 0);
  assert.equal(pass.remote.resolvedPath, path.join(tmp, "other"));

  const fail = runRemoteCheck({ repo: "../other", run: "node fail.mjs" }, root);
  assert.equal(fail.id, "remote-1");
  assert.equal(fail.status, "fail");
  assert.match(fail.detail, /exit 2/);
  assert.match(fail.tail, /boom: assertion failed/);
  assert.equal(fail.remote.exitCode, 2);

  const cwdPass = runRemoteCheck({ id: "sub", repo: "../other", cwd: "sub", run: "node sub.mjs" }, root);
  assert.equal(cwdPass.status, "pass");
  assert.match(cwdPass.tail, /sub cwd ok/);
  assert.equal(cwdPass.remote.cwd, path.join(tmp, "other", "sub"));

  const envPass = runRemoteCheck({ id: "env", repo: "../other", run: "node env.mjs" }, root, { env: { REMOTE_MARK: "yes" } });
  assert.equal(envPass.status, "pass");
  const envFailWithoutOpt = runRemoteCheck({ id: "env", repo: "../other", run: "node env.mjs" }, root, { env: { REMOTE_MARK: "no" } });
  assert.equal(envFailWithoutOpt.status, "fail");
  assert.match(envFailWithoutOpt.detail, /exit 7/);

  const timedOut = runRemoteCheck({ id: "slow", repo: "../other", run: "node slow.mjs", timeout_s: 0.15 }, root);
  assert.equal(timedOut.status, "fail");
  assert.match(timedOut.detail, /timed out after 150ms/);

  const missing = runRemoteCheck({ id: "gone", repo: "../does-not-exist", run: "node pass.mjs" }, root);
  assert.equal(missing.status, "fail");
  assert.match(missing.detail, /remote repo not found/);
  assert.match(missing.detail, /does-not-exist/);

  const missingCwd = runRemoteCheck({ id: "nocwd", repo: "../other", cwd: "missing", run: "node pass.mjs" }, root);
  assert.equal(missingCwd.status, "fail");
  assert.match(missingCwd.detail, /remote cwd not found/);

  const invalid = runRemoteCheck({ id: "bad", repo: "", run: "" }, root);
  assert.equal(invalid.status, "fail");
  assert.match(invalid.detail, /invalid remote check/);

  const cloneFail = runRemoteCheck(
    { id: "url", repo: "https://example.invalid/nope.git", run: "node pass.mjs" },
    root,
    { cacheDir: path.join(tmp, "cache"), clone: () => ({ ok: false, detail: "clone refused" }) },
  );
  assert.equal(cloneFail.status, "fail");
  assert.match(cloneFail.detail, /clone refused/);
});

test("runRemoteChecks aggregates results and renderRemoteChecks prints them", (t) => {
  const tmp = tmpDir(t);
  const root = path.join(tmp, "root");
  fs.mkdirSync(root, { recursive: true });
  makeCheckout(path.join(tmp, "remote"), {
    "ok.mjs": "console.log('good line');\n",
    "bad.mjs": "console.log('bad line'); process.exit(3);\n",
  });

  // Simulates a remote checkout whose own verify passes/fails.
  const report = runRemoteChecks([
    { id: "verify-ok", repo: "../remote", run: "node ok.mjs" },
    { id: "verify-bad", repo: "../remote", run: "node bad.mjs" },
    { id: "verify-missing", repo: "../missing", run: "node ok.mjs" },
  ], root);
  assert.equal(report.ok, false);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 2);
  assert.deepEqual(report.results.map((r) => r.status), ["pass", "fail", "fail"]);
  assert.match(report.results[2].detail, /remote repo not found/);

  const allPass = runRemoteChecks([{ repo: "../remote", run: "node ok.mjs" }], root);
  assert.equal(allPass.ok, true);
  assert.equal(allPass.failed, 0);

  const invalid = runRemoteChecks("nope", root);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.results.length, 0);
  assert.match(invalid.errors.join(" "), /must be an array/);

  const text = renderRemoteChecks(report);
  assert.match(text, /PASS verify-ok/);
  assert.match(text, /FAIL verify-bad/);
  assert.match(text, /bad line/);
  assert.match(text, /FAIL verify-missing/);

  const invalidText = renderRemoteChecks(invalid);
  assert.match(invalidText, /INVALID `remote_checks` must be an array/);
});

test("defaultClone clones only into the cache and reports git failures", (t) => {
  const tmp = tmpDir(t);
  const dir = path.join(tmp, "cache", "repo-abc");
  const calls = [];
  const clone = defaultClone("https://example.invalid/repo.git", dir, {
    spawnSync: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(clone.ok, true);
  assert.equal(clone.cloned, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "git");
  assert.deepEqual(calls[0].args.slice(0, 4), ["clone", "--depth", "1", "https://example.invalid/repo.git"]);

  const reused = defaultClone("https://example.invalid/repo.git", dir, {
    spawnSync: () => { throw new Error("should reuse existing checkout"); },
  });
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);

  const otherDir = path.join(tmp, "cache", "broken");
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, "not-git.txt"), "x");
  const notGit = defaultClone("https://example.invalid/broken.git", otherDir, { spawnSync: () => ({ status: 0 }) });
  assert.equal(notGit.ok, false);
  assert.match(notGit.detail, /not a git checkout/);

  const failedDir = path.join(tmp, "cache", "fail");
  const failed = defaultClone("https://example.invalid/fail.git", failedDir, {
    spawnSync: () => ({ status: 128, stdout: "", stderr: "fatal: repository not found" }),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /git clone exited 128/);
  assert.match(failed.detail, /repository not found/);
});
