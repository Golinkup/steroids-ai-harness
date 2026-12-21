#!/usr/bin/env node
// memory-recall.mjs — fast, offline "durable memory" lookup for the Laya advisor.
// Default: reads the harness's own JSONL ledgers and returns the most relevant
// recent rows as [{ createdAt, content }]. No model, no network.
//
// --global: cross-project recall from ~/.steroids/memory.jsonl (rows carry a
//   per-project namespace; --project filters it). Missing file => [].
// --record <content>: append a namespaced entry to the global store.
// --gold <file>: score a retrieval gold-set fixture (M6) and print JSON.
//
// Adapted concepts: project/tag scoping from basic-memory (AGPL-3.0,
// inspiration only — no code copied); Mem0/memory-server patterns live in
// harness/core/memory.mjs. Node stdlib only.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendGlobalMemory,
  globalMemoryPath,
  readGlobalMemoryRows,
} from './harness/core/memory.mjs';

const DEFAULT_HOME = () => process.env.HOME || '/home/TWIG';

export function localLedgerFiles(home = DEFAULT_HOME()) {
  return [
    path.join(home, '.harness-completion.jsonl'),
    path.join(home, '.laya-checkins.jsonl'),
    path.join(home, '.opencode-audit.jsonl'),
    path.join(home, 'harness-ratings.jsonl'),
  ];
}

export function tokenize(query) {
  return [...new Set(String(query ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2))];
}

export function clampLimit(value, { fallback = 3, max = 10 } = {}) {
  return Math.max(1, Math.min(max, Number(value) || fallback));
}

/** Original local-ledger recall; output/ranking behavior kept intact. */
export function recallLocal({ query = '', limit = 3, home = DEFAULT_HOME(), files, maxLimit = 10 } = {}) {
  const lim = clampLimit(limit, { fallback: 3, max: maxLimit });
  const tokens = tokenize(query);
  const rows = [];
  for (const file of files || localLedgerFiles(home)) {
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
          hits,
        });
      }
    } catch { /* optional ledger */ }
  }
  rows.sort((a, b) => b.score - a.score || String(b.createdAt).localeCompare(String(a.createdAt)));
  return rows.slice(0, lim);
}

/**
 * Cross-project recall from ~/.steroids/memory.jsonl. Every row is namespaced
 * by `project`; `project` filters to one namespace, `tags` requires all tags.
 * A query with no token hits returns [] (never unrelated rows as fake matches);
 * an empty query lists the most recent entries. Missing file => [].
 */
export function recallGlobal({ query = '', limit = 3, project, tags, home = DEFAULT_HOME(), file, maxLimit = 10 } = {}) {
  const lim = clampLimit(limit, { fallback: 3, max: maxLimit });
  const tokens = tokenize(query);
  const target = file || globalMemoryPath(home);
  let rows;
  try {
    rows = readGlobalMemoryRows(target);
  } catch (error) {
    // Unreadable (not missing) file must surface, not silently look empty.
    throw new Error(`cannot read global memory ${target}: ${error.message}`);
  }
  const wantedTags = (Array.isArray(tags) ? tags : (tags ? String(tags).split(',') : []))
    .map((t) => String(t).trim().toLowerCase())
    .filter(Boolean);
  const out = [];
  for (const row of rows) {
    if (project && row.project !== project) continue;
    const rowTags = (Array.isArray(row.tags) ? row.tags : []).map((t) => String(t).toLowerCase());
    if (wantedTags.length && !wantedTags.every((t) => rowTags.includes(t))) continue;
    const createdAt = row.createdAt || row.ts || null;
    const hay = [row.content, ...(row.tags || []), row.type, row.project].map(String).join(' ').toLowerCase();
    const hits = tokens.filter((t) => hay.includes(t)).length;
    if (tokens.length > 0 && hits === 0) continue;
    const ts = Date.parse(row.createdAt || row.ts || '') || 0;
    out.push({
      createdAt,
      content: String(row.content ?? '').slice(0, 400),
      project: row.project || 'default',
      type: row.type || 'semantic',
      tags: Array.isArray(row.tags) ? row.tags : [],
      id: row.id,
      score: hits + Math.min(3, (ts || 0) / 1e14),
      hits,
    });
  }
  out.sort((a, b) => b.score - a.score || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  return out.slice(0, lim);
}

/** Unified recall used by MCP: scope all | local | global. */
export function recallMemories({ query = '', limit = 3, scope = 'local', global = false, project, tags, home = DEFAULT_HOME(), file, maxLimit = 10 } = {}) {
  const lim = clampLimit(limit, { fallback: 3, max: maxLimit });
  const effectiveScope = global ? 'global' : scope;
  if (effectiveScope === 'global') {
    return recallGlobal({ query, limit: lim, project, tags, home, file, maxLimit }).map((row) => ({ ...row, source: 'global' }));
  }
  if (effectiveScope === 'local') {
    return recallLocal({ query, limit: lim, home, maxLimit }).map((row) => ({ ...row, source: 'local' }));
  }
  if (effectiveScope !== 'all') throw new Error(`unknown recall scope: ${effectiveScope}`);
  const local = recallLocal({ query, limit: lim, home, maxLimit }).map((row) => ({ ...row, source: 'local' }));
  const globalRows = recallGlobal({ query, limit: lim, project, tags, home, file, maxLimit }).map((row) => ({ ...row, source: 'global' }));
  const seen = new Set();
  const merged = [];
  for (const row of [...local, ...globalRows]) {
    const key = `${row.source}::${row.project ?? ''}::${row.content}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(row);
  }
  merged.sort((a, b) => b.score - a.score || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  return merged.slice(0, lim);
}

function parseArgv(argv) {
  const value = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const series = (flag) => argv.flatMap((a, i) => (a === flag && argv[i + 1] !== undefined ? [argv[i + 1]] : []));
  return {
    query: String(value('--query') || ''),
    limitRaw: value('--limit'),
    global: argv.includes('--global'),
    project: value('--project'),
    tags: series('--tag'),
    record: value('--record'),
    type: value('--type'),
    confidence: value('--confidence'),
    importance: value('--importance'),
    goldFile: value('--gold'),
  };
}

function seedGoldMemory(memory, entry, index) {
  const type = entry?.type || 'semantic';
  const now = new Date().toISOString();
  const content = String(entry?.content ?? '');
  if (type === 'semantic') {
    memory.semantic.facts.push({
      id: entry?.id || `gold-semantic-${index}`,
      content,
      tags: Array.isArray(entry?.tags) ? entry.tags : [],
      confidence: Number.isFinite(Number(entry?.confidence)) ? Number(entry.confidence) : 1,
      source: 'gold',
      createdAt: now,
      updatedAt: entry?.updatedAt || now,
    });
  } else if (type === 'episodic') {
    memory.episodic.events.push({
      id: entry?.id || `gold-episodic-${index}`,
      timestamp: entry?.timestamp || now,
      type: entry?.eventType || 'note',
      content,
      payload: entry?.payload,
      metadata: entry?.metadata,
    });
  } else if (type === 'working') {
    memory.working.contextWindow.push(content);
  } else if (type === 'procedural') {
    memory.procedural.workflows.push({
      id: entry?.id || `gold-procedural-${index}`,
      name: String(entry?.name || content),
      steps: Array.isArray(entry?.steps) ? entry.steps : [],
      successCount: Number(entry?.successCount ?? 1),
      failureCount: Number(entry?.failureCount ?? 0),
      lastRun: entry?.lastRun || now,
    });
  }
}

async function scoreGoldFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const cases = JSON.parse(raw);
  if (!Array.isArray(cases)) throw new Error('gold fixture must be a JSON array');
  const { AgentMemory } = await import('./harness/core/memory.mjs');
  const { MemoryRetrieval, scoreRetrievalGold } = await import('./harness/core/retrieval.mjs');
  const results = [];
  for (const testCase of cases) {
    const memory = new AgentMemory();
    (Array.isArray(testCase?.memories) ? testCase.memories : []).forEach((entry, index) => seedGoldMemory(memory, entry, index));
    const retrieval = new MemoryRetrieval(memory, { maxTokens: Number(testCase?.maxTokens) || 4000 });
    const scored = await scoreRetrievalGold(retrieval, [{
      name: testCase?.name ?? null,
      query: testCase?.query ?? '',
      expected: testCase?.expected,
      topK: testCase?.topK,
      types: testCase?.types,
      options: testCase?.options,
    }]);
    results.push(...scored.results);
  }
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  return {
    total,
    passed,
    failed: total - passed,
    score: total ? passed / total : null,
    results,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgv(argv);

  if (opts.goldFile) {
    const report = await scoreGoldFile(opts.goldFile);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.total > 0 && report.failed === 0 ? 0 : 1;
  }

  if (opts.record !== undefined) {
    const content = String(opts.record || '').trim();
    if (!content) {
      console.error('memory-recall: --record requires non-empty content');
      return 64;
    }
    const entry = {
      content,
      type: opts.type || 'semantic',
      tags: opts.tags,
      source: 'memory-recall',
      ...(opts.project ? { project: opts.project } : {}),
      ...(opts.confidence !== undefined && Number.isFinite(Number(opts.confidence))
        ? { confidence: Number(opts.confidence) }
        : {}),
      ...(opts.importance !== undefined && Number.isFinite(Number(opts.importance))
        ? { importance: Number(opts.importance) }
        : {}),
    };
    const row = appendGlobalMemory(entry);
    process.stdout.write(`${JSON.stringify(row)}\n`);
    return 0;
  }

  const limit = clampLimit(opts.limitRaw, { fallback: 3, max: 10 });
  if (opts.global) {
    const rows = recallGlobal({
      query: opts.query,
      limit,
      project: opts.project,
      tags: opts.tags,
    });
    const out = rows.map(({ createdAt, content, project }) => ({ createdAt, content, project }));
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  }

  const rows = recallLocal({ query: opts.query, limit });
  const out = rows.map(({ createdAt, content }) => ({ createdAt, content }));
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return 0;
}

const invokedDirectly = (() => {
  try {
    if (!process.argv[1]) return false;
    const invoked = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return invoked === self;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().then((code) => {
    if (typeof code === 'number' && code !== 0) process.exitCode = code;
  }).catch((error) => {
    console.error(`memory-recall: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
