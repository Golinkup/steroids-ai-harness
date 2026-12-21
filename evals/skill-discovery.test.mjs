// skill-discovery.test.mjs — A01: .steroids/skills + .agents/skills discovery
// and the `skill list/show/load` CLI, tested against the real implementation
// in harness/core/skills.mjs (not a test-local copy).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_SKILL_BODY,
  PROJECT_SKILL_ROOTS,
  GLOBAL_SKILL_ROOTS,
  parseSkill,
  skillRoots,
  discoverSkills,
  findSkill,
  recordSkillLoad,
} from "../harness/core/skills.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RUN = path.join(ROOT, "harness", "run.mjs");

// --- fixture helpers -------------------------------------------------------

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

function makeSkill(root, slug, { name, description, body }) {
  return writeSkill(root, path.join(".steroids", "skills"), slug, {
    name,
    description,
    body,
  });
}

function project() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "steroids-skills-"));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- discovery -------------------------------------------------------------

test("lists skill names with description from .steroids/skills", () => {
  const root = project();
  try {
    makeSkill(root, "deploy-worker", {
      name: "deploy-worker",
      description: "Deploys the 24h unattended worker",
      body: "Runs npm run worker:start...",
    });
    makeSkill(root, "verify-gate", {
      name: "verify-gate",
      description: "Checks the VM gate status before proceeding",
      body: "node vm-gate-status.mjs",
    });
    makeSkill(root, "record-skill", {
      name: "record-skill",
      description: "Records a real skill load into the trace",
      body: "run.mjs skill <name>",
    });

    const skills = discoverSkills(root, { home: root });
    assert.equal(skills.length, 3);
    const bySlug = Object.fromEntries(skills.map((s) => [s.slug, s]));
    assert.equal(bySlug["deploy-worker"].name, "deploy-worker");
    assert.equal(
      bySlug["deploy-worker"].description,
      "Deploys the 24h unattended worker",
    );
    assert.equal(bySlug["verify-gate"].name, "verify-gate");
    assert.equal(
      bySlug["verify-gate"].description,
      "Checks the VM gate status before proceeding",
    );
    assert.equal(bySlug["record-skill"].name, "record-skill");
    assert.equal(
      bySlug["record-skill"].description,
      "Records a real skill load into the trace",
    );
    assert.equal(bySlug["deploy-worker"].scope, "project");
    // sorted by slug
    assert.equal(skills[0].slug, "deploy-worker");
    assert.equal(skills[1].slug, "record-skill");
    assert.equal(skills[2].slug, "verify-gate");
  } finally {
    cleanup(root);
  }
});

test("caps each skill body at 4000 chars", () => {
  const root = project();
  try {
    const longBody = "x".repeat(5000);
    makeSkill(root, "long-skill", {
      name: "long-skill",
      description: "A skill with an over-long body",
      body: longBody,
    });

    const skills = discoverSkills(root, { home: root });
    assert.equal(skills.length, 1);
    assert.equal(skills[0].body.length, MAX_SKILL_BODY);
    assert.equal(skills[0].body, "x".repeat(MAX_SKILL_BODY));
  } finally {
    cleanup(root);
  }
});

test("ignores directories without a SKILL.md and empty skills tree", () => {
  const root = project();
  try {
    // a directory with no SKILL.md must not be listed
    fs.mkdirSync(path.join(root, ".steroids", "skills", "empty-dir"), {
      recursive: true,
    });
    // a stray file at skills root must not be listed
    fs.writeFileSync(
      path.join(root, ".steroids", "skills", "not-a-skill.md"),
      "nope\n",
    );

    assert.deepEqual(discoverSkills(root, { home: root }), []);

    // missing .steroids/skills entirely returns [] without throwing
    const bare = project();
    try {
      assert.deepEqual(discoverSkills(bare, { home: bare }), []);
    } finally {
      cleanup(bare);
    }
  } finally {
    cleanup(root);
  }
});

test("discovers .agents/skills and project overrides global on duplicate slugs", () => {
  const root = project();
  const home = project();
  try {
    writeSkill(root, path.join(".agents", "skills"), "agent-only", {
      description: "from .agents",
      body: "agent body",
    });
    writeSkill(root, path.join(".agents", "skills"), "shared", {
      description: "agent copy",
      body: "agent copy body",
    });
    writeSkill(root, path.join(".steroids", "skills"), "shared", {
      description: "project copy",
      body: "project copy body",
    });
    writeSkill(home, path.join(".agents", "skills"), "global-only", {
      description: "from global .agents",
      body: "global body",
    });
    writeSkill(home, path.join(".steroids", "skills"), "global-native", {
      description: "from global .steroids",
      body: "global native body",
    });
    writeSkill(home, path.join(".agents", "skills"), "shared", {
      description: "global shared",
      body: "global shared body",
    });

    // Project scope: both project roots, .steroids wins the shared slug.
    const local = discoverSkills(root, { home });
    assert.deepEqual(
      local.map((s) => s.slug),
      ["agent-only", "shared"],
    );
    assert.equal(
      local.find((s) => s.slug === "shared").description,
      "project copy",
    );
    assert.equal(local.find((s) => s.slug === "agent-only").scope, "project");

    // All scopes: project shared still wins over both global copies.
    const all = discoverSkills(root, { home, scope: "all" });
    assert.deepEqual(
      all.map((s) => s.slug),
      ["agent-only", "global-native", "global-only", "shared"],
    );
    assert.equal(
      all.find((s) => s.slug === "shared").description,
      "project copy",
    );
    assert.equal(all.find((s) => s.slug === "global-native").scope, "global");

    // Global-only scope ignores the project.
    const global = discoverSkills(root, { home, scope: "global" });
    assert.deepEqual(
      global.map((s) => s.slug),
      ["global-native", "global-only", "shared"],
    );
    assert.equal(
      global.find((s) => s.slug === "shared").description,
      "global shared",
    );

    assert.equal(findSkill("agent-only", root, { home }).scope, "project");
    assert.equal(findSkill("global-only", root, { home }).scope, "global");
    assert.equal(
      findSkill("shared", root, { home }).path,
      path.join(root, ".steroids", "skills", "shared", "SKILL.md"),
    );
    assert.equal(findSkill("missing", root, { home }), null);
  } finally {
    cleanup(root);
    cleanup(home);
  }
});

test("skillRoots dedupes overlapping project/global directories", () => {
  // A home located inside the project makes ~/.agents/skills overlap .agents/skills.
  const root = project();
  try {
    const roots = skillRoots(root, { home: root, scope: "all" });
    const dirs = roots.map((r) => r.dir);
    assert.equal(new Set(dirs).size, dirs.length);
    assert.deepEqual(
      PROJECT_SKILL_ROOTS.map((rel) => path.join(root, rel)),
      roots.filter((r) => r.scope === "project").map((r) => r.dir),
    );
    assert.ok(GLOBAL_SKILL_ROOTS.includes(".steroids/skills"));
  } finally {
    cleanup(root);
  }
});

// --- parsing ---------------------------------------------------------------

test("parses folded/literal block descriptions, quotes, CRLF and malformed headers", () => {
  const folded = parseSkill(
    "\uFEFF---\r\nname: folded-skill\r\ndescription: >-\r\n  First line\r\n  second line.\r\nallowed-tools: Bash(git diff:*), Read\r\n---\r\nBody line 1\r\nBody line 2\r\n",
  );
  assert.equal(folded.hasFrontmatter, true);
  assert.equal(folded.name, "folded-skill");
  assert.equal(folded.description, "First line second line.");
  assert.deepEqual(folded.allowedTools, ["Bash(git diff:*)", "Read"]);
  assert.ok(folded.body.startsWith("Body line 1\nBody line 2"));

  const literal = parseSkill(
    "---\nname: lit\ndescription: |\n  line a\n  line b\n---\nbody",
  );
  assert.equal(literal.description, "line a\nline b");

  const quoted = parseSkill(
    "---\nname: \"quoted\"\ndescription: 'one-line'\n---\nbody",
  );
  assert.equal(quoted.name, "quoted");
  assert.equal(quoted.description, "one-line");

  const none = parseSkill("# No frontmatter\nbody text");
  assert.equal(none.hasFrontmatter, false);
  assert.equal(none.description, null);
  assert.equal(none.body, "");

  const unterminated = parseSkill("---\nname: broken\ndescription: nope\n");
  assert.equal(unterminated.hasFrontmatter, false);

  // Missing name falls back to the directory slug in readSkillAt; parseSkill itself reports null.
  const nameless = parseSkill("---\ndescription: only description\n---\nbody");
  assert.equal(nameless.name, null);
  assert.equal(nameless.description, "only description");
});

// --- lookup safety + trace --------------------------------------------------

test("findSkill rejects path-like names and recordSkillLoad appends trace entries", () => {
  const root = project();
  try {
    makeSkill(root, "review-pr", {
      description: "Reviews a PR",
      body: "do review",
    });
    for (const bad of [
      "../review-pr",
      "a/b",
      "/etc/passwd",
      ".",
      "..",
      "",
      null,
      undefined,
      "a b",
    ]) {
      assert.equal(findSkill(bad, root, { home: root }), null);
    }

    const tracePath = path.join(root, "state", "skill-trace.jsonl");
    const first = recordSkillLoad("review-pr", {
      session: "ses_test",
      tracePath,
      ts: "2026-12-21T00:00:00.000Z",
    });
    recordSkillLoad("review-pr", {
      session: "",
      tracePath,
      ts: "2026-12-21T00:01:00.000Z",
    });
    assert.deepEqual(first, {
      ts: "2026-12-21T00:00:00.000Z",
      name: "review-pr",
      session: "ses_test",
    });
    const rows = fs
      .readFileSync(tracePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].name, "review-pr");
    assert.equal(rows[1].session, "");
  } finally {
    cleanup(root);
  }
});

// --- CLI -------------------------------------------------------------------

test("CLI lists, shows and loads project skills with a clean HOME", () => {
  const root = project();
  const home = project();
  try {
    makeSkill(root, "review-pr", {
      description: "Reviews a pull request",
      body: "Inspect the diff end to end.",
    });
    writeSkill(home, path.join(".agents", "skills"), "global-skill", {
      description: "Global helper",
      body: "global body",
    });
    const env = { ...process.env, HOME: home };
    const cli = (...args) =>
      spawnSync(process.execPath, [RUN, "skill", ...args], {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: 20000,
      });

    const list = cli("list", "--json");
    assert.equal(list.status, 0, list.stderr);
    const listed = JSON.parse(list.stdout);
    assert.deepEqual(
      listed.map((s) => s.slug),
      ["review-pr"],
    );
    assert.equal(listed[0].description, "Reviews a pull request");

    const all = cli("list", "--all", "--json");
    assert.equal(all.status, 0, all.stderr);
    const allListed = JSON.parse(all.stdout);
    assert.deepEqual(
      allListed.map((s) => s.slug),
      ["global-skill", "review-pr"],
    );

    const globalOnly = cli("list", "--global", "--json");
    assert.equal(globalOnly.status, 0, globalOnly.stderr);
    assert.deepEqual(
      JSON.parse(globalOnly.stdout).map((s) => s.slug),
      ["global-skill"],
    );

    const show = cli("show", "review-pr", "--json");
    assert.equal(show.status, 0, show.stderr);
    const shown = JSON.parse(show.stdout);
    assert.equal(shown.name, "review-pr");
    assert.match(shown.body, /Inspect the diff end to end/);

    const load = cli("review-pr", "--session", "ses_cli_test");
    assert.equal(load.status, 0, load.stderr);
    assert.match(load.stdout, /recorded skill load: review-pr/);
    const trace = fs
      .readFileSync(
        path.join(home, ".steroids", "harness", "skill-trace.jsonl"),
        "utf8",
      )
      .trim()
      .split("\n");
    assert.equal(trace.length, 1);
    const entry = JSON.parse(trace[0]);
    assert.equal(entry.name, "review-pr");
    assert.equal(entry.session, "ses_cli_test");

    const missing = cli("not-a-real-skill");
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /no SKILL\.md/);
  } finally {
    cleanup(root);
    cleanup(home);
  }
});
