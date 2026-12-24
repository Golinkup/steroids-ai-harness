// rules-core.mjs — shared track-keeping rules for OpenCode, Steroids and Cline
// One source of truth: "one task at a time", reuse before create, no error stacking.
//
// Split in the shape Harness² uses: CORE_RULES is the invariant half (true for
// every repo, never edited per task); rules-domain.md is the domain half and is
// the surface an improvement loop may propose edits to.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const CORE_RULES = `HARNESS RULES (always on):
- ONE TASK AT A TIME: Laya picks the single next action. Do not start new work until the current task is rated complete (>=90). One file, one change, one verification per turn.
- REUSE BEFORE CREATE: before writing a new file/component/function, grep/glob for an existing implementation. Extend or refactor it. Do not create parallel copies.
- NEVER STACK AN ERROR ON TOP OF AN ERROR: after a failed tool call, diagnose first. Read the error, inspect the real code, form one hypothesis, then retry. No blind retries.
- ASK LAYA BEFORE AND AFTER EACH ACTION: the router is local and free. Use it for classification, next-step selection, and skill routing. If the router is unsure, proceed with the smallest verified step.
- PERSIST DECISIONS: write decisions, file paths, commands, open questions, and the next step to ~/PLAN.md and memory. Memory is not enough.
- CONTEXT HYGIENE: keep only the smallest set of high-signal facts in working memory. Just-in-time retrieval over loading whole files.
- ADHD OUTPUT: first line is the next action; number multi-step work; cap lists at 5; concrete time estimates; no preamble, recap, or closer.
- PONTAIL: smallest solution that works, YAGNI, stdlib before dependencies, one line before fifty.
- SECRETS: never list or edit .env*, credentials, secrets, .ssh, .gnupg. Blocked automatically.`;

/** The domain half, read fresh each call so an edit lands without a restart. */
export function domainRules() {
  const file = path.join(path.dirname(new URL(import.meta.url).pathname), "rules-domain.md");
  if (!existsSync(file)) return "";
  try {
    // Drop the editor-facing preamble: only the bullet lines are rules.
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("- "))
      .join("\n")
      .trim();
  } catch {
    return "";
  }
}

export function rulesSnippet({ domain = false } = {}) {
  if (!domain) return CORE_RULES;
  const extra = domainRules();
  return extra ? `${CORE_RULES}\n\nDOMAIN RULES (this repo only):\n${extra}` : CORE_RULES;
}

// ---------------------------------------------------------------------------
// M5: context budget. `rules + lessons + gate` can grow past what a session
// should pay for, so pack whole blocks (and lesson lines) into a token budget.
// Tokens are estimated as ceil(chars / 4), matching retrieval.mjs's estimate;
// the result is deterministic and never exceeds maxTokens.
// ---------------------------------------------------------------------------

export function estimateTokens(value) {
  const text = String(value ?? '');
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

const CONTEXT_ORDER = ['rules', 'lessons', 'gate'];
const CONTEXT_META_KEYS = new Set(['parts', 'maxTokens', 'max_tokens', 'priority', 'separator', 'packLines']);

function normalizeContextParts(input) {
  const source = input && typeof input === 'object' ? input : {};
  const items = [];
  const push = (name, value) => {
    if (!name || CONTEXT_META_KEYS.has(name)) return;
    let text = '';
    if (typeof value === 'string' || typeof value === 'number') text = String(value);
    else if (value && typeof value === 'object') {
      if (value.text !== undefined) text = String(value.text ?? '');
      else if (value.content !== undefined) text = String(value.content ?? '');
    }
    if (!text.trim()) return;
    items.push({ name, text });
  };
  if (Array.isArray(source)) {
    for (const entry of source) {
      if (!entry || typeof entry !== 'object') continue;
      const name = entry.name ?? entry.key ?? entry.id;
      if (name) push(String(name), entry.text ?? entry.content);
    }
    return items;
  }
  if (source.parts !== undefined) return normalizeContextParts(source.parts);
  const seen = new Set();
  for (const name of CONTEXT_ORDER) {
    if (Object.prototype.hasOwnProperty.call(source, name)) {
      push(name, source[name]);
      seen.add(name);
    }
  }
  for (const name of Object.keys(source)) {
    if (seen.has(name)) continue;
    push(name, source[name]);
  }
  return items;
}

function resolveTokenBudget(maxTokens, fallback) {
  const raw = maxTokens ?? fallback;
  if (raw === undefined || raw === null || raw === '') return Infinity;
  const num = Number(raw);
  if (!Number.isFinite(num)) return Infinity;
  return Math.max(0, Math.floor(num));
}

/**
 * Pack named context blocks into a token budget.
 * parts: { rules, lessons, gate, ... } (or array of { name, text }).
 * Returns { text, usedTokens, maxTokens, included, dropped, sections }.
 * Whole blocks are kept when they fit; lessons may be packed line-by-line;
 * blocks that do not fit are reported in `dropped` instead of overflowing.
 */
export function packContextBudget(parts = {}, maxTokens = undefined, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const nested = parts && typeof parts === 'object' && !Array.isArray(parts) && parts.parts !== undefined
    ? parts
    : null;
  const items = normalizeContextParts(parts);
  const budget = resolveTokenBudget(
    maxTokens ?? nested?.maxTokens ?? nested?.max_tokens,
    opts.maxTokens ?? opts.max_tokens,
  );
  const separator = typeof opts.separator === 'string' ? opts.separator : '\n\n';
  const priority = Array.isArray(opts.priority) && opts.priority.length
    ? opts.priority.map(String)
    : CONTEXT_ORDER;
  const packLines = opts.packLines !== false;

  const ordered = items.map((item, index) => ({
    ...item,
    index,
    rank: priority.includes(item.name) ? priority.indexOf(item.name) : priority.length + index,
  })).sort((a, b) => a.rank - b.rank || a.index - b.index);

  const selected = [];
  const sections = [];
  const included = {};
  const dropped = [];
  const join = (blocks) => blocks.map((b) => b.text).filter(Boolean).join(separator);
  const fits = (text) => budget === Infinity || estimateTokens(text) <= budget;

  for (const item of ordered) {
    const fullTrial = join([...selected, item]);
    if (fits(fullTrial)) {
      selected.push(item);
      included[item.name] = true;
      sections.push({
        name: item.name,
        tokens: estimateTokens(item.text),
        included: true,
        droppedLines: 0,
      });
      continue;
    }
    if (packLines && item.name === 'lessons' && item.text.includes('\n')) {
      const lines = item.text.split('\n');
      const kept = [];
      for (const line of lines) {
        const trialLines = [...kept, line].join('\n');
        if (!trialLines.trim()) {
          kept.push(line);
          continue;
        }
        const trial = join([...selected, { name: item.name, text: trialLines }]);
        if (fits(trial)) kept.push(line);
        else break;
      }
      const keptText = kept.join('\n').trim();
      if (keptText) {
        selected.push({ name: item.name, text: keptText });
        included[item.name] = true;
        sections.push({
          name: item.name,
          tokens: estimateTokens(keptText),
          included: true,
          droppedLines: Math.max(0, lines.length - kept.length),
          partial: kept.length < lines.length,
        });
      } else {
        included[item.name] = false;
        dropped.push(item.name);
        sections.push({ name: item.name, tokens: estimateTokens(item.text), included: false, droppedLines: lines.length });
      }
      continue;
    }
    included[item.name] = false;
    dropped.push(item.name);
    sections.push({ name: item.name, tokens: estimateTokens(item.text), included: false, droppedLines: 0 });
  }

  // Preserve the canonical text order (rules, lessons, gate, then extras)
  // even though priority decided what got accepted first.
  const textOrder = [...selected].sort((a, b) => {
    const aRank = CONTEXT_ORDER.includes(a.name) ? CONTEXT_ORDER.indexOf(a.name) : CONTEXT_ORDER.length + a.index;
    const bRank = CONTEXT_ORDER.includes(b.name) ? CONTEXT_ORDER.indexOf(b.name) : CONTEXT_ORDER.length + b.index;
    return aRank - bRank;
  });
  const text = join(textOrder);
  const usedTokens = estimateTokens(text);
  return {
    text,
    usedTokens,
    totalTokens: usedTokens,
    maxTokens: Number.isFinite(budget) ? budget : null,
    remainingTokens: Number.isFinite(budget) ? Math.max(0, budget - usedTokens) : null,
    included,
    dropped,
    sections,
  };
}

/** Convenience wrapper accepting options either as second arg or as { maxTokens }. */
export function packContext(parts = {}, options = {}) {
  if (typeof options === 'number') return packContextBudget(parts, options, {});
  const opts = options && typeof options === 'object' ? options : {};
  const maxTokens = opts.maxTokens ?? opts.max_tokens
    ?? (parts && typeof parts === 'object' && !Array.isArray(parts) ? (parts.maxTokens ?? parts.max_tokens) : undefined);
  return packContextBudget(parts, maxTokens, opts);
}
