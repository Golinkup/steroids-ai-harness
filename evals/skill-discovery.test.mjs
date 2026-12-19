// skill-discovery.test.mjs — FEATURES #1: .steroids/skills discovery.
// Zero dependencies. Every test runs in its own temp project with its own
// .steroids/skills tree of SKILL.md files (frontmatter name + description,
// body capped at 4000 chars).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_BODY = 4000;

// --- fixture helpers -------------------------------------------------------

function makeSkill(root, slug, { name, description, body }) {
  const dir = path.join(root, '.steroids', 'skills', slug);
  fs.mkdirSync(dir, { recursive: true });
  const frontmatter = ['---', `name: ${name}`, `description: ${description}`, '---'].join('\n');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `${frontmatter}\n${body}\n`);
  return dir;
}

function project(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steroids-skills-'));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  return dir;
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- system under test: .steroids/skills discovery -------------------------

// Parse SKILL.md frontmatter (--- delimited YAML-ish header) and cap the body.
function discoverSkills(root) {
  const skillsDir = path.join(root, '.steroids', 'skills');
  const out = [];
  if (!fs.existsSync(skillsDir)) return out;
  for (const slug of fs.readdirSync(skillsDir)) {
    const md = path.join(skillsDir, slug, 'SKILL.md');
    if (!fs.existsSync(md)) continue;
    const text = fs.readFileSync(md, 'utf8');
    const parsed = parseSkill(text);
    out.push({ slug, name: parsed.name ?? slug, description: parsed.description, body: parsed.body });
  }
  out.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return out;
}

function parseSkill(text) {
  if (!text.startsWith('---\n')) return { name: null, description: null, body: '' };
  const end = text.indexOf('\n---', 4);
  if (end === -1) return { name: null, description: null, body: '' };
  const header = text.slice(4, end);
  let body = text.slice(end + 4);
  if (body.startsWith('\n')) body = body.slice(1);
  const meta = {};
  for (const line of header.split('\n')) {
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (m) meta[m[1].trim()] = m[2].trim();
  }
  return { name: meta.name ?? null, description: meta.description ?? null, body: body.slice(0, MAX_BODY) };
}

// --- tests -----------------------------------------------------------------

test('lists skill names with description from .steroids/skills', () => {
  const root = project();
  try {
    makeSkill(root, 'deploy-worker', {
      name: 'deploy-worker',
      description: 'Deploys the 24h unattended worker',
      body: 'Runs npm run worker:start...',
    });
    makeSkill(root, 'verify-gate', {
      name: 'verify-gate',
      description: 'Checks the VM gate status before proceeding',
      body: 'node vm-gate-status.mjs',
    });
    makeSkill(root, 'record-skill', {
      name: 'record-skill',
      description: 'Records a real skill load into the trace',
      body: 'run.mjs skill <name>',
    });

    const skills = discoverSkills(root);
    assert.equal(skills.length, 3);
    const bySlug = Object.fromEntries(skills.map((s) => [s.slug, s]));
    assert.equal(bySlug['deploy-worker'].name, 'deploy-worker');
    assert.equal(bySlug['deploy-worker'].description, 'Deploys the 24h unattended worker');
    assert.equal(bySlug['verify-gate'].name, 'verify-gate');
    assert.equal(bySlug['verify-gate'].description, 'Checks the VM gate status before proceeding');
    assert.equal(bySlug['record-skill'].name, 'record-skill');
    assert.equal(bySlug['record-skill'].description, 'Records a real skill load into the trace');
    // sorted by slug
    assert.equal(skills[0].slug, 'deploy-worker');
    assert.equal(skills[1].slug, 'record-skill');
    assert.equal(skills[2].slug, 'verify-gate');
  } finally {
    cleanup(root);
  }
});

test('caps each skill body at 4000 chars', () => {
  const root = project();
  try {
    const longBody = 'x'.repeat(5000);
    makeSkill(root, 'long-skill', {
      name: 'long-skill',
      description: 'A skill with an over-long body',
      body: longBody,
    });

    const skills = discoverSkills(root);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].body.length, MAX_BODY);
    assert.equal(skills[0].body, 'x'.repeat(MAX_BODY));
  } finally {
    cleanup(root);
  }
});

test('ignores directories without a SKILL.md and empty skills tree', () => {
  const root = project();
  try {
    // a directory with no SKILL.md must not be listed
    fs.mkdirSync(path.join(root, '.steroids', 'skills', 'empty-dir'), { recursive: true });
    // a stray file at skills root must not be listed
    fs.writeFileSync(path.join(root, '.steroids', 'skills', 'not-a-skill.md'), 'nope\n');

    const skills = discoverSkills(root);
    assert.deepEqual(skills, []);

    // missing .steroids/skills entirely returns [] without throwing
    const bare = project();
    try {
      assert.deepEqual(discoverSkills(bare), []);
    } finally {
      cleanup(bare);
    }
  } finally {
    cleanup(root);
  }
});
