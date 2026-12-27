// packaging.test.mjs — P4 (.steroids/ gitignore guard) plus static packaging
// checks for R4 (CI done verify + evidence pack PR comment/artifact), R9
// (prepublishOnly + tag release workflow), R10 (Dockerfile + compose),
// P1 (Windows CI), P2 (Node 22/24 matrix) and the release docs.
// Zero dependencies; temp-git fixtures and file reads only (no network,
// Docker, or npm publish).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = path.join(ROOT, "harness/core/gitignore-guard.mjs");
const {
  STATE_DIR,
  STATE_GITIGNORE_ENTRY,
  gitignoreCoversStateDir,
  checkStateDirGuard,
  formatStateDirWarning,
} = await import("../harness/core/gitignore-guard.mjs");

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function git(dir, args, { allowFail = false } = {}) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 30000 });
  if (!allowFail) assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r;
}

function commitAll(dir, message) {
  git(dir, ["add", "-A"]);
  git(dir, [
    "-c", "user.name=Packaging Test",
    "-c", "user.email=packaging@example.com",
    "commit", "-qm", message,
  ]);
}

const runGuard = (args) => spawnSync(process.execPath, [GUARD, ...args], { encoding: "utf8", timeout: 30000 });

// ─── P4: .steroids/ gitignore guard ─────────────────────────────────────────

test("gitignoreCoversStateDir: directory-level patterns cover .steroids; file-only and negation do not", () => {
  assert.equal(STATE_DIR, ".steroids");
  assert.equal(STATE_GITIGNORE_ENTRY, ".steroids/");
  for (const pattern of [".steroids", ".steroids/", "/.steroids/", ".steroids/**", ".steroids/*"]) {
    assert.equal(gitignoreCoversStateDir(`${pattern}\n`), true, pattern);
    assert.equal(gitignoreCoversStateDir(`node_modules/\n${pattern}\n`), true, `${pattern} after another rule`);
  }
  assert.equal(gitignoreCoversStateDir("# .steroids/\nnode_modules/\n"), false);
  assert.equal(gitignoreCoversStateDir("*.log\n"), false);
  assert.equal(gitignoreCoversStateDir(".steroids/ledger.jsonl\n"), false, "a file-only rule does not ignore the directory");
  assert.equal(gitignoreCoversStateDir(".steroids/\n!.steroids/\n"), false, "a later negation wins");
  assert.equal(gitignoreCoversStateDir(""), false);
});

test("checkStateDirGuard: non-git projects stay quiet when unused, warn when state is present and unignored", (t) => {
  const unused = tempDir("steroids-guard-unused-");
  t.after(() => fs.rmSync(unused, { recursive: true, force: true }));
  const clean = checkStateDirGuard(unused);
  assert.equal(clean.ok, true);
  assert.equal(clean.code, "OK");
  assert.equal(clean.warning, null);
  assert.equal(clean.isGitRepo, false);
  assert.equal(clean.ignored, false);
  assert.equal(formatStateDirWarning(clean), null);

  const ignored = tempDir("steroids-guard-ignored-");
  t.after(() => fs.rmSync(ignored, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ignored, ".gitignore"), "node_modules/\n.steroids/\n");
  fs.mkdirSync(path.join(ignored, ".steroids"), { recursive: true });
  fs.writeFileSync(path.join(ignored, ".steroids/ledger.jsonl"), "{}\n");
  const ok = checkStateDirGuard(ignored);
  assert.equal(ok.ok, true, ok.warning ?? "");
  assert.equal(ok.code, "OK");
  assert.equal(ok.ignored, true);
  assert.equal(ok.stateExists, true);
  assert.equal(ok.ignoreSource, "gitignore-file");

  const leaked = tempDir("steroids-guard-leaked-");
  t.after(() => fs.rmSync(leaked, { recursive: true, force: true }));
  fs.mkdirSync(path.join(leaked, ".steroids"), { recursive: true });
  fs.writeFileSync(path.join(leaked, ".steroids/ledger.jsonl"), "{}\n");
  const warn = checkStateDirGuard(leaked);
  assert.equal(warn.ok, false);
  assert.equal(warn.code, "STATE_NOT_IGNORED");
  assert.equal(warn.stateExists, true);
  assert.equal(warn.ignored, false);
  assert.ok(warn.warning.includes(".steroids/"), "warning names the state dir");
  assert.ok(warn.warning.includes("must stay local"), "warning says state must stay local");
  assert.match(warn.warning, /Fix: add "\.steroids\/" to \.gitignore/);
  assert.equal(warn.suggestion, ".steroids/");
  assert.match(formatStateDirWarning(warn), /^gitignore guard: .*\.steroids\//);

  const fileOnly = tempDir("steroids-guard-fileonly-");
  t.after(() => fs.rmSync(fileOnly, { recursive: true, force: true }));
  fs.writeFileSync(path.join(fileOnly, ".gitignore"), ".steroids/ledger.jsonl\n");
  fs.mkdirSync(path.join(fileOnly, ".steroids"), { recursive: true });
  const fileOnlyResult = checkStateDirGuard(fileOnly);
  assert.equal(fileOnlyResult.ok, false);
  assert.equal(fileOnlyResult.code, "STATE_NOT_IGNORED");
});

test("checkStateDirGuard: temp git repo clean when .steroids/ is ignored, warns when state is committed", (t) => {
  const dir = tempDir("steroids-guard-git-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-q"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n.steroids/\n");
  commitAll(dir, "chore: initial fixture");

  const fresh = checkStateDirGuard(dir);
  assert.equal(fresh.isGitRepo, true);
  assert.equal(fresh.ok, true, fresh.warning ?? "");
  assert.equal(fresh.ignored, true);
  assert.equal(fresh.ignoreSource, "git");
  assert.equal(fresh.stateExists, false);

  fs.mkdirSync(path.join(dir, ".steroids"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".steroids/ledger.jsonl"), '{"kind":"verify"}\n');
  const local = checkStateDirGuard(dir);
  assert.equal(local.ok, true, "untracked, ignored state stays local and is fine");
  assert.equal(local.ignored, true);
  assert.equal(local.stateExists, true);

  git(dir, ["add", "-f", ".steroids/ledger.jsonl"]);
  git(dir, [
    "-c", "user.name=Packaging Test",
    "-c", "user.email=packaging@example.com",
    "commit", "-qm", "accident: commit harness state",
  ]);
  const committed = checkStateDirGuard(dir);
  assert.equal(committed.isGitRepo, true);
  assert.equal(committed.ok, false);
  assert.equal(committed.code, "STATE_TRACKED");
  assert.deepEqual(committed.tracked, [".steroids/ledger.jsonl"]);
  assert.ok(committed.warning.includes("state directory .steroids/ has 1 tracked file(s)"));
  assert.ok(committed.warning.includes("must stay local"));
  assert.ok(committed.warning.includes("git rm --cached -r .steroids"));
  assert.ok(committed.warning.includes('.steroids/'));
  assert.equal(committed.suggestion, ".steroids/");
});

test("checkStateDirGuard: temp git repo with state present but no ignore rule warns STATE_NOT_IGNORED", (t) => {
  const dir = tempDir("steroids-guard-git-leak-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-q"]);
  fs.writeFileSync(path.join(dir, "README.md"), "fixture\n");
  commitAll(dir, "chore: initial fixture");
  fs.mkdirSync(path.join(dir, ".steroids"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".steroids/ledger.jsonl"), '{"kind":"verify"}\n');

  const result = checkStateDirGuard(dir);
  assert.equal(result.isGitRepo, true);
  assert.equal(result.ok, false);
  assert.equal(result.code, "STATE_NOT_IGNORED");
  assert.equal(result.ignored, false);
  assert.equal(result.ignoreSource, "git");
  assert.deepEqual(result.tracked, []);
  assert.ok(result.warning.includes("must stay local"));
  assert.equal(result.suggestion, ".steroids/");
});

test("gitignore-guard CLI: exits 1 with JSON warning for tracked state, exits 0 on clean and on this repo", (t) => {
  const dir = tempDir("steroids-guard-cli-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-q"]);
  fs.mkdirSync(path.join(dir, ".steroids"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".steroids/ledger.jsonl"), "{}\n");

  const warn = runGuard(["--root", dir, "--json"]);
  assert.equal(warn.status, 1, warn.stderr);
  const parsed = JSON.parse(warn.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, "STATE_NOT_IGNORED");
  assert.ok(parsed.warning.includes("must stay local"));

  fs.writeFileSync(path.join(dir, ".gitignore"), ".steroids/\n");
  const clean = runGuard(["--root", dir, "--json"]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).ok, true);

  const repo = runGuard(["--root", ROOT, "--json"]);
  assert.equal(repo.status, 0, repo.stdout + repo.stderr);
  assert.equal(JSON.parse(repo.stdout).ok, true);
  assert.equal(read(".gitignore").split("\n").includes(".steroids/"), true);
});

// ─── Static packaging: CI (R4, P1, P2), release (R9), Docker (R10) ──────────

test("R4/P1/P2: harness.yml runs done verify + evidence pack with PR comment, artifact, Windows job and Node 22/24 matrix", () => {
  const ci = read(".github/workflows/harness.yml");
  assert.match(ci, /pull_request:/);
  assert.match(ci, /push:/);
  assert.match(ci, /branches:\s*\[main\]/);
  assert.match(ci, /node-version:\s*\[22,\s*24\]/, "Node 22 and 24 matrix");
  assert.match(ci, /npx oxlint --deny-warnings/);
  assert.match(ci, /npm run test:all/);
  assert.match(ci, /runs-on:\s*windows-latest/, "P1: Windows runner");
  assert.match(ci, /node harness\/run\.mjs done install --dry-run/);
  assert.match(ci, /evals\/hook-adapters\.test\.mjs/);
  assert.match(ci, /evals\/packaging\.test\.mjs/);
  assert.match(ci, /node harness\/core\/gitignore-guard\.mjs/, "state-dir guard runs in CI");
  assert.match(ci, /node harness\/run\.mjs done verify --json/, "R4: done verify in CI");
  assert.match(ci, /node harness\/run\.mjs evidence pack --json/, "R4: evidence pack manifest");
  assert.match(ci, /actions\/upload-artifact@v4/, "R4: evidence artifact uploaded");
  assert.match(ci, /gh pr comment "\$PR_NUMBER" --body-file evidence-comment\.md/, "R4: PR comment");
  assert.match(ci, /pull-requests:\s*write/);
  assert.match(ci, /if:\s*always\(\)/, "evidence steps still run after a failed verify");
  assert.match(ci, /done-verify\.json/);
  assert.match(ci, /evidence-pack\.json/);
  assert.match(ci, /evidence-bundle\.json/);
  assert.match(ci, /evidence-bundle\.\*/);
  assert.match(ci, /evidence-comment\.md/);
});

test("R9: prepublishOnly runs npm run ci; release workflow triggers on v* tags, checks versions, generates changelog, publishes and creates a GitHub release", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts.prepublishOnly, "npm run ci");
  assert.match(pkg.scripts.ci, /npm run lint && npm run test:all/);
  assert.match(pkg.scripts["test:all"], /npm run test:packaging/);
  assert.equal(pkg.scripts.changelog, "node scripts/changelog-gen.mjs");
  assert.equal(pkg.scripts["changelog:check"], "node scripts/changelog-gen.mjs --check-version");
  assert.equal(pkg.scripts["bench:verify"], "node scripts/bench-verify.mjs");
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, "zero runtime dependencies");
  assert.match(pkg.engines.node, />=22/);

  const release = read(".github/workflows/release.yml");
  assert.match(release, /tags:\s*\n\s*-\s*['"]?v\*['"]?/, "triggered by v* tags");
  assert.doesNotMatch(release, /branches:/, "release workflow only runs from tags");
  assert.match(release, /fetch-depth:\s*0/, "full history for commits since the previous tag");
  assert.match(release, /node scripts\/changelog-gen\.mjs --check-version --tag "\$\{GITHUB_REF_NAME\}"/);
  assert.match(release, /node scripts\/changelog-gen\.mjs --tag "\$\{GITHUB_REF_NAME\}"/);
  assert.match(release, /--out release-notes\.md --changelog CHANGELOG\.md/);
  assert.match(release, /npm publish --access public/);
  assert.match(release, /NODE_AUTH_TOKEN:\s*\$\{\{\s*secrets\.NPM_TOKEN\s*\}\}/);
  assert.match(release, /gh release create "\$\{GITHUB_REF_NAME\}"[\s\S]*--notes-file release-notes\.md/);
  assert.match(release, /contents:\s*write/);
});

test("R10: Dockerfile preinstalls the harness, Playwright Chromium and laya-local-gateway; compose mirrors the upstream laya pattern", () => {
  const dockerfile = read("Dockerfile");
  assert.match(dockerfile, /^FROM node:\$\{NODE_VERSION\}-bookworm-slim$/m);
  assert.match(dockerfile, /ARG NODE_VERSION=22/);
  assert.match(dockerfile, /ARG PLAYWRIGHT_VERSION=/);
  assert.match(dockerfile, /git python3 python3-pil/, "git and Python/Pillow for image evidence");
  assert.match(dockerfile, /npm install .*playwright@\$\{PLAYWRIGHT_VERSION\}/);
  assert.match(dockerfile, /playwright install --with-deps chromium/);
  assert.match(dockerfile, /PLAYWRIGHT_BROWSERS_PATH=\/opt\/playwright-browsers/);
  assert.match(dockerfile, /NODE_PATH=\/opt\/steroids\/node_modules/);
  assert.match(dockerfile, /WORKDIR \/opt\/steroids/);
  assert.match(dockerfile, /COPY \. \./);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /EXPOSE 8767/);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/health/);
  assert.match(dockerfile, /ENTRYPOINT \["node"\]/);
  // laya-local-gateway.mjs is copied in via COPY . . and stays the service
  // entrypoint through compose; the harness run.mjs is the image's default.
  assert.ok(fs.existsSync(path.join(ROOT, "laya-local-gateway.mjs")));

  const compose = read("docker-compose.yml");
  assert.match(compose, /^services:$/m);
  assert.match(compose, /^  laya-gateway:$/m);
  assert.match(compose, /^  harness:$/m);
  assert.match(compose, /context:\s*\./);
  assert.match(compose, /NODE_VERSION:\s*"\$\{NODE_VERSION:-22\}"/);
  assert.match(compose, /PLAYWRIGHT_VERSION:\s*"\$\{PLAYWRIGHT_VERSION:-[\d.]+\}"/);
  assert.match(compose, /init:\s*true/);
  assert.match(compose, /LAYA_GATEWAY_PORT:\s*"\$\{LAYA_GATEWAY_PORT:-8767\}"/);
  assert.match(compose, /\$\{LAYA_GATEWAY_PORT:-8767\}:\$\{LAYA_GATEWAY_PORT:-8767\}/);
  assert.match(compose, /command:\s*\["laya-local-gateway\.mjs"\]/);
  assert.match(compose, /healthcheck:[\s\S]*\/health/);
  assert.match(compose, /harness-home:\/home\/node\/\.steroids/);
  assert.match(compose, /^volumes:\n  harness-home:/m);
  assert.match(compose, /command:\s*\["\/opt\/steroids\/harness\/run\.mjs", "status"\]/);
  assert.match(compose, /\.:\/work/);

  const dockerignore = read(".dockerignore").split(/\r?\n/).map((l) => l.trim());
  for (const entry of [".git", "node_modules", ".steroids"]) {
    assert.ok(dockerignore.includes(entry), `.dockerignore excludes ${entry}`);
  }
});

test("release docs describe version agreement, tag workflow, Docker and the state-dir guard", () => {
  const doc = read("docs/release.md");
  assert.match(doc, /# Releasing steroids-ai-harness/);
  assert.match(doc, /scripts\/changelog-gen\.mjs --check-version/);
  assert.match(doc, /prepublishOnly/);
  assert.match(doc, /npm run ci/);
  assert.match(doc, /npm publish/);
  assert.match(doc, /gh release create/);
  assert.match(doc, /conventional commits/i);
  assert.match(doc, /harness\/core\/gitignore-guard\.mjs/);
  assert.match(doc, /BENCHMARKS\.md/);
  assert.match(doc, /docker compose up laya-gateway/);
  assert.doesNotMatch(doc, /\/Users\//);
});
