// X6: `steroids init-all` — per-package contracts + root contract of contracts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadContract } from '../harness/done/contract.mjs';
import {
  RUN_MJS, discoverPackages, packageChecks, packageContract, rootContract, initAll, cmdInitAll,
} from '../harness/cli/init-all.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-init-all-'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function monorepo() {
  const root = tempDir();
  writeJson(path.join(root, 'package.json'), {
    name: 'mono-root',
    private: true,
    workspaces: ['packages/*'],
  });
  writeJson(path.join(root, 'packages', 'alpha', 'package.json'), {
    name: '@mono/alpha',
    version: '1.0.0',
    scripts: { test: 'node --test test.mjs', lint: 'node -e "process.exit(0)"' },
  });
  fs.writeFileSync(path.join(root, 'packages', 'alpha', 'test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n");
  writeJson(path.join(root, 'packages', 'beta', 'package.json'), {
    name: '@mono/beta',
    scripts: { build: 'node -e "process.exit(0)"', 'type-check': 'node -e "process.exit(0)"' },
  });
  writeJson(path.join(root, 'packages', 'gamma', 'package.json'), { name: '@mono/gamma', version: '0.0.1' });
  // Not a workspace: ignored by the pattern, and node_modules ignored entirely.
  writeJson(path.join(root, 'tools', 'outside', 'package.json'), { name: 'outside' });
  writeJson(path.join(root, 'packages', 'alpha', 'node_modules', 'dep', 'package.json'), { name: 'dep' });
  return root;
}

test('discoverPackages expands workspaces and ignores node_modules/non-workspace dirs', () => {
  const root = monorepo();
  const packages = discoverPackages(root);
  assert.deepEqual(packages.map((p) => p.rel), ['packages/alpha', 'packages/beta', 'packages/gamma']);
  assert.deepEqual(packages.map((p) => p.pkg.name), ['@mono/alpha', '@mono/beta', '@mono/gamma']);
});

test('discoverPackages falls back to walking nested package.json dirs without workspaces', () => {
  const root = tempDir();
  writeJson(path.join(root, 'package.json'), { name: 'plain-root' });
  writeJson(path.join(root, 'services', 'api', 'package.json'), { name: 'api', scripts: { test: 'node -e "process.exit(0)"' } });
  writeJson(path.join(root, 'web', 'package.json'), { name: 'web' });
  writeJson(path.join(root, 'web', 'node_modules', 'x', 'package.json'), { name: 'x' });
  assert.deepEqual(discoverPackages(root).map((p) => p.rel), ['services/api', 'web']);
});

test('discoverPackages reads pnpm-workspace.yaml patterns', () => {
  const root = tempDir();
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n  - packages/*\n");
  writeJson(path.join(root, 'apps', 'site', 'package.json'), { name: 'site' });
  writeJson(path.join(root, 'packages', 'lib', 'package.json'), { name: 'lib' });
  writeJson(path.join(root, 'other', 'pkg', 'package.json'), { name: 'other' });
  assert.deepEqual(discoverPackages(root).map((p) => p.rel), ['apps/site', 'packages/lib']);
});

test('packageChecks derives test/lint/typecheck/build and a package-json fallback', () => {
  const full = packageChecks({
    name: '@x/full',
    scripts: { test: 'node --test', lint: 'eslint .', typecheck: 'tsc --noEmit', build: 'tsc' },
  });
  assert.deepEqual(full.map((c) => c.id), ['test', 'lint', 'typecheck', 'build']);
  assert.deepEqual(full.map((c) => c.run), ['npm test', 'npm run lint', 'npm run typecheck', 'npm run build']);
  assert.ok(full.every((c) => c.expect.exit === 0));

  const empty = packageChecks({ name: 'empty', scripts: {} });
  assert.equal(empty.length, 1);
  assert.equal(empty[0].id, 'package-json');
  assert.match(empty[0].run, /^node -e '/);
  assert.match(empty[0].run, /empty/);

  const placeholder = packageChecks({ name: 'p', scripts: { test: 'echo "Error: no test specified" && exit 1' } });
  assert.deepEqual(placeholder.map((c) => c.id), ['package-json']);
});

test('initAll writes per-package contracts and a root contract of contracts', () => {
  const root = monorepo();
  const result = initAll({ root });
  assert.equal(result.packages.length, 3);
  assert.ok(result.packages.every((p) => p.written));
  assert.equal(result.rootContract.written, true);
  assert.equal(result.rootContract.checks.length, 3);
  assert.deepEqual(result.rootContract.checks.map((c) => c.cwd), ['packages/alpha', 'packages/beta', 'packages/gamma']);
  assert.deepEqual(result.rootContract.checks.map((c) => c.id), ['pkg-packages-alpha', 'pkg-packages-beta', 'pkg-packages-gamma']);

  const alpha = loadContract(path.join(root, 'packages', 'alpha'));
  assert.equal(alpha.ok, true);
  assert.deepEqual(alpha.contract.checks.map((c) => c.id), ['test', 'lint']);
  const beta = loadContract(path.join(root, 'packages', 'beta'));
  assert.deepEqual(beta.contract.checks.map((c) => c.id), ['typecheck', 'build']);
  const gamma = loadContract(path.join(root, 'packages', 'gamma'));
  assert.deepEqual(gamma.contract.checks.map((c) => c.id), ['package-json']);

  const rootLoaded = loadContract(root);
  assert.equal(rootLoaded.ok, true, rootLoaded.errors.join('; '));
  assert.equal(rootLoaded.contract.checks.length, 3);
  assert.ok(rootLoaded.contract.checks.every((c) => c.cwd && c.run.includes('done verify --json')));
  assert.equal(fs.existsSync(path.join(root, 'tools', 'outside', 'steroids.contract.json')), false);
});

test('initAll honors existing files unless --force, and --dry-run writes nothing', () => {
  const root = monorepo();
  const plan = initAll({ root, dryRun: true });
  assert.ok(plan.packages.every((p) => p.action === 'would-write' && !p.written));
  assert.equal(plan.rootContract.action, 'would-write');
  assert.equal(fs.existsSync(path.join(root, 'steroids.contract.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'packages', 'alpha', 'steroids.contract.json')), false);

  initAll({ root });
  fs.writeFileSync(path.join(root, 'packages', 'alpha', 'steroids.contract.json'), '{"goal":"custom","checks":[{"id":"x","run":"node -e \\"process.exit(0)\\""}]}');
  const kept = initAll({ root });
  assert.equal(kept.packages.find((p) => p.rel === 'packages/alpha').action, 'exists');
  assert.equal(kept.packages.find((p) => p.rel === 'packages/alpha').written, false);
  assert.match(fs.readFileSync(path.join(root, 'packages', 'alpha', 'steroids.contract.json'), 'utf8'), /custom/);
  assert.equal(kept.rootContract.action, 'exists');
  assert.ok(kept.rootContract.checks.length >= 3);

  const forced = initAll({ root, force: true });
  assert.ok(forced.packages.every((p) => p.action === 'write' && p.written));
  assert.equal(forced.rootContract.written, true);
  assert.match(fs.readFileSync(path.join(root, 'packages', 'alpha', 'steroids.contract.json'), 'utf8'), /@mono\/alpha/);
});

test('the generated root contract verifies every package contract end-to-end', () => {
  const root = monorepo();
  initAll({ root });
  const env = {
    ...process.env,
    CLAUDE_PROJECT_DIR: root,
    STEROIDS_HOME: path.join(root, '.steroids-home'),
    HARNESS_LOCAL_GATE: '1',
    npm_config_cache: path.join(root, '.npm-cache'),
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
  };
  const r = spawnSync(process.execPath, [RUN_MJS, 'done', 'verify', '--json'], {
    cwd: root, env, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const report = JSON.parse(r.stdout);
  assert.equal(report.verdict, 'DONE_PASS');
  assert.equal(report.results.length, 3);
  assert.deepEqual(report.results.map((x) => x.status), ['pass', 'pass', 'pass']);
});

test('cmdInitAll prints summary or stable JSON and handles empty/missing dirs', async () => {
  const root = monorepo();
  const out = [];
  assert.equal(await cmdInitAll(['--dry-run'], { root, write: (s) => out.push(s) }), 0);
  assert.match(out.join(''), /would-write/);
  assert.match(out.join(''), /root contract/);

  const jsonOut = [];
  assert.equal(await cmdInitAll(['--json'], { root, write: (s) => jsonOut.push(s) }), 0);
  const parsed = JSON.parse(jsonOut.join(''));
  assert.equal(parsed.schema, 'steroids.init-all.v1');
  assert.equal(parsed.packages.length, 3);
  assert.equal(parsed.rootContract.checks.length, 3);
  assert.deepEqual(Object.keys(parsed), Object.keys(parsed).sort(), 'JSON keys are sorted');

  const empty = tempDir();
  const err = [];
  assert.equal(await cmdInitAll([], { root: empty, write: () => {}, writeError: (s) => err.push(s) }), 1);
  assert.match(err.join(''), /no packages found/);
  const emptyJson = [];
  assert.equal(await cmdInitAll(['--json'], { root: empty, write: (s) => emptyJson.push(s) }), 1);
  assert.equal(JSON.parse(emptyJson.join('')).packages.length, 0);
});

test('packageContract and rootContract expose the expected shapes', () => {
  const contract = packageContract('pkgs/x', { name: 'x', scripts: { test: 'node --test' } });
  assert.equal(contract.goal, 'x: every package check passes');
  assert.deepEqual(contract.checks.map((c) => c.id), ['test']);
  assert.deepEqual(contract.limits, { max_blocks: 12, timeout_s: 300 });

  const root = rootContract([{ rel: 'a/b' }, { rel: 'a/b' }], { goal: 'g' });
  assert.equal(root.goal, 'g');
  assert.deepEqual(root.checks.map((c) => c.id), ['pkg-a-b', 'pkg-a-b-2']);
});
