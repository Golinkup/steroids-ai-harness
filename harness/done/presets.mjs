// presets.mjs — ready-made contracts for `done init --preset <name>`.
//
// A preset is data, not magic. Every check carries conditions that are evaluated
// against the real project before the contract is written, so a preset never
// writes checks that cannot possibly run:
//   { "if": "uv.lock" }                 path (or array of paths) that MUST exist
//   { "if_any": ["tests", "test"] }     at least one path must exist
//   { "unless": "uv.lock" }             none of these paths may exist
//   { "script": "lint" }                package.json has that npm script (and it is not the npm placeholder)
// Conditions are stripped from the written checks; what is left is an ordinary contract.

import fs from "node:fs";
import path from "node:path";

export const PRESETS = {
  node: {
    goal: "Node app: lint, tests, build — the checks npm itself announces",
    checks: [
      { script: "lint", run: "npm run lint" },
      { script: "test", run: "npm test" },
      { script: "build", run: "npm run build" },
    ],
  },
  nextjs: {
    goal: "Next.js app: lint, tests, production build, and the page actually renders",
    checks: [
      { script: "lint", run: "npm run lint" },
      { script: "test", run: "npm test" },
      { script: "build", run: "npm run build" },
      {
        if_any: ["next.config.js", "next.config.mjs", "next.config.ts"],
        type: "web", url: "http://localhost:3000", start: "npm run start",
        assert: { non_empty: true },
      },
    ],
  },
  "python-uv": {
    goal: "Python project managed with uv: locked sync and a green test suite",
    checks: [
      { if: "uv.lock", run: "uv sync --frozen" },
      { if: ["uv.lock", "tests"], run: "uv run pytest -q" },
      { if_any: ["tests", "test"], unless: "uv.lock", run: "python3 -m pytest -q" },
    ],
  },
  rust: {
    goal: "Rust crate: the test suite compiles and passes",
    checks: [{ if: "Cargo.toml", run: "cargo test --quiet" }],
  },
};

export const availablePresets = () => Object.keys(PRESETS);

/** npm's `npm init` placeholder must never count as a real test script. */
function hasScript(root, name) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts || {};
    return typeof s[name] === "string" && s[name].trim() && !/no test specified/i.test(s[name]);
  } catch { return false; }
}

/** Expand one preset into { goal, checks } for this project, or { error }. Never throws. */
export function expandPreset(name, root) {
  const p = PRESETS[name];
  if (!p) return { error: `unknown preset "${name}" (available: ${availablePresets().join(", ")})` };
  const has = (f) => fs.existsSync(path.join(root, f));
  const ok = (c) =>
    (c.if ? (Array.isArray(c.if) ? c.if : [c.if]).every(has) : true)
    && (c.if_any ? c.if_any.some(has) : true)
    && (c.unless ? !(Array.isArray(c.unless) ? c.unless : [c.unless]).some(has) : true)
    && (c.script ? hasScript(root, c.script) : true);
  const checks = p.checks.filter(ok).map(({ if: _i, if_any: _a, unless: _u, script: _s, ...rest }) => rest);
  if (!checks.length) {
    return { error: `preset "${name}" matched nothing in this project (all of its conditions failed). Use done init with explicit --check flags, or autodetect.` };
  }
  return { goal: p.goal, checks };
}
