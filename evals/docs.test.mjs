// Docs guard: every relative link/anchor in a published doc must resolve,
// no stale absolute home paths, and every top-level harness command must
// have a Reference entry (heading = command name, so anchors stay stable).
// Published docs = root *.md + docs/**.md + agents/**.md (recursive) +
// examples/recipes/README.md. Queued-task snapshots under scripts/queue/
// are historical records, not published docs, and are excluded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function publishedDocs() {
  const files = [];
  for (const f of readdirSync(ROOT)) {
    if (f.endsWith('.md')) files.push(path.join(ROOT, f));
  }
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.name.endsWith('.md')) files.push(abs);
    }
  };
  for (const dir of ['docs', 'agents']) {
    const abs = path.join(ROOT, dir);
    if (existsSync(abs)) walk(abs);
  }
  const recipes = path.join(ROOT, 'examples/recipes/README.md');
  if (existsSync(recipes)) files.push(recipes);
  return files.sort();
}

function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N} -]/gu, '')
    .replace(/ /g, '-');
}

function anchorsOf(file) {
  const anchors = new Set();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^#{1,6}\s+(.*)$/);
    if (m) anchors.add(slug(m[1]));
  }
  return anchors;
}

const DOCS = publishedDocs();

test('every relative link and anchor in published docs resolves', () => {
  const broken = [];
  for (const file of DOCS) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const raw = m[1].replace(/^<|>$/g, '');
      if (/^(https?:|mailto:)/.test(raw)) continue;
      const [targetPath, anchor] = raw.split('#');
      const target = targetPath
        ? path.resolve(path.dirname(file), decodeURIComponent(targetPath))
        : file;
      const rel = path.relative(ROOT, file);
      if (!existsSync(target)) {
        broken.push(`${rel} -> ${raw} (missing file)`);
        continue;
      }
      if (anchor && statSync(target).isFile() && target.endsWith('.md')) {
        if (!anchorsOf(target).has(slug(decodeURIComponent(anchor).replace(/-/g, ' ')) ) &&
            !anchorsOf(target).has(decodeURIComponent(anchor))) {
          broken.push(`${rel} -> ${raw} (missing anchor)`);
        }
      }
    }
  }
  assert.deepEqual(broken, [], 'broken doc links:\n' + broken.join('\n'));
});

test('no stale absolute home paths in published docs or domain rules', () => {
  const files = [...DOCS, path.join(ROOT, 'harness/core/rules-domain.md')];
  const bad = [];
  for (const file of files) {
    if (readFileSync(file, 'utf8').includes('/Users/')) {
      bad.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual(bad, [], 'stale /Users/ paths in: ' + bad.join(', '));
});

test('reference covers every top-level command', () => {
  const reference = readFileSync(path.join(ROOT, 'docs/reference.md'), 'utf8');
  const commands = [
    'done', 'gate', 'status', 'evidence', 'check', 'lessons', 'context',
    'memory', 'probe', 'eval', 'sessions', 'pin', 'graph', 'resume',
    'server', 'mcp:capabilities', 'mcp:inspect', 'tools', 'browser',
    'craft', 'compare', 'skill', 'doctor',
  ];
  const missing = commands.filter((c) => !reference.includes(`\n## ${c}\n`));
  assert.deepEqual(missing, [], 'commands missing a Reference entry: ' + missing.join(', '));
});

test('run.mjs --help points at docs that exist', () => {
  const run = readFileSync(path.join(ROOT, 'harness/run.mjs'), 'utf8');
  assert.ok(run.includes('docs/ADVANCED.md'), '--help must point at docs/ADVANCED.md');
  assert.ok(run.includes('docs/reference.md'), '--help must point at docs/reference.md');
});
