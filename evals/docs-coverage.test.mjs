// Docs coverage guard (ROADMAP Z3): every top-level command dispatched by
// harness/run.mjs has a Reference entry; repo-relative paths named in the
// owned docs exist; `npm run <script>` references and package.json bin
// targets exist; owned docs carry no absolute /home/ paths; VERSION agrees
// with package.json and has a release note. Existing links/anchors are
// covered by evals/docs.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OWNED_DOCS = [
  'ROADMAP.md',
  'CHANGELOG.md',
  'README.md',
  'INSTALL.md',
  'docs/reference.md',
  'docs/guides.md',
  'docs/RELEASE-v0.1.4.md',
  'docs/inventory-2026-12-11.md',
];
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const PKG = JSON.parse(read('package.json'));

function codeTokens(text) {
  const out = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    for (let tok of m[1].split(/\s+/)) {
      tok = tok.replace(/^[("[]+|[).,;:]+$/g, '');
      if (tok) out.push(tok);
    }
  }
  return out;
}

test('every top-level run.mjs command has a Reference entry', () => {
  const run = read('harness/run.mjs');
  const commands = [...run.matchAll(/^\s*case "([^"]+)":/gm)]
    .map((m) => m[1])
    .filter((c) => !['help', '--help', '-h'].includes(c));
  assert.ok(commands.length > 10, 'run.mjs dispatch parsed');
  const ref = read('docs/reference.md');
  const missing = commands.filter((c) => !ref.includes(`\n## ${c}\n`));
  assert.deepEqual(missing, [], 'commands missing a Reference entry: ' + missing.join(', '));
});

test('repo-relative paths named in owned docs exist', () => {
  const prefixes = /^(harness|evals|scripts|examples|bin|infra|completions|plugins|agents|docs|tests)\//;
  const bad = [];
  for (const file of OWNED_DOCS) {
    for (const tok of codeTokens(read(file))) {
      if (!prefixes.test(tok)) continue;
      if (/[*<>{}|]|\.\.\.|…|\$\{/.test(tok)) continue; // placeholders/globs
      const rel = tok.split('#')[0].replace(/\/+$/, '');
      if (rel && !existsSync(path.join(ROOT, rel))) bad.push(`${file} -> ${tok}`);
    }
  }
  assert.deepEqual([...new Set(bad)], [], 'paths referenced in docs but missing on disk:\n' + bad.join('\n'));
});

test('npm run references and package.json bin targets exist', () => {
  const scripts = PKG.scripts || {};
  // Target-project examples ("auto-detects `npm run build`") are not harness scripts.
  const PROJECT_SCRIPTS = new Set(['build', 'dev', 'start', 'test', 'serve', 'preview']);
  const badScripts = [];
  for (const file of OWNED_DOCS) {
    for (const m of read(file).matchAll(/npm run ([A-Za-z0-9:_-]+)/g)) {
      if (PROJECT_SCRIPTS.has(m[1])) continue;
      if (!Object.prototype.hasOwnProperty.call(scripts, m[1])) badScripts.push(`${file} -> npm run ${m[1]}`);
    }
  }
  assert.deepEqual(badScripts, [], 'npm scripts referenced in docs but missing from package.json:\n' + badScripts.join('\n'));

  const bins = typeof PKG.bin === 'string' ? [PKG.bin] : Object.values(PKG.bin || {});
  assert.ok(bins.length > 0, 'package.json declares a bin');
  const badBins = bins.filter((b) => !existsSync(path.join(ROOT, b)));
  assert.deepEqual(badBins, [], 'package.json bin targets missing: ' + badBins.join(', '));
});

test('owned docs carry no absolute home paths', () => {
  const bad = OWNED_DOCS.filter((f) => read(f).includes('/home/'));
  assert.deepEqual(bad, [], 'absolute /home/ paths in: ' + bad.join(', '));
});

test('VERSION agrees with package.json and has a release note', () => {
  const version = read('VERSION').trim();
  assert.equal(version, `v${PKG.version}`, 'VERSION must be v<package.json version>');
  assert.ok(existsSync(path.join(ROOT, `docs/RELEASE-${version}.md`)), `docs/RELEASE-${version}.md exists`);
});
