#!/usr/bin/env node
// memory-recall.mjs — fast, offline "durable memory" lookup for the Laya advisor.
// Reads the harness's own JSONL ledgers and returns the most relevant recent
// rows as [{ createdAt, content }]. No model, no network, no side effects.

import fs from 'node:fs';
import path from 'node:path';

const HOME = process.env.HOME || '/home/TWIG';
const argv = process.argv.slice(2);
const value = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
const query = String(value('--query') || '');
const limit = Math.max(1, Math.min(10, Number(value('--limit')) || 3));

const files = [
  path.join(HOME, '.harness-completion.jsonl'),
  path.join(HOME, '.laya-checkins.jsonl'),
  path.join(HOME, '.opencode-audit.jsonl'),
  path.join(HOME, 'harness-ratings.jsonl'),
];

const tokens = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2))];
const rows = [];
for (const file of files) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (const line of lines.slice(-400)) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      const content = String(row.content ?? row.note ?? row.reason ?? row.decision ?? row.kind ?? row.message ?? JSON.stringify(row)).slice(0, 400);
      const hay = content.toLowerCase();
      const hits = tokens.filter((t) => hay.includes(t)).length;
      rows.push({
        createdAt: row.createdAt || row.ts || new Date().toISOString(),
        content,
        score: hits + Math.min(3, (Date.parse(row.ts || '') || 0) / 1e14),
      });
    }
  } catch { /* optional ledger */ }
}

rows.sort((a, b) => b.score - a.score || String(b.createdAt).localeCompare(String(a.createdAt)));
const out = rows.slice(0, limit).map(({ createdAt, content }) => ({ createdAt, content }));
process.stdout.write(JSON.stringify(out) + '\n');
