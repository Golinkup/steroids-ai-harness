// loop-core.mjs — pure helpers for `done loop` (roadmap L2/L4/L5).
//
// Nothing here spawns a model or touches network. Every function is
// deterministic so the loop CLI and its tests share one interpretation of:
//   - cost lines printed by real CLIs (max USD reported in captured output)
//   - failed-attempt feedback limits (truncate huge tails, dedupe repeats)
//   - resuming from `.steroids/ledger.jsonl` loop attempt entries
//   - shell quoting of prompt-file paths substituted into agent commands
//
// node: builtins only (evals/deps.test.mjs discipline).

import fs from "node:fs";

export const DEFAULT_MAX_FEEDBACK_CHARS = 6000;
export const DEFAULT_REPEAT_FEEDBACK_CHARS = 1600;

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI, "");
}

/** Quote one shell argument. Paths without metacharacters stay readable. */
export function shellQuote(value) {
  const s = String(value ?? "");
  if (/^[A-Za-z0-9_/.:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

// Cost lines real agent CLIs print in their output. Examples covered:
//   Total cost: $0.0123
//   "total_cost_usd": 0.0123
//   cost=$0.05        cost: $0.05
//   spent: 0.10 USD   spending $0.02 cost
// Values are USD. The loop treats the largest value in one attempt's output
// as that attempt's reported cost (cumulative lines repeat the running total;
// taking the max avoids double-counting them).
const AMOUNT = "([0-9]+(?:\\.[0-9]+)?)";
const COST_LABEL = "(?:total[ _-]?cost(?:[ _-]?usd)?|cost(?:[ _-]?usd)?|spent(?:[ _-]?usd)?|usage[ _-]?cost)";
const COST_LINE = new RegExp(
  `\\b${COST_LABEL}\\b\\s*["']?\\s*(?:[:=]\\s*["']?\\s*\\$?|\\$)\\s*${AMOUNT}`
  + `|\\$\\s*${AMOUNT}\\s*(?:usd\\b|total[ _-]?cost\\b)`,
  "ig",
);

/** Every USD cost value mentioned on one output line. */
export function parseCostLine(line) {
  const values = [];
  const text = stripAnsi(line);
  for (const match of text.matchAll(COST_LINE)) {
    const raw = match[1] ?? match[2];
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) values.push(n);
  }
  return values;
}

/** Max USD cost reported in a block of output, or 0 when none is present. */
export function parseCostUsd(text) {
  let max = 0;
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    for (const value of parseCostLine(line)) if (value > max) max = value;
  }
  return max;
}

/**
 * Bound failure context before putting it in the next prompt. Keeps the head
 * (verdict + failing checks) and tail (next-step command) with a marker that
 * names how much was dropped, so the model is never silently truncated.
 */
export function truncateFeedback(text, maxChars = DEFAULT_MAX_FEEDBACK_CHARS) {
  const s = String(text ?? "");
  const limit = Math.floor(Number(maxChars));
  if (!Number.isFinite(limit) || limit <= 0 || s.length <= limit) return s;
  const markerFor = (dropped) =>
    `\n…[${dropped} chars of failure context truncated; run the verifier yourself for the full output]\n`;
  const minUseful = 64;
  if (limit <= minUseful + 32) return s.slice(0, limit);
  let dropped = Math.max(0, s.length - limit);
  let marker = markerFor(dropped);
  // The dropped-digit count can change the marker width by a few chars.
  for (let i = 0; i < 3; i += 1) {
    const budget = limit - marker.length;
    if (budget <= minUseful) return s.slice(0, limit);
    dropped = Math.max(0, s.length - budget);
    marker = markerFor(dropped);
  }
  const budget = limit - marker.length;
  if (budget <= 0) return s.slice(0, limit);
  const headLen = Math.max(1, Math.floor(budget * 0.65));
  const tailLen = Math.max(0, budget - headLen);
  return s.slice(0, headLen) + marker + (tailLen ? s.slice(s.length - tailLen) : "");
}

/**
 * Within one verifier report, two failing checks can emit the same detail and
 * tail. Keep the first block and replace later identical bodies with a one-line
 * pointer so the prompt does not pay for the same failure twice.
 */
export function dedupeFailureBlocks(text) {
  const lines = String(text ?? "").split("\n");
  const out = [];
  const seen = new Map();
  let i = 0;
  while (i < lines.length) {
    const head = /^ {2}✗ (.+)$/.exec(lines[i]);
    if (!head) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    const block = [lines[i]];
    let j = i + 1;
    while (j < lines.length && /^ {4}/.test(lines[j])) {
      block.push(lines[j]);
      j += 1;
    }
    const label = head[1];
    const sep = label.indexOf(" — ");
    const id = sep >= 0 ? label.slice(0, sep) : label;
    const bodyKey = block.slice(1).join("\n").replace(/\s+/g, " ").trim().toLowerCase();
    if (bodyKey && seen.has(bodyKey) && seen.get(bodyKey) !== id) {
      out.push(block[0]);
      out.push(`    ⤷ duplicate failure detail — same as ${seen.get(bodyKey)} (not repeated)`);
    } else {
      if (bodyKey && !seen.has(bodyKey)) seen.set(bodyKey, id);
      out.push(...block);
    }
    i = j;
  }
  return out.join("\n");
}

/**
 * Feedback injected into later attempts:
 *   - first occurrence of a failure signature is bounded by maxChars
 *   - a repeated signature is condensed to repeatMaxChars and names the attempt
 *     it first appeared in instead of pasting the same report again
 *   - duplicate failure blocks within one report are deduped first
 */
export function createFeedbackLimiter({
  maxChars = DEFAULT_MAX_FEEDBACK_CHARS,
  repeatMaxChars = DEFAULT_REPEAT_FEEDBACK_CHARS,
} = {}) {
  const limit = Math.max(200, Math.floor(Number(maxChars) || DEFAULT_MAX_FEEDBACK_CHARS));
  const repeatLimit = Math.max(200, Math.min(limit, Math.floor(Number(repeatMaxChars) || DEFAULT_REPEAT_FEEDBACK_CHARS)));
  const seen = new Map();
  return {
    prepare(text, { signature = null, attempt = 1 } = {}) {
      const full = dedupeFailureBlocks(String(text ?? ""));
      if (!signature) {
        const bounded = truncateFeedback(full, limit);
        return { text: bounded, repeated: false, count: 1, truncated: bounded.length < full.length };
      }
      const prior = seen.get(signature);
      if (!prior) {
        seen.set(signature, { attempt, count: 1 });
        const bounded = truncateFeedback(full, limit);
        return { text: bounded, repeated: false, count: 1, truncated: bounded.length < full.length };
      }
      prior.count += 1;
      const note = `[Repeated failure: same verifier signature as attempt ${prior.attempt} (${prior.count}x). Repeated output is condensed, not duplicated.]\n`;
      const room = Math.max(1, repeatLimit - note.length);
      const out = truncateFeedback(`${note}${truncateFeedback(full, room)}`, repeatLimit);
      return {
        text: out,
        repeated: true,
        count: prior.count,
        firstAttempt: prior.attempt,
        truncated: true,
      };
    },
    seenCount: () => seen.size,
  };
}

/**
 * Resume state from `.steroids/ledger.jsonl`: the highest recorded loop
 * attempt and the cost already spent by loop entries. Missing or corrupt
 * lines are ignored; a missing ledger means "start at attempt 1".
 */
export function readLoopLedger(file) {
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { exists: false, entries: [], lastAttempt: 0, spentUsd: 0, lastEntry: null };
  }
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row && row.kind === "loop") entries.push(row);
  }
  let lastAttempt = 0;
  let spentUsd = 0;
  for (const row of entries) {
    const n = Math.floor(Number(row.attempt));
    if (Number.isFinite(n) && n > lastAttempt) lastAttempt = n;
    const cost = Number(row.costUsd);
    if (Number.isFinite(cost) && cost > 0) spentUsd += cost;
  }
  return {
    exists: true,
    entries,
    lastAttempt,
    spentUsd: Math.round(spentUsd * 1e6) / 1e6,
    lastEntry: entries.length ? entries[entries.length - 1] : null,
  };
}
