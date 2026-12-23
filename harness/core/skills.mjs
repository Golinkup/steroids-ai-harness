// Skill discovery for the harness: project `.steroids/skills` and
// `.agents/skills`, plus the deployed global roots (`~/.agents/skills`,
// `~/.config/opencode/skills`, `~/.claude/skills`).
//
// SKILL.md layout (frontmatter `name` + `description` + optional
// `allowed-tools`, body capped at 4000 chars) follows the conventions used by
// OpenCode / Claude Code and the Steroids product docs. Zero dependencies —
// Node builtins only. A skill is only "loaded" when `recordSkillLoad` appends
// it to the trace; that trace is the only skill evidence laya-rate accepts.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_SKILL_BODY = 4000;

// Project-local roots, highest precedence first.
export const PROJECT_SKILL_ROOTS = [".steroids/skills", ".agents/skills"];
// Global roots, in fallback order: Steroids' own user root first, then the
// external agent skill roots the old `run.mjs skill` command accepted.
export const GLOBAL_SKILL_ROOTS = [
  ".steroids/skills",
  ".agents/skills",
  ".config/opencode/skills",
  ".claude/skills",
];

const defaultHome = () => process.env.HOME || os.homedir();

/**
 * Parse a SKILL.md document. Frontmatter is optional; when absent or
 * unterminated the body is empty and metadata is null (discovery still lists
 * the slug so a malformed skill is visible instead of silently missing).
 */
export function parseSkill(text, { maxBody = MAX_SKILL_BODY } = {}) {
  const src = String(text ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n");
  const lines = src.split("\n");
  const empty = {
    name: null,
    description: null,
    allowedTools: [],
    body: "",
    hasFrontmatter: false,
  };
  if (lines[0].trim() !== "---") return empty;
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") {
      close = i;
      break;
    }
  }
  if (close === -1) return empty;
  const meta = {};
  for (let i = 1; i < close; i += 1) {
    const m = lines[i].match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const raw = m[2].trim();
    const blockStyle = /^([>|])[+-]?$/.exec(raw);
    if (blockStyle) {
      // YAML-style folded (`>`) / literal (`|`) scalars: `.agents/skills`
      // commonly uses `description: >` for multi-line trigger text. Consume
      // the indented continuation lines and fold them instead of keeping ">".
      const chunk = [];
      let j = i + 1;
      while (j < close && (lines[j].trim() === "" || /^\s/.test(lines[j]))) {
        chunk.push(lines[j]);
        j += 1;
      }
      const indents = chunk
        .filter((line) => line.trim() !== "")
        .map((line) => /^\s*/.exec(line)[0].length);
      const indent = indents.length ? Math.min(...indents) : 0;
      const content = chunk.map((line) =>
        line.trim() === "" ? "" : line.slice(indent),
      );
      if (blockStyle[1] === ">") {
        const paragraphs = [];
        let current = [];
        for (const line of content) {
          if (line.trim() === "") {
            if (current.length) {
              paragraphs.push(current.join(" "));
              current = [];
            }
          } else {
            current.push(line.trim());
          }
        }
        if (current.length) paragraphs.push(current.join(" "));
        meta[key] = paragraphs.join("\n").trim();
      } else {
        meta[key] = content.join("\n").trim();
      }
      i = j - 1;
      continue;
    }
    meta[key] = raw.replace(/^["']|["']$/g, "");
  }
  const body = lines
    .slice(close + 1)
    .join("\n")
    .slice(0, maxBody);
  const tools = (meta["allowed-tools"] || meta["allowed_tools"] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    name: meta.name || null,
    description: meta.description || null,
    allowedTools: tools,
    body,
    hasFrontmatter: true,
  };
}

/**
 * Ordered list of `{ dir, scope }` skill roots for a project.
 * `scope`: "project" (default), "global", or "all".
 */
export function skillRoots(
  root = process.cwd(),
  { home = defaultHome(), scope = "project" } = {},
) {
  const base = path.resolve(root);
  const homeDir = path.resolve(home);
  const out = [];
  if (scope === "project" || scope === "all") {
    for (const rel of PROJECT_SKILL_ROOTS)
      out.push({ dir: path.join(base, rel), scope: "project" });
  }
  if (scope === "global" || scope === "all") {
    for (const rel of GLOBAL_SKILL_ROOTS)
      out.push({ dir: path.join(homeDir, rel), scope: "global" });
  }
  const seen = new Set();
  return out.filter(({ dir }) => {
    const key = path.resolve(dir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readSkillAt(dir, slug, scope, maxBody) {
  const file = path.join(dir, slug, "SKILL.md");
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const parsed = parseSkill(text, { maxBody });
  return {
    slug,
    name: parsed.name ?? slug,
    description: parsed.description,
    allowedTools: parsed.allowedTools,
    body: parsed.body,
    path: file,
    scope,
  };
}

/**
 * Discover skills under the selected roots. Earlier roots win on duplicate
 * slugs, so a project skill overrides a global skill of the same name.
 * Result is sorted by slug.
 */
export function discoverSkills(root = process.cwd(), options = {}) {
  const {
    home = defaultHome(),
    scope = "project",
    maxBody = MAX_SKILL_BODY,
  } = options;
  const out = [];
  const seen = new Set();
  for (const { dir, scope: rootScope } of skillRoots(root, { home, scope })) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    entries.sort();
    for (const slug of entries) {
      if (seen.has(slug)) continue;
      const skill = readSkillAt(dir, slug, rootScope, maxBody);
      if (!skill) continue;
      seen.add(slug);
      out.push(skill);
    }
  }
  out.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return out;
}

/**
 * Find one skill by name. Searches project roots first, then global roots.
 * Rejects path-like names so callers can't traverse outside a skill root.
 * Returns null when not found.
 */
export function findSkill(name, root = process.cwd(), options = {}) {
  const { home = defaultHome(), maxBody = MAX_SKILL_BODY } = options;
  if (
    typeof name !== "string" ||
    !/^[A-Za-z0-9._-]+$/.test(name) ||
    name === "." ||
    name === ".."
  ) {
    return null;
  }
  for (const { dir, scope } of skillRoots(root, { home, scope: "all" })) {
    const skill = readSkillAt(dir, name, scope, maxBody);
    if (skill) return skill;
  }
  return null;
}

// --- import / export (A12) -------------------------------------------------
//
// A bundle is a portable JSON document: { format: "steroids-skill-v1",
// skill: { slug, name, description, frontmatter, body } }. Export reads a
// discovered skill (project roots first, then global); import validates the
// bundle, renders a fresh SKILL.md, and writes it under a project-relative
// target. Both directions are fail-closed: unknown skills, bad slugs, bad
// frontmatter and targets that escape the project root are errors, never
// silent no-ops.

export const SKILL_BUNDLE_FORMAT = "steroids-skill-v1";

const SAFE_SLUG = /^[A-Za-z0-9._-]+$/;

function isSafeSlug(value) {
  return (
    typeof value === "string" &&
    SAFE_SLUG.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function validateBundle(bundle) {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    throw new Error("invalid skill bundle: expected an object");
  }
  if (bundle.format !== SKILL_BUNDLE_FORMAT) {
    throw new Error(
      `unsupported skill bundle format: ${JSON.stringify(bundle.format)} (expected ${SKILL_BUNDLE_FORMAT})`,
    );
  }
  if (!bundle.skill || typeof bundle.skill !== "object" || Array.isArray(bundle.skill)) {
    throw new Error("invalid skill bundle: skill must be an object");
  }
  return bundle;
}

function normalizeBundleSkill(bundle) {
  const raw = validateBundle(bundle).skill;
  const slug = raw.slug;
  if (!isSafeSlug(slug)) {
    throw new Error(`invalid skill slug: ${JSON.stringify(slug)}`);
  }
  const name = raw.name ?? slug;
  if (typeof name !== "string" || !name.trim() || /[\r\n]/.test(name)) {
    throw new Error(`invalid skill name for "${slug}"`);
  }
  const description = raw.description ?? "";
  if (typeof description !== "string") {
    throw new Error(`invalid skill description for "${slug}"`);
  }
  const body = raw.body ?? "";
  if (typeof body !== "string") {
    throw new Error(`invalid skill body for "${slug}"`);
  }
  const extra = {};
  const fm = raw.frontmatter;
  if (fm && typeof fm === "object" && !Array.isArray(fm)) {
    for (const [key, value] of Object.entries(fm)) {
      const k = key.toLowerCase();
      if (!/^[a-z0-9_-]+$/.test(k) || k === "name" || k === "description") continue;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        extra[k] = String(value);
      } else if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
        extra[k] = value.join(", ");
      }
    }
  }
  return {
    slug,
    name: name.trim(),
    description: description.trim(),
    body: body.slice(0, MAX_SKILL_BODY),
    frontmatter: {
      name: name.trim(),
      description: description.trim(),
      ...extra,
    },
  };
}

function renderSkillDoc(skill) {
  const lines = ["---"];
  for (const [key, value] of Object.entries(skill.frontmatter)) {
    const text = String(value);
    if (text.includes("\n")) {
      if (text.split("\n").some((line) => line.trim() === "---")) {
        throw new Error(`invalid skill frontmatter for "${skill.slug}": value contains a --- line`);
      }
      lines.push(`${key}: |`);
      for (const line of text.split("\n")) lines.push(`  ${line}`);
    } else {
      lines.push(`${key}: ${text}`);
    }
  }
  lines.push("---");
  const doc = `${lines.join("\n")}\n${skill.body}`;
  const parsed = parseSkill(doc);
  if (!parsed.hasFrontmatter || parsed.name !== skill.name) {
    throw new Error(`invalid skill bundle: frontmatter for "${skill.slug}" does not parse`);
  }
  if ((parsed.description ?? "") !== skill.description) {
    throw new Error(`invalid skill bundle: description for "${skill.slug}" does not parse`);
  }
  return doc;
}

function bundleFromSkillFile(slug, file) {
  const parsed = parseSkill(fs.readFileSync(file, "utf8"));
  if (!parsed.hasFrontmatter) {
    throw new Error(`SKILL.md has no valid frontmatter: ${file}`);
  }
  const frontmatter = { name: parsed.name ?? slug, description: parsed.description ?? "" };
  if (parsed.allowedTools.length) {
    frontmatter["allowed-tools"] = parsed.allowedTools.join(", ");
  }
  return {
    format: SKILL_BUNDLE_FORMAT,
    skill: {
      slug,
      name: parsed.name ?? slug,
      description: parsed.description ?? "",
      frontmatter,
      body: parsed.body,
    },
  };
}

function pluginSkillFiles(dir) {
  const skillsDir = path.join(dir, "skills");
  if (isDirectory(skillsDir)) {
    return fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        slug: entry.name,
        file: path.join(skillsDir, entry.name, "SKILL.md"),
      }))
      .filter(({ file }) => isFile(file))
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  }
  const single = path.join(dir, "SKILL.md");
  if (isFile(single)) return [{ slug: path.basename(dir), file: single }];
  return [];
}

function loadBundleInput(input) {
  if (typeof input !== "string") {
    return { items: [{ bundle: validateBundle(input) }], fromDirectory: false };
  }
  const abs = path.resolve(input);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new Error(`skill bundle not found: ${abs}`);
  }
  if (stat.isDirectory()) {
    const files = pluginSkillFiles(abs);
    if (!files.length) {
      throw new Error(`no skills found in plugin directory: ${abs}`);
    }
    return { items: files, fromDirectory: true };
  }
  if (!stat.isFile()) throw new Error(`skill bundle is not a file: ${abs}`);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch (e) {
    throw new Error(`invalid skill bundle JSON: ${abs}: ${e.message}`);
  }
  return { items: [{ bundle: validateBundle(parsed) }], fromDirectory: false };
}

function resolveImportTarget(root, target) {
  const base = path.resolve(root);
  if (typeof target !== "string" || !target.trim()) {
    throw new Error("invalid import target: expected a non-empty path");
  }
  const destRoot = path.resolve(base, target);
  const rel = path.relative(base, destRoot);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`import target escapes project root: ${target}`);
  }
  return { base, destRoot };
}

function inspectDestination(destRoot, slug) {
  const dir = path.join(destRoot, slug);
  const rel = path.relative(destRoot, dir);
  if (rel !== slug || path.isAbsolute(rel)) {
    throw new Error(`invalid skill destination for "${slug}"`);
  }
  const file = path.join(dir, "SKILL.md");
  let dirExists = false;
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to import through symlink: ${dir}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`skill destination is not a directory: ${dir}`);
    }
    dirExists = true;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  let exists = false;
  if (dirExists) {
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink()) {
        throw new Error(`refusing to overwrite symlink: ${file}`);
      }
      if (!st.isFile()) {
        throw new Error(`skill destination is not a file: ${file}`);
      }
      exists = true;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  return { dir, file, exists };
}

/**
 * Export one discovered skill as a portable `steroids-skill-v1` bundle.
 * Project roots win over global roots (same lookup as `findSkill`). When
 * `out` is given the JSON is also written there (relative paths resolve
 * against `root`). Throws for unknown skills, path-like names and unsupported
 * formats.
 */
export function exportSkill(
  name,
  { root = process.cwd(), home = defaultHome(), format = "json", out } = {},
) {
  if (format !== "json") {
    throw new Error(`unsupported skill export format: ${format} (expected json)`);
  }
  if (!isSafeSlug(name)) {
    throw new Error(`invalid skill name: ${JSON.stringify(name)}`);
  }
  const found = findSkill(name, root, { home });
  if (!found) throw new Error(`unknown skill: ${name}`);
  const frontmatter = {
    name: found.name,
    description: found.description ?? "",
  };
  if (found.allowedTools.length) {
    frontmatter["allowed-tools"] = found.allowedTools.join(", ");
  }
  const bundle = {
    format: SKILL_BUNDLE_FORMAT,
    skill: {
      slug: found.slug,
      name: found.name,
      description: found.description,
      frontmatter,
      body: found.body,
    },
  };
  if (out) {
    const file = path.resolve(root, out);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`);
  }
  return bundle;
}

/**
 * Import one bundle (object or JSON file) or a plugin directory containing
 * `skills/<slug>/SKILL.md`. Writes `<root>/<target>/<slug>/SKILL.md` after
 * re-rendering and re-parsing the frontmatter. Existing destinations are
 * conflicts unless `overwrite`; `dryRun` reports without writing. Throws for
 * invalid/missing bundles, unsafe slugs and targets that escape `root`.
 */
export function importSkills(
  bundleOrPath,
  {
    root = process.cwd(),
    target = ".steroids/skills",
    overwrite = false,
    dryRun = false,
  } = {},
) {
  const { destRoot } = resolveImportTarget(root, target);
  const { items, fromDirectory } = loadBundleInput(bundleOrPath);
  const result = { imported: [], skipped: [], conflicts: [] };
  for (const item of items) {
    let skill;
    try {
      const bundle = item.bundle ?? bundleFromSkillFile(item.slug, item.file);
      skill = normalizeBundleSkill(bundle);
      const doc = renderSkillDoc(skill);
      const dest = inspectDestination(destRoot, skill.slug);
      if (dest.exists && !overwrite) {
        result.conflicts.push({ slug: skill.slug, path: dest.file, reason: "exists" });
        continue;
      }
      if (!dryRun) {
        fs.mkdirSync(dest.dir, { recursive: true });
        fs.writeFileSync(dest.file, doc);
      }
      result.imported.push({ slug: skill.slug, path: dest.file });
    } catch (e) {
      if (!fromDirectory) throw e;
      result.skipped.push({
        slug: item.slug ?? item.bundle?.skill?.slug ?? null,
        reason: e.message,
      });
    }
  }
  return result;
}

export function defaultSkillTrace(home = defaultHome()) {
  return path.join(home, ".steroids/harness/skill-trace.jsonl");
}

/**
 * Append one skill load to the trace. This is the load action itself — see
 * `run.mjs skill <name>` and the MCP `skill_load` tool.
 */
export function recordSkillLoad(name, { session = "", tracePath, ts } = {}) {
  const file = tracePath || defaultSkillTrace();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entry = { ts: ts || new Date().toISOString(), name, session };
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  return entry;
}
