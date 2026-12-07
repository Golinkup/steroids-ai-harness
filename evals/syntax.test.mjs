// Syntax gate: every tracked .mjs file must parse. This replaces the old
// `tsc --noEmit` script, which had no tsconfig and only printed tsc's help.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['node_modules', '.git', '.harness', 'coverage']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const files = walk(ROOT);
assert.ok(files.length > 0, 'no .mjs files found to check');

test(`every .mjs file parses (${files.length} files)`, () => {
  const bad = [];
  for (const file of files) {
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(`${relative(ROOT, file)}: ${(r.stderr || '').split('\n')[0]}`);
  }
  assert.deepEqual(bad, []);
});
