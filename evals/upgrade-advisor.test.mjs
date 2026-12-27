// upgrade-advisor.test.mjs — Z5: doctor --upgrade diffs installed vs npm latest.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  UPGRADE_SCHEMA,
  normalizeVersion,
  parseVersion,
  compareVersions,
  readInstalledVersion,
  fetchLatestVersion,
  parseChangelog,
  changesBetween,
  buildUpgradeReport,
  formatUpgradeText,
  upgradeCli,
} from "../harness/core/upgrade-advisor.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const advisorBin = path.join(repoRoot, "harness/core/upgrade-advisor.mjs");

const tmpRoot = (t, files = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-upgrade-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return dir;
};

const pkg = (version, name = "steroids-ai-harness") => JSON.stringify({ name, version });

const SAMPLE_CHANGELOG = `# Changelog

Intro prose that is not a section.

## v1.0.0 — 2027-01-01

- feat(api)!: remove legacy flag
- fix(done): stop crash on empty check list,
  including the tail case
- docs: refresh guide

## Unreleased

- chore: unreleased work in progress

## [0.2.0] - 2026-12-20

- 1f8c3c9 feat(queue): 19-docs-changelog — validated small task for the loop
- hardening: baseline verified green
- BREAKING CHANGE: config file moved

## v0.1.4 — 2026-12-16

- feat(worker): 24h unattended worker
- fix(done): old fix already installed

## v0.1.3 — 2026-12-10

- chore: older than installed
`;

test("version parsing, normalization and semver comparison", () => {
  assert.equal(normalizeVersion(" v0.1.4 "), "0.1.4");
  assert.equal(normalizeVersion(null), "");
  assert.deepEqual(parseVersion("v1.2.3"), {
    raw: "1.2.3", major: 1, minor: 2, patch: 3, prerelease: [], build: null,
  });
  const pre = parseVersion("2.0.0-beta.1+build.5");
  assert.equal(pre.major, 2);
  assert.deepEqual(pre.prerelease, ["beta", "1"]);
  assert.equal(pre.build, "build.5");
  assert.equal(parseVersion("0.1"), null);
  assert.equal(parseVersion("not-a-version"), null);
  assert.equal(parseVersion("1.2.3.4"), null);
  assert.equal(parseVersion(""), null);

  assert.equal(compareVersions("0.1.4", "v0.1.4"), 0);
  assert.equal(compareVersions("0.1.4", "0.2.0"), -1);
  assert.equal(compareVersions("1.0.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0.0-beta.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0-beta.2", "1.0.0-beta.1"), 1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-beta"), -1);
  assert.equal(compareVersions("1.0.0-1", "1.0.0-alpha"), -1);
  assert.equal(compareVersions("1.0.0-beta.10", "1.0.0-beta.2"), 1);
  assert.equal(compareVersions("bogus", "0.1.0"), null);
});

test("readInstalledVersion agrees with package.json and fails loudly on bad roots", (t) => {
  const ok = tmpRoot(t, { VERSION: "v0.1.4\n", "package.json": pkg("0.1.4") });
  const r = readInstalledVersion({ root: ok });
  assert.equal(r.ok, true);
  assert.equal(r.version, "0.1.4");
  assert.equal(r.raw, "v0.1.4");
  assert.equal(r.packageName, "steroids-ai-harness");
  assert.match(r.source, /VERSION$/);

  const pkgOnly = tmpRoot(t, { "package.json": pkg("0.2.0", "custom-pkg") });
  const p = readInstalledVersion({ root: pkgOnly });
  assert.equal(p.ok, true);
  assert.equal(p.version, "0.2.0");
  assert.equal(p.packageName, "custom-pkg");
  assert.match(p.source, /package\.json$/);

  const mismatch = tmpRoot(t, { VERSION: "v0.1.4", "package.json": pkg("0.1.5") });
  const m = readInstalledVersion({ root: mismatch });
  assert.equal(m.ok, false);
  assert.match(m.error, /version mismatch: VERSION=v0\.1\.4/);
  assert.match(m.error, /package\.json=0\.1\.5/);

  const empty = tmpRoot(t);
  const e = readInstalledVersion({ root: empty });
  assert.equal(e.ok, false);
  assert.match(e.error, /no version found/);

  const invalid = tmpRoot(t, { VERSION: "next" });
  const i = readInstalledVersion({ root: invalid });
  assert.equal(i.ok, false);
  assert.match(i.error, /invalid installed version/);

  // The real repo checkout reports a self-consistent version.
  const real = readInstalledVersion({ root: repoRoot });
  assert.equal(real.ok, true, real.error);
  assert.equal(real.version, normalizeVersion(fs.readFileSync(path.join(repoRoot, "VERSION"), "utf8")));
});

test("fetchLatestVersion queries the npm registry with injectable fetch and never throws", async () => {
  const calls = [];
  const ok = await fetchLatestVersion({
    packageName: "steroids-ai-harness",
    registry: "https://registry.example.invalid/",
    timeoutMs: 1234,
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return { ok: true, status: 200, json: async () => ({ name: "steroids-ai-harness", version: "v0.2.0" }) };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.version, "0.2.0");
  assert.equal(ok.source, "npm-registry");
  assert.equal(ok.url, "https://registry.example.invalid/steroids-ai-harness/latest");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, ok.url);
  assert.equal(calls[0].opts.headers.accept, "application/json");
  assert.ok(calls[0].opts.signal instanceof AbortSignal);

  const defaultRegistry = await fetchLatestVersion({
    packageName: "@scope/pkg",
    fetchImpl: async (url) => {
      assert.equal(url, "https://registry.npmjs.org/%40scope%2Fpkg/latest");
      return { ok: true, status: 200, json: async () => ({ version: "1.0.0" }) };
    },
  });
  assert.equal(defaultRegistry.ok, true);

  const notFound = await fetchLatestVersion({
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.version, null);
  assert.match(notFound.error, /HTTP 404/);

  const offline = await fetchLatestVersion({
    fetchImpl: async () => { throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org"); },
  });
  assert.equal(offline.ok, false);
  assert.match(offline.error, /latest version unavailable: getaddrinfo ENOTFOUND/);

  const noJson = await fetchLatestVersion({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } }),
  });
  assert.equal(noJson.ok, false);
  assert.match(noJson.error, /bad json/);

  const badVersion = await fetchLatestVersion({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ version: "latest" }) }),
  });
  assert.equal(badVersion.ok, false);
  assert.match(badVersion.error, /no valid version/);

  const noFetch = await fetchLatestVersion({ fetchImpl: null });
  assert.equal(noFetch.ok, false);
  assert.match(noFetch.error, /fetch is unavailable/);
});

test("parseChangelog extracts versioned behavior changes and breaking entries", () => {
  const parsed = parseChangelog(SAMPLE_CHANGELOG);
  assert.deepEqual(parsed.warnings, []);
  assert.deepEqual(parsed.sections.map((s) => s.version), ["1.0.0", null, "0.2.0", "0.1.4", "0.1.3"]);
  assert.equal(parsed.sections[0].date, "2027-01-01");
  assert.equal(parsed.sections[1].unreleased, true);
  assert.equal(parsed.sections[2].date, "2026-12-20");
  assert.equal(parsed.sections[3].date, "2026-12-16");

  const v1 = parsed.sections[0].items;
  assert.equal(v1.length, 3);
  assert.deepEqual(v1[0], {
    text: "feat(api)!: remove legacy flag",
    description: "remove legacy flag",
    kind: "feat",
    scope: "api",
    breaking: true,
  });
  assert.equal(v1[1].text, "fix(done): stop crash on empty check list, including the tail case");
  assert.equal(v1[1].kind, "fix");
  assert.equal(v1[1].scope, "done");
  assert.equal(v1[1].breaking, false);
  assert.equal(v1[2].kind, "docs");

  const v2 = parsed.sections[2].items;
  assert.equal(v2[0].kind, "feat");
  assert.equal(v2[0].scope, "queue");
  assert.equal(v2[0].description, "19-docs-changelog — validated small task for the loop");
  assert.equal(v2[1].kind, "hardening");
  assert.equal(v2[1].scope, null);
  assert.equal(v2[1].description, "baseline verified green");
  assert.equal(v2[2].breaking, true);
  assert.equal(v2[2].kind, "change");

  const dup = parseChangelog("## v0.1.0\n- feat: a\n## v0.1.0\n- feat: b\n");
  assert.match(dup.warnings.join(" "), /duplicate CHANGELOG section for v0\.1\.0/);

  assert.deepEqual(parseChangelog(""), { sections: [], warnings: [] });
  assert.deepEqual(parseChangelog(null), { sections: [], warnings: [] });
});

test("changesBetween lists only installed < version <= latest in upgrade order", () => {
  const parsed = parseChangelog(SAMPLE_CHANGELOG);
  const between = changesBetween(parsed, "0.1.4", "1.0.0");
  assert.deepEqual(between.changes.map((s) => s.version), ["0.2.0", "1.0.0"]);
  assert.deepEqual(between.breaking, [
    { version: "1.0.0", text: "feat(api)!: remove legacy flag" },
    { version: "0.2.0", text: "BREAKING CHANGE: config file moved" },
  ]);
  assert.deepEqual(between.warnings, []);

  const patch = changesBetween(parsed, "0.1.4", "0.1.5");
  assert.deepEqual(patch.changes, []);
  assert.match(patch.warnings.join("\n"), /no section for latest v0\.1\.5/);
  assert.match(patch.warnings.join("\n"), /no CHANGELOG entries found for versions > 0\.1\.4 and <= 0\.1\.5/);

  const stringInput = changesBetween(SAMPLE_CHANGELOG, "0.1.3", "0.1.4");
  assert.deepEqual(stringInput.changes.map((s) => s.version), ["0.1.4"]);

  const none = changesBetween(null, "0.1.4", "0.2.0");
  assert.deepEqual(none.changes, []);
  assert.match(none.warnings.join(" "), /CHANGELOG unavailable/);
});

test("buildUpgradeReport: update available, up to date, ahead, and unknown", async (t) => {
  const root = tmpRoot(t, { VERSION: "v0.1.4", "package.json": pkg("0.1.4"), "CHANGELOG.md": SAMPLE_CHANGELOG });

  const update = await buildUpgradeReport({ root, latest: "1.0.0", now: () => "2026-12-24T00:00:00.000Z" });
  assert.equal(update.schema_version, UPGRADE_SCHEMA);
  assert.equal(update.command, "upgrade-advisor");
  assert.equal(update.advisory, true);
  assert.equal(update.status, "update-available");
  assert.equal(update.exitCode, 0);
  assert.equal(update.installed, "0.1.4");
  assert.equal(update.latest, "1.0.0");
  assert.equal(update.updateAvailable, true);
  assert.equal(update.upToDate, false);
  assert.equal(update.major, true);
  assert.equal(update.latestSource, "injected");
  assert.equal(update.error, null);
  assert.deepEqual(update.changes.map((c) => c.version), ["0.2.0", "1.0.0"]);
  assert.equal(update.breaking.length, 2);
  assert.deepEqual(update.commands, ["npm install -g steroids-ai-harness@latest"]);
  assert.equal(update.checkedAt, "2026-12-24T00:00:00.000Z");

  const same = await buildUpgradeReport({ root, latest: { ok: true, version: "0.1.4", source: "fixture" } });
  assert.equal(same.status, "up-to-date");
  assert.equal(same.updateAvailable, false);
  assert.equal(same.upToDate, true);
  assert.equal(same.major, false);
  assert.equal(same.latestSource, "fixture");
  assert.deepEqual(same.changes, []);
  assert.deepEqual(same.commands, []);
  assert.deepEqual(same.advisories, []);

  const ahead = await buildUpgradeReport({ root, installed: "0.2.0", latest: "0.1.4" });
  assert.equal(ahead.status, "ahead");
  assert.equal(ahead.updateAvailable, false);
  assert.equal(ahead.upToDate, false);
  assert.equal(ahead.ahead, true);
  assert.deepEqual(ahead.changes, []);
  assert.match(ahead.advisories.join(" "), /installed v0\.2\.0 is ahead of npm latest v0\.1\.4/);

  const offline = await buildUpgradeReport({
    root,
    fetchImpl: async () => { throw new Error("offline"); },
  });
  assert.equal(offline.status, "unknown");
  assert.equal(offline.exitCode, 1);
  assert.equal(offline.installed, "0.1.4");
  assert.equal(offline.latest, null);
  assert.equal(offline.updateAvailable, null);
  assert.equal(offline.upToDate, null);
  assert.match(offline.error, /offline/);
  assert.deepEqual(offline.commands, []);

  const badLatest = await buildUpgradeReport({ root, latest: "not-semver" });
  assert.equal(badLatest.status, "unknown");
  assert.equal(badLatest.exitCode, 1);
  assert.match(badLatest.error, /invalid latest version/);

  const injectedFailure = await buildUpgradeReport({ root, latest: { ok: false, error: "registry down" } });
  assert.equal(injectedFailure.status, "unknown");
  assert.equal(injectedFailure.error, "registry down");

  const badInstalled = await buildUpgradeReport({ root, installed: "??", latest: "0.2.0" });
  assert.equal(badInstalled.status, "unknown");
  assert.equal(badInstalled.installed, null);
  assert.match(badInstalled.error, /invalid installed version/);

  const mismatchRoot = tmpRoot(t, { VERSION: "v0.1.4", "package.json": pkg("0.1.5") });
  const mismatch = await buildUpgradeReport({ root: mismatchRoot, latest: "0.2.0" });
  assert.equal(mismatch.status, "unknown");
  assert.match(mismatch.error, /version mismatch/);

  const fakeFetchCalls = [];
  const viaFetch = await buildUpgradeReport({
    root: tmpRoot(t, { VERSION: "v0.1.4", "package.json": pkg("0.1.4"), "CHANGELOG.md": SAMPLE_CHANGELOG }),
    fetchImpl: async (url) => {
      fakeFetchCalls.push(url);
      return { ok: true, status: 200, json: async () => ({ version: "0.2.0" }) };
    },
  });
  assert.equal(viaFetch.status, "update-available");
  assert.equal(viaFetch.latest, "0.2.0");
  assert.equal(viaFetch.latestSource, "npm-registry");
  assert.match(viaFetch.registryUrl, /steroids-ai-harness\/latest$/);
  assert.deepEqual(fakeFetchCalls, [viaFetch.registryUrl]);
  assert.deepEqual(viaFetch.changes.map((c) => c.version), ["0.2.0"]);
  assert.equal(viaFetch.commands[0], "npm install -g steroids-ai-harness@latest");

  // Missing changelog on disk is reported honestly, never silently empty.
  const noChangelog = tmpRoot(t, { VERSION: "0.1.4", "package.json": pkg("0.1.4") });
  const noCl = await buildUpgradeReport({ root: noChangelog, latest: "0.2.0" });
  assert.equal(noCl.status, "update-available");
  assert.deepEqual(noCl.changes, []);
  assert.match(noCl.advisories.join("\n"), /CHANGELOG\.md not found/);
});

test("formatUpgradeText renders each status clearly", async (t) => {
  const root = tmpRoot(t, { VERSION: "0.1.4", "package.json": pkg("0.1.4"), "CHANGELOG.md": SAMPLE_CHANGELOG });
  const update = formatUpgradeText(await buildUpgradeReport({ root, latest: "1.0.0" }));
  assert.match(update, /upgrade-advisor: update available: v0\.1\.4 → v1\.0\.0/);
  assert.match(update, /major version upgrade/);
  assert.match(update, /- update: npm install -g steroids-ai-harness@latest/);
  assert.match(update, /- BREAKING \(v1\.0\.0\): feat\(api\)!: remove legacy flag/);
  assert.match(update, /v1\.0\.0 \(2027-01-01\):/);
  assert.match(update, /BREAKING: BREAKING CHANGE: config file moved/);
  assert.match(update, /advisory only: nothing was installed or modified/);

  const same = formatUpgradeText(await buildUpgradeReport({ root, latest: "0.1.4" }));
  assert.match(same, /upgrade-advisor: up to date: v0\.1\.4/);
  assert.doesNotMatch(same, /changes:/);

  const ahead = formatUpgradeText(await buildUpgradeReport({ root, installed: "0.3.0", latest: "0.1.4" }));
  assert.match(ahead, /ahead of npm: installed v0\.3\.0, npm latest v0\.1\.4/);

  const unknown = formatUpgradeText(await buildUpgradeReport({ root, latest: "nope" }));
  assert.match(unknown, /upgrade-advisor: latest version unknown \(installed v0\.1\.4\)/);
  assert.match(unknown, /error: invalid latest version/);
});

test("upgrade CLI supports flags, JSON output, and exits 1 when latest is unknown", (t) => {
  const root = tmpRoot(t, {
    VERSION: "0.1.4",
    "package.json": pkg("0.1.4"),
    "CHANGELOG.md": "## v0.2.0 — 2026-12-20\n- feat(cli): faster replay\n",
  });
  const run = (args) => spawnSync(process.execPath, [advisorBin, ...args], { encoding: "utf8" });

  const json = run(["--root", root, "--latest", "0.2.0", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.status, "update-available");
  assert.equal(parsed.installed, "0.1.4");
  assert.equal(parsed.latest, "0.2.0");
  assert.deepEqual(parsed.changes.map((c) => c.version), ["0.2.0"]);

  const text = run(["--root", root, "--latest", "0.2.0"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /update available: v0\.1\.4 → v0\.2\.0/);
  assert.match(text.stdout, /- feat\(cli\): faster replay/);

  const same = run(["--root", root, "--latest", "0.1.4"]);
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /up to date: v0\.1\.4/);

  const unknown = run(["--root", root, "--latest", "not-semver"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /latest version unknown/);

  const missingValue = run(["--root"]);
  assert.equal(missingValue.status, 64);
  assert.match(missingValue.stderr, /--root requires a value/);

  const badArg = run(["--bogus"]);
  assert.equal(badArg.status, 64);
  assert.match(badArg.stderr, /unknown argument --bogus/);
  assert.match(badArg.stderr, /usage: upgrade-advisor\.mjs/);

  const bracePath = path.join(root, "planted.json");
  fs.writeFileSync(bracePath, "not json");
  const badChangelog = run(["--root", root, "--latest", "0.2.0", "--changelog", path.join(root, "missing.md")]);
  assert.equal(badChangelog.status, 0);
  assert.match(badChangelog.stdout, /changelog not found/);
});

test("upgradeCli returns report exit codes in-process", async (t) => {
  const root = tmpRoot(t, { VERSION: "0.1.4", "package.json": pkg("0.1.4"), "CHANGELOG.md": "## v0.2.0\n- fix: x\n" });
  const logs = [];
  const origin = console.log;
  console.log = (line) => logs.push(line);
  try {
    assert.equal(await upgradeCli(["--root", root, "--latest", "0.2.0", "--json"]), 0);
    assert.equal(await upgradeCli(["--root", root, "--latest", "invalid"]), 1);
    assert.equal(await upgradeCli(["--unknown"]), 64);
  } finally {
    console.log = origin;
  }
  assert.equal(JSON.parse(logs[0]).status, "update-available");
  assert.match(logs[1], /latest version unknown/);
});
