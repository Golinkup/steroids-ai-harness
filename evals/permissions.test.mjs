// Permission path rules: deny-by-default, protected paths always denied.
// Uses only node:test and node:fs (plus stdlib path/os/assert).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// WAVE-8 REAL PIN: the allow/deny/ask evaluator below is PINS-PLANNED (no repo
// module implements it) and its local PROTECTED list had DRIFTED from the real
// denylist. The real enforcement is pinned here instead: harness/denylist.mjs.
import { isProtectedPath, blockedCommandReason } from '../harness/denylist.mjs';

test('REAL denylist protects secrets paths (wave-8 real pin)', () => {
  assert.ok(isProtectedPath('/home/x/.env'));
  assert.ok(isProtectedPath('secrets/key.pem'));
  assert.ok(isProtectedPath('/home/x/.ssh/id_rsa'));
  assert.ok(!isProtectedPath('docs/readme.md'));
  assert.ok(blockedCommandReason('cat /home/x/.env'));
});

// Paths that must never be allowed, regardless of any allow/ask rules.
const PROTECTED = ['.env', '.env.*', 'secrets/**', '**/secrets/**', '.ssh/**', 'id_rsa', 'id_rsa.*'];

function escapeRegExp(p) {
  return p.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

// Simple glob matcher: `**` matches anything, `*` matches within one segment.
// A `*` inside a segment is also a wildcard (e.g. `.env.*` matches `.env.local`).
function match(pattern, path) {
  const parts = pattern.split('/');
  let re = '';
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === '**') {
      re += '.*';
    } else {
      re += p.split('*').map(escapeRegExp).join('[^/]+');
    }
    if (i < parts.length - 1) re += '/';
  }
  return new RegExp('^' + re + '$').test(path);
}

// Deny-by-default evaluator. Returns 'allowed' | 'denied'.
function evaluate(relPath, rules) {
  const allow = rules.allow || [];
  const deny = rules.deny || [];

  // Protected paths are always denied, even when also listed in allow/ask.
  for (const pat of PROTECTED) {
    if (match(pat, relPath)) return 'denied';
  }
  // Explicit deny takes precedence over allow.
  for (const pat of deny) {
    if (match(pat, relPath)) return 'denied';
  }
  // Explicit allow grants access.
  for (const pat of allow) {
    if (match(pat, relPath)) return 'allowed';
  }
  // Deny-by-default: nothing matched → denied.
  return 'denied';
}

function makeRules(dir, rules) {
  const path = join(dir, 'rules.json');
  writeFileSync(path, JSON.stringify(rules, null, 2));
  return JSON.parse(readFileSync(path, 'utf8'));
}

test('protected paths are always denied even when listed in allow', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perm-test-'));
  try {
    const rules = makeRules(dir, {
      allow: ['.env', 'secrets/*', 'id_rsa'],
      deny: [],
      ask: [],
    });
    assert.equal(evaluate('.env', rules), 'denied');
    assert.equal(evaluate('.env.production', rules), 'denied');
    assert.equal(evaluate('secrets/key.json', rules), 'denied');
    assert.equal(evaluate('secrets/nested/token', rules), 'denied');
    assert.equal(evaluate('id_rsa', rules), 'denied');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicitly allowed paths pass while others are denied by default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perm-test-'));
  try {
    const rules = makeRules(dir, {
      allow: ['src/*', 'config/*.json', 'public/**'],
      deny: [],
      ask: [],
    });
    assert.equal(evaluate('src/app.js', rules), 'allowed');
    // `*` matches within one segment only, so nested files are not matched by `src/*`.
    assert.equal(evaluate('src/lib/util.js', rules), 'denied');
    assert.equal(evaluate('config/database.json', rules), 'allowed');
    assert.equal(evaluate('public/assets/logo.svg', rules), 'allowed');
    // deny-by-default: anything not matched by an allow rule is denied.
    assert.equal(evaluate('src/', rules), 'denied');
    assert.equal(evaluate('config/database.yml', rules), 'denied');
    assert.equal(evaluate('README.md', rules), 'denied');
    assert.equal(evaluate('secrets/key.json', rules), 'denied');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deny rules override allow rules and unknown paths are denied by default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perm-test-'));
  try {
    const rules = makeRules(dir, {
      allow: ['**'],
      deny: ['secrets/**', '.env'],
      ask: [],
    });
    assert.equal(evaluate('README.md', rules), 'allowed');
    assert.equal(evaluate('src/deep/nested/file.js', rules), 'allowed');
    assert.equal(evaluate('secrets/key.json', rules), 'denied');
    assert.equal(evaluate('.env', rules), 'denied');
    assert.equal(evaluate('.env.local', rules), 'denied');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
