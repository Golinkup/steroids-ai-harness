import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isBuiltin } from "node:module";

// The bare specifiers imported by `source`: anything that is not a relative
// path, not an absolute path, and not a Node builtin (with or without the
// node: prefix — `readline` is a builtin, not a dependency).
export function bareSpecifiers(source) {
  const found = [];
  const pattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1] ?? match[2] ?? match[3];
    if (!specifier.startsWith(".") && !specifier.startsWith("/") && !isBuiltin(specifier)) found.push(specifier);
  }
  return found;
}

function repoRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (fs.existsSync(path.join(dir, "package.json")) && fs.existsSync(path.join(dir, "harness"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("could not find the repository root");
    dir = parent;
  }
}

function mjsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? mjsFiles(full) : full.endsWith(".mjs") ? [full] : [];
  });
}

const FORMS = [
  'import x from "lodash";',
  'import { a, b } from "lodash";',
  'import "lodash";',
  'export { a } from "lodash";',
  'require("lodash");',
  'import("lodash");',
];

for (const [index, form] of FORMS.entries()) {
  test(`form ${index + 1} is detected: ${form}`, () => {
    assert.ok(bareSpecifiers(form).includes("lodash"), `not detected in: ${form}`);
  });
}

test("relative, absolute and node: specifiers are not bare", () => {
  assert.deepEqual(bareSpecifiers('import a from "node:fs"; import b from "readline"; import c from "./local.mjs"; import d from "../up/other.mjs"; import e from "/absolute/path.mjs";'), []);
});

test("the harness imports nothing bare", () => {
  const root = repoRoot();
  for (const file of mjsFiles(path.join(root, "harness"))) {
    assert.deepEqual(bareSpecifiers(fs.readFileSync(file, "utf8")), [], `${path.relative(root, file)} imports a bare specifier`);
  }
});
