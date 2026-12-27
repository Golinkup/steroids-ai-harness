// changelog-gen.test.mjs — P5: CHANGELOG sections generated from conventional
// commits at a release tag, plus VERSION/package.json/tag agreement.
// Zero dependencies; temp-git fixtures only (no network, no publish).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "changelog-gen.mjs");
const {
  parseConventionalCommit,
  groupCommits,
  renderReleaseSection,
  insertReleaseIntoChangelog,
  checkVersionAgreement,
} = await import("../scripts/changelog-gen.mjs");

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const git = (dir, args) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
};
const commitAll = (dir, message) => {
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message]);
};
const runScript = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 30000 });

test("parseConventionalCommit: type/scope/breaking/subject and non-conventional fallback", () => {
  assert.deepEqual(parseConventionalCommit({ hash: "abcdef123456", subject: "feat(cli): add release command" }), {
    hash: "abcdef1",
    type: "feat",
    scope: "cli",
    description: "add release command",
    breaking: false,
    breakingNote: null,
    conventional: true,
  });
  const bang = parseConventionalCommit({ hash: "1234567", subject: "fix(api)!: drop v1" });
  assert.equal(bang.type, "fix");
  assert.equal(bang.scope, "api");
  assert.equal(bang.breaking, true);
  assert.equal(bang.description, "drop v1");
  const footer = parseConventionalCommit({
    hash: "7654321",
    subject: "docs: move guides",
    body: "BREAKING CHANGE: release notes moved\n",
  });
  assert.equal(footer.type, "docs");
  assert.equal(footer.breaking, true);
  assert.equal(footer.breakingNote, "release notes moved");
  const plain = parseConventionalCommit({ hash: "9999999", subject: "Merge something" });
  assert.equal(plain.type, "other");
  assert.equal(plain.conventional, false);
  assert.equal(plain.description, "Merge something");
});

test("renderReleaseSection: conventional commits grouped into ordered sections", () => {
  const commits = [
    { hash: "aaaaaaa1", subject: "feat(cli): add release command", body: "" },
    { hash: "bbbbbbb2", subject: "fix: handle missing tag", body: "" },
    { hash: "ccccccc3", subject: "feat(api)!: drop v1 route", body: "" },
    { hash: "ddddddd4", subject: "docs: write release guide", body: "BREAKING CHANGE: docs path moved\n" },
    { hash: "eeeeeee5", subject: "chore: tidy scripts", body: "" },
    { hash: "fffffff6", subject: "plain non conventional subject", body: "" },
  ];
  const section = renderReleaseSection({ tag: "0.2.0", date: "2026-12-24", commits });
  assert.match(section, /^## v0\.2\.0 — 2026-12-24\n/);
  assert.ok(section.includes("### Features"));
  assert.ok(section.includes("### Bug Fixes"));
  assert.ok(section.includes("### Documentation"));
  assert.ok(section.includes("### Chores"));
  assert.ok(section.includes("### Other Changes"));
  assert.ok(section.indexOf("### Features") < section.indexOf("### Bug Fixes"));
  assert.ok(section.indexOf("### Bug Fixes") < section.indexOf("### Documentation"));
  assert.match(section, /- \*\*cli:\*\* add release command \(aaaaaaa\)/);
  assert.match(section, /- \*\*api:\*\* drop v1 route \(ccccccc\) — \*\*BREAKING\*\*/);
  assert.match(section, /BREAKING CHANGE: docs path moved/);
  assert.match(section, /- handle missing tag \(bbbbbbb\)/);
  assert.match(section, /plain non conventional subject \(fffffff\)/);
  assert.deepEqual(groupCommits(commits).map((g) => g.key), ["feat", "fix", "docs", "chore", "other"]);
  const empty = renderReleaseSection({ tag: "v0.3.0", date: "2026-12-24", commits: [] });
  assert.match(empty, /_No conventional commits\._/);
});

test("insertReleaseIntoChangelog: inserts after Unreleased and replaces without duplicating", () => {
  const existing = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "- feat: work in progress",
    "",
    "## v0.1.4 — 2026-12-16",
    "",
    "- old entry",
    "",
  ].join("\n");
  const section = renderReleaseSection({
    tag: "v0.1.5",
    date: "2026-12-24",
    commits: [{ hash: "aaaaaaa", subject: "feat: new release" }],
  });
  const updated = insertReleaseIntoChangelog(existing, section, "v0.1.5");
  assert.ok(updated.indexOf("## Unreleased") < updated.indexOf("## v0.1.5 — 2026-12-24"));
  assert.ok(updated.indexOf("## v0.1.5 — 2026-12-24") < updated.indexOf("## v0.1.4 — 2026-12-16"));
  assert.ok(updated.includes("- feat: work in progress"));
  assert.ok(updated.includes("- old entry"));
  const replacement = renderReleaseSection({
    tag: "v0.1.5",
    date: "2026-12-24",
    commits: [{ hash: "bbbbbbb", subject: "fix: regenerated notes" }],
  });
  const again = insertReleaseIntoChangelog(updated, replacement, "v0.1.5");
  assert.equal((again.match(/^## v0\.1\.5/gm) ?? []).length, 1, "regeneration must not duplicate the heading");
  assert.ok(again.includes("regenerated notes"));
  assert.ok(!again.includes("new release"));
  const noUnreleased = insertReleaseIntoChangelog(
    "# Changelog\n\n## v0.1.4 — 2026-12-16\n\n- old\n",
    section,
    "v0.1.5",
  );
  assert.ok(noUnreleased.indexOf("## v0.1.5") < noUnreleased.indexOf("## v0.1.4"));
  const bare = insertReleaseIntoChangelog("# Changelog\n", section, "v0.1.5");
  assert.match(bare, /# Changelog\n\n## v0\.1\.5/);
});

test("checkVersionAgreement: VERSION, package.json and optional tag must agree", (t) => {
  const dir = tempDir("steroids-versions-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.4" }));
  fs.writeFileSync(path.join(dir, "VERSION"), "v0.1.4\n");
  const ok = checkVersionAgreement({ root: dir, tag: "v0.1.4" });
  assert.equal(ok.ok, true, ok.errors.join("; "));
  assert.equal(ok.packageVersion, "0.1.4");
  assert.equal(ok.fileVersion, "v0.1.4");
  assert.equal(ok.tag, "0.1.4");

  const badTag = checkVersionAgreement({ root: dir, tag: "v0.1.5" });
  assert.equal(badTag.ok, false);
  assert.match(badTag.errors.join("\n"), /tag v0\.1\.5/);

  fs.writeFileSync(path.join(dir, "VERSION"), "v0.1.5\n");
  const badFile = checkVersionAgreement({ root: dir });
  assert.equal(badFile.ok, false);
  assert.match(badFile.errors.join("\n"), /VERSION v0\.1\.5 != package\.json 0\.1\.4/);

  const missing = tempDir("steroids-versions-missing-");
  t.after(() => fs.rmSync(missing, { recursive: true, force: true }));
  const none = checkVersionAgreement({ root: missing });
  assert.equal(none.ok, false);
  assert.equal(none.errors.length, 2);
});

test("CLI on a temporary tagged git repo: generates release notes since previous tag and updates CHANGELOG", (t) => {
  const dir = tempDir("steroids-changelog-git-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-q"]);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.4" }, null, 2));
  fs.writeFileSync(path.join(dir, "VERSION"), "v0.1.4\n");
  fs.writeFileSync(path.join(dir, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n");
  commitAll(dir, "chore: initial fixture");
  git(dir, ["tag", "v0.1.4"]);

  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.5" }, null, 2));
  fs.writeFileSync(path.join(dir, "VERSION"), "v0.1.5\n");
  fs.writeFileSync(path.join(dir, "feature.txt"), "one\n");
  commitAll(dir, "feat(core): add release notes generator");
  fs.writeFileSync(path.join(dir, "feature.txt"), "two\n");
  commitAll(dir, "fix: handle v-prefixed tags\n\nBREAKING CHANGE: tag argument is normalized");
  git(dir, ["tag", "v0.1.5"]);

  const outFile = path.join(dir, "release-notes.md");
  const gen = runScript([
    "--root", dir, "--tag", "v0.1.5", "--date", "2026-12-24",
    "--out", outFile, "--changelog", path.join(dir, "CHANGELOG.md"), "--json",
  ]);
  assert.equal(gen.status, 0, gen.stderr);
  const data = JSON.parse(gen.stdout);
  assert.equal(data.tag, "v0.1.5");
  assert.equal(data.from, "v0.1.4");
  assert.equal(data.date, "2026-12-24");
  assert.ok(data.commits.length >= 2);
  assert.ok(data.section.includes("### Features"));
  assert.ok(data.section.includes("add release notes generator"));
  assert.ok(data.section.includes("### Bug Fixes"));
  assert.ok(data.section.includes("BREAKING CHANGE: tag argument is normalized"));
  assert.ok(!data.section.includes("initial fixture"), "commits before the previous tag stay in the older release");
  assert.equal(fs.readFileSync(outFile, "utf8"), data.section);
  const changelog = fs.readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
  assert.match(changelog, /## v0\.1\.5 — 2026-12-24/);
  assert.ok(changelog.includes("## Unreleased"));

  const checkOk = runScript(["--check-version", "--root", dir, "--tag", "v0.1.5", "--json"]);
  assert.equal(checkOk.status, 0, checkOk.stderr);
  assert.equal(JSON.parse(checkOk.stdout).ok, true);
  const checkBad = runScript(["--check-version", "--root", dir, "--tag", "v0.1.6"]);
  assert.equal(checkBad.status, 1);
  assert.match(checkBad.stderr, /tag v0\.1\.6 != package\.json version 0\.1\.5/);
});
