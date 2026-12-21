// release-check.test.mjs — fixture-based tests for scripts/quality/release-check.mjs:
// VERSION/package.json parity, CHANGELOG section for the version, docs
// link/anchor checks (built-in fallback and evals/docs.test.mjs delegation),
// JSON + human output, and non-zero exits on failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "quality", "release-check.mjs");

function fixture(files = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "release-check-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

const baseFiles = (overrides = {}) => ({
  VERSION: "v1.2.3\n",
  "package.json": JSON.stringify({ name: "fixture", version: "1.2.3" }, null, 2),
  "CHANGELOG.md": "# Changelog\n\n## v1.2.3 — 2026-01-01\n\n- fixture entry\n",
  "README.md": "# Fixture\n\nSee [changelog](CHANGELOG.md) and [guide](docs/guide.md#usage).\n",
  "docs/guide.md": "# Guide\n\n## Usage\n\nBack to [home](../README.md).\n",
  ...overrides,
});

function run(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: opts.cwd || ROOT,
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, NO_COLOR: "1" },
  });
}

function withFixture(files, fn) {
  const dir = fixture(files);
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("release-check passes a complete fixture and emits stable JSON", () => {
  withFixture(baseFiles(), (dir) => {
    const r = run(["--root", dir, "--json"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.version, "1.2.3");
    assert.deepEqual(report.failures, []);
    assert.deepEqual(report.checks.map((c) => c.id), ["version-file", "changelog-entry", "docs-links"]);
    assert.ok(report.checks.every((c) => c.ok === true));

    const human = run(["--root", dir]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /PASS version-file/);
    assert.match(human.stdout, /PASS changelog-entry/);
    assert.match(human.stdout, /PASS docs-links/);
    assert.match(human.stdout, /release-check: PASS \(3\/3\)/);
  });
});

test("release-check fails when VERSION disagrees with package.json", () => {
  withFixture(baseFiles({ VERSION: "v1.2.4\n" }), (dir) => {
    const r = run(["--root", dir, "--json"]);
    assert.equal(r.status, 1);
    const report = JSON.parse(r.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.checks.find((c) => c.id === "version-file").ok, false);
    assert.match(report.failures.join("\n"), /version-file: .*1\.2\.4.*1\.2\.3/);
  });
});

test("release-check fails when CHANGELOG has no section for the version", () => {
  withFixture(
    baseFiles({ "CHANGELOG.md": "# Changelog\n\n## v0.0.1 — 2025-01-01\n\n- old entry\n" }),
    (dir) => {
      const r = run(["--root", dir, "--json"]);
      assert.equal(r.status, 1);
      const report = JSON.parse(r.stdout);
      assert.equal(report.checks.find((c) => c.id === "changelog-entry").ok, false);
      assert.match(report.failures.join("\n"), /changelog-entry/);
    },
  );
});

test("release-check fails when the version section is empty", () => {
  withFixture(
    baseFiles({ "CHANGELOG.md": "# Changelog\n\n## v1.2.3 — 2026-01-01\n\n## v1.2.2 — 2026-01-01\n\n- old\n" }),
    (dir) => {
      const r = run(["--root", dir, "--json"]);
      assert.equal(r.status, 1);
      const report = JSON.parse(r.stdout);
      assert.equal(report.checks.find((c) => c.id === "changelog-entry").ok, false);
      assert.match(report.checks.find((c) => c.id === "changelog-entry").detail, /empty/);
    },
  );
});

test("release-check fails on broken relative links and anchors", () => {
  withFixture(baseFiles({ "README.md": "# Fixture\n\n[missing](nope.md)\n" }), (dir) => {
    const r = run(["--root", dir, "--json"]);
    assert.equal(r.status, 1);
    const report = JSON.parse(r.stdout);
    const docs = report.checks.find((c) => c.id === "docs-links");
    assert.equal(docs.ok, false);
    assert.match(docs.detail, /missing file/);
  });
  withFixture(baseFiles({ "README.md": "# Fixture\n\n[bad anchor](docs/guide.md#nope)\n" }), (dir) => {
    const r = run(["--root", dir, "--json"]);
    assert.equal(r.status, 1);
    const docs = JSON.parse(r.stdout).checks.find((c) => c.id === "docs-links");
    assert.equal(docs.ok, false);
    assert.match(docs.detail, /missing anchor/);
  });
});

test("release-check delegates docs links to evals/docs.test.mjs when present", () => {
  const passing = "import { test } from 'node:test';\ntest('ok', () => {});\n";
  const failing = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fail', () => assert.fail('broken link'));\n";
  withFixture(baseFiles({ "evals/docs.test.mjs": passing }), (dir) => {
    const r = run(["--root", dir, "--json"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(JSON.parse(r.stdout).checks.find((c) => c.id === "docs-links").detail, /evals\/docs\.test\.mjs passed/);
  });
  withFixture(baseFiles({ "evals/docs.test.mjs": failing }), (dir) => {
    const r = run(["--root", dir, "--json"]);
    assert.equal(r.status, 1);
    const docs = JSON.parse(r.stdout).checks.find((c) => c.id === "docs-links");
    assert.equal(docs.ok, false);
    assert.match(docs.detail, /evals\/docs\.test\.mjs failed/);
  });
});

test("release-check rejects unknown options and unreadable roots", () => {
  const bad = run(["--nope"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown option/);
  const missing = run(["--root", path.join(tmpdir(), "release-check-does-not-exist-xyz")]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /not a directory/);
});

test("release-check passes on this repository", () => {
  const r = run(["--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true, report.failures.join("\n"));
  assert.equal(report.version, JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version);
});
