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
