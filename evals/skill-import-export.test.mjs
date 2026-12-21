// skill-import-export.test.mjs — A12: portable `steroids-skill-v1` bundles.
// Covers export from project/global roots, import into a temp project, the
// export→import roundtrip, collision/overwrite, dryRun, fail-closed path
// safety, plugin directories, and the A16 shortlist skills in `.steroids`.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_SKILL_BODY,
  SKILL_BUNDLE_FORMAT,
  parseSkill,
  discoverSkills,
  exportSkill,
  importSkills,
} from "../harness/core/skills.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// --- fixtures --------------------------------------------------------------

function project() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "steroids-skill-io-"));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeSkill(
  projectRoot,
  relRoot,
  slug,
  { name = slug, description = "", body = "", extra = "" },
) {
  const dir = path.join(projectRoot, relRoot, slug);
  fs.mkdirSync(dir, { recursive: true });
  const frontmatter = [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    ...(extra ? [extra] : []),
    "---",
  ].join("\n");
  fs.writeFileSync(path.join(dir, "SKILL.md"), `${frontmatter}\n${body}\n`);
  return dir;
}

function bundleFor(slug, overrides = {}) {
  return {
    format: SKILL_BUNDLE_FORMAT,
    skill: {
      slug,
      name: slug,
      description: `${slug} description`,
      frontmatter: { name: slug, description: `${slug} description` },
      body: `${slug} body\n`,
      ...overrides,
    },
  };
}

const skillFile = (root, target, slug) =>
  path.join(root, target, slug, "SKILL.md");

// --- export ----------------------------------------------------------------

test("exportSkill builds a steroids-skill-v1 bundle and writes it with out", () => {
  const root = project();
  try {
    writeSkill(root, path.join(".steroids", "skills"), "review-pr", {
      description: "Reviews a pull request for correctness",
      body: "Open the diff.\nReport file:line.",
      extra: "allowed-tools: Read, Bash(git diff:*)",
    });

    const bundle = exportSkill("review-pr", { root, home: root });
    assert.equal(bundle.format, "steroids-skill-v1");
    assert.deepEqual(
      Object.keys(bundle.skill).sort(),
      ["body", "description", "frontmatter", "name", "slug"],
    );
    assert.equal(bundle.skill.slug, "review-pr");
    assert.equal(bundle.skill.name, "review-pr");
    assert.equal(bundle.skill.description, "Reviews a pull request for correctness");
    assert.equal(bundle.skill.frontmatter.name, "review-pr");
    assert.equal(
      bundle.skill.frontmatter["allowed-tools"],
      "Read, Bash(git diff:*)",
    );
    assert.match(bundle.skill.body, /Open the diff\./);

    const out = path.join(root, "exports", "review-pr.json");
    const written = exportSkill("review-pr", { root, home: root, out });
    assert.deepEqual(written, bundle);
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), bundle);
  } finally {
    cleanup(root);
  }
});

test("exportSkill falls back to global roots and refuses unknown or unsafe names", () => {
  const root = project();
  const home = project();
  try {
    writeSkill(home, path.join(".agents", "skills"), "global-helper", {
      description: "Global helper",
      body: "global body",
    });
    writeSkill(root, path.join(".steroids", "skills"), "shared", {
      description: "project copy",
      body: "project body",
    });
    writeSkill(home, path.join(".agents", "skills"), "shared", {
      description: "global copy",
      body: "global body",
    });

    assert.equal(
      exportSkill("global-helper", { root, home }).skill.description,
      "Global helper",
    );
    // Project roots win over global roots, same as findSkill.
    assert.equal(
      exportSkill("shared", { root, home }).skill.description,
      "project copy",
    );

    assert.throws(
      () => exportSkill("missing-skill", { root, home }),
      /unknown skill: missing-skill/,
    );
    for (const bad of ["../escape", "a/b", "..", ".", "", "a b", null, 42]) {
      assert.throws(
        () => exportSkill(bad, { root, home }),
        /invalid skill name/,
        `expected ${JSON.stringify(bad)} to be refused`,
      );
    }
    assert.throws(
      () => exportSkill("shared", { root, home, format: "yaml" }),
      /unsupported skill export format: yaml/,
    );
  } finally {
    cleanup(root);
    cleanup(home);
  }
});

// --- import ----------------------------------------------------------------

test("export -> import roundtrip writes a parseable project skill", () => {
  const source = project();
  const dest = project();
  try {
    writeSkill(source, path.join(".steroids", "skills"), "review-pr", {
      description: "Reviews a pull request for correctness",
      body: "Open the diff end to end.\n\nReport file:line for each finding.",
      extra: "allowed-tools: Read, Bash(git diff:*)",
    });
    const bundle = exportSkill("review-pr", { root: source, home: source });
    const result = importSkills(bundle, { root: dest, home: dest });

    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.conflicts, []);
    assert.equal(result.imported.length, 1);
    assert.equal(result.imported[0].slug, "review-pr");
    const file = skillFile(dest, path.join(".steroids", "skills"), "review-pr");
    assert.equal(result.imported[0].path, file);
    assert.ok(fs.existsSync(file));

    const parsed = parseSkill(fs.readFileSync(file, "utf8"));
    assert.equal(parsed.hasFrontmatter, true);
    assert.equal(parsed.name, "review-pr");
    assert.equal(parsed.description, "Reviews a pull request for correctness");
    assert.deepEqual(parsed.allowedTools, ["Read", "Bash(git diff:*)"]);
    assert.match(parsed.body, /Open the diff end to end\./);

    const found = discoverSkills(dest, { home: dest });
    assert.equal(found.length, 1);
    assert.equal(found[0].slug, "review-pr");
    assert.equal(found[0].scope, "project");
    assert.equal(found[0].description, "Reviews a pull request for correctness");
  } finally {
    cleanup(source);
    cleanup(dest);
  }
});

test("importSkills accepts a JSON file path, a custom target and plugin dirs", () => {
  const source = project();
  const dest = project();
  const plugin = project();
  try {
    writeSkill(source, path.join(".steroids", "skills"), "review-pr", {
      description: "Reviews a pull request",
      body: "review body",
    });
    const out = path.join(source, "review-pr.json");
    exportSkill("review-pr", { root: source, home: source, out });

    const fromFile = importSkills(out, {
      root: dest,
      target: path.join(".agents", "skills"),
      home: dest,
    });
    assert.equal(fromFile.imported.length, 1);
    assert.ok(fs.existsSync(skillFile(dest, path.join(".agents", "skills"), "review-pr")));

    writeSkill(plugin, "skills", "alpha", {
      description: "Alpha skill",
      body: "alpha body",
    });
    writeSkill(plugin, "skills", "beta", {
      description: "Beta skill",
      body: "beta body",
    });
    const fromPlugin = importSkills(plugin, { root: dest, home: dest });
    assert.deepEqual(
      fromPlugin.imported.map((s) => s.slug),
      ["alpha", "beta"],
    );
    assert.equal(
      parseSkill(
        fs.readFileSync(skillFile(dest, path.join(".steroids", "skills"), "beta"), "utf8"),
      ).description,
      "Beta skill",
    );
  } finally {
    cleanup(source);
    cleanup(dest);
    cleanup(plugin);
  }
});

test("import refuses collisions unless overwrite is set", () => {
  const dest = project();
  try {
    const bundle = bundleFor("review-pr");
    const first = importSkills(bundle, { root: dest, home: dest });
    assert.equal(first.imported.length, 1);

    const changed = JSON.parse(JSON.stringify(bundle));
    changed.skill.description = "Updated description";
    changed.skill.frontmatter.description = "Updated description";

    const refused = importSkills(changed, { root: dest, home: dest });
    assert.deepEqual(refused.imported, []);
    assert.equal(refused.conflicts.length, 1);
    assert.equal(refused.conflicts[0].slug, "review-pr");
    assert.equal(refused.conflicts[0].reason, "exists");
    const before = fs.readFileSync(
      skillFile(dest, path.join(".steroids", "skills"), "review-pr"),
      "utf8",
    );
    assert.match(before, /review-pr description/);
    assert.doesNotMatch(before, /Updated description/);

    const replaced = importSkills(changed, {
      root: dest,
      home: dest,
      overwrite: true,
    });
    assert.equal(replaced.imported.length, 1);
    assert.deepEqual(replaced.conflicts, []);
    const after = fs.readFileSync(
      skillFile(dest, path.join(".steroids", "skills"), "review-pr"),
      "utf8",
    );
    assert.match(after, /Updated description/);
  } finally {
    cleanup(dest);
  }
});

test("dryRun reports would-be imports and writes nothing", () => {
  const dest = project();
  try {
    const result = importSkills(bundleFor("dry-skill"), {
      root: dest,
      home: dest,
      dryRun: true,
    });
    assert.equal(result.imported.length, 1);
    assert.equal(result.imported[0].slug, "dry-skill");
    assert.equal(fs.existsSync(path.join(dest, ".steroids")), false);
    assert.deepEqual(fs.readdirSync(dest), []);
  } finally {
    cleanup(dest);
  }
});

// --- fail-closed -----------------------------------------------------------

test("import rejects missing/invalid bundles, bad slugs and escaping targets", () => {
  const root = project();
  const dest = project();
  try {
    const missing = path.join(root, "missing.json");
    assert.throws(
      () => importSkills(missing, { root: dest }),
      /skill bundle not found/,
    );

    const badJson = path.join(root, "bad.json");
    fs.writeFileSync(badJson, "{not json");
    assert.throws(
      () => importSkills(badJson, { root: dest }),
      /invalid skill bundle JSON/,
    );

    for (const bad of [null, [], "text"]) {
      assert.throws(
        () => importSkills(bad, { root: dest }),
        /invalid skill bundle|skill bundle not found/,
      );
    }
    assert.throws(
      () => importSkills({ ...bundleFor("x"), format: "other" }, { root: dest }),
      /unsupported skill bundle format/,
    );
    assert.throws(
      () => importSkills({ format: SKILL_BUNDLE_FORMAT }, { root: dest }),
      /skill must be an object/,
    );
    for (const slug of ["../escape", "a/b", "..", ".", "", "a b"]) {
      assert.throws(
        () => importSkills(bundleFor(slug), { root: dest }),
        /invalid skill slug/,
        `expected slug ${JSON.stringify(slug)} to be refused`,
      );
    }
    assert.throws(
      () => importSkills(bundleFor("x", { name: "bad\nname" }), { root: dest }),
      /invalid skill name/,
    );
    assert.throws(
      () => importSkills(bundleFor("x", { body: 42 }), { root: dest }),
      /invalid skill body/,
    );

    assert.throws(
      () => importSkills(bundleFor("x"), { root: dest, target: "../outside" }),
      /import target escapes project root/,
    );
    assert.throws(
      () =>
        importSkills(bundleFor("x"), {
          root: dest,
          target: path.join(os.tmpdir(), "steroids-outside"),
        }),
      /import target escapes project root/,
    );

    // Nothing was written anywhere.
    assert.deepEqual(fs.readdirSync(dest), []);
    assert.equal(fs.existsSync(path.join(path.dirname(dest), "outside")), false);
  } finally {
    cleanup(root);
    cleanup(dest);
  }
});

test("import refuses symlinked skill destinations", () => {
  const dest = project();
  const outside = project();
  try {
    const skills = path.join(dest, ".steroids", "skills");
    fs.mkdirSync(skills, { recursive: true });
    fs.symlinkSync(outside, path.join(skills, "linked"));
    assert.throws(
      () => importSkills(bundleFor("linked"), { root: dest, home: dest }),
      /refusing to import through symlink/,
    );
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    cleanup(dest);
    cleanup(outside);
  }
});

// --- A16 shortlist ---------------------------------------------------------

test("shortlist skills are discovered from the repo root and parse", () => {
  const home = project();
  try {
    const skills = discoverSkills(ROOT, { home });
    const bySlug = Object.fromEntries(skills.map((s) => [s.slug, s]));
    const shortlist = [
      "agent-eval",
      "eval-harness",
      "skill-scout",
      "unified-memory",
      "verification-loop",
    ];
    for (const slug of shortlist) {
      const skill = bySlug[slug];
      assert.ok(skill, `missing shortlist skill: ${slug}`);
      assert.equal(skill.name, slug);
      assert.equal(skill.scope, "project");
      assert.ok(
        typeof skill.description === "string" && skill.description.length >= 20,
        `${slug} needs a useful description`,
      );
      assert.ok(skill.body.trim().length > 100, `${slug} body is too thin`);
      assert.ok(skill.body.length <= MAX_SKILL_BODY, `${slug} body exceeds cap`);
      assert.ok(
        fs.existsSync(path.join(ROOT, ".steroids", "skills", slug, "SKILL.md")),
        `${slug} SKILL.md is missing on disk`,
      );
    }

    // A repo skill can be exported and re-imported like any other.
    const dest = project();
    try {
      const bundle = exportSkill("verification-loop", { root: ROOT, home });
      const result = importSkills(bundle, { root: dest, home: dest });
      assert.equal(result.imported.length, 1);
      assert.equal(result.imported[0].slug, "verification-loop");
    } finally {
      cleanup(dest);
    }
  } finally {
    cleanup(home);
  }
});
