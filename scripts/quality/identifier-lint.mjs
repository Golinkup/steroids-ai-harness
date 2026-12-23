#!/usr/bin/env node
// identifier-lint.mjs — existence lint for backticked identifiers in published docs.
// No deps, read-only. Wave-41 (quality ceiling extension).
//
// Why: the wave-34 doc spot-read (applied Dec 18) found 294 claims across 15
// worker docs — 31 MISMATCH — and ALL 15 docs PASSED the v2 quality gates.
// The ceiling catches soup, not factual lies. 7 of the 31 mismatches were
// fabricated identifiers (env vars like STEROIDS_DENYLIST_READ_ALLOW, verdicts
// like DONE_BLOCKED, fake config keys): backticked in docs, zero hits in any
// non-doc code file. This script runs that spot-read idea mechanically.
//
// Usage:   node identifier-lint.mjs [--root DIR] [--all] [doc.md ...]
//          --all  lints the published set (root *.md + docs/** + agents/** +
//                 examples/recipes/README.md — same set evals/docs.test.mjs guards)
// Verdict: OK (exit 0) | REVIEW-IDENT (exit 1, flagged identifiers + doc:line)
//          exit 2 on read/index errors — quality-check family convention
//          (0 pass / 1 fail / 2 error). No docs given: usage, exit 0 (report).
//
// Candidates (wave-41 spec):
//   (a) UPPER_SNAKE with >=1 underscore and length >=6 — covers env vars
//       (BRAIN_MODEL, FEEDER_INTERVAL_MS) and verdicts (DONE_*, LOCAL_*).
//       The underscore + length floor skips brand words (STEROIDS) and
//       short caps (TODO/NOTE/API).
//   (b) dotted config keys (`foo.bar`, `*.json`): lowercase-first, >=6 chars,
//       not version-like (v2.3.4), not a URL (:// guard), not a path (/ guard —
//       check-doc-links.mjs owns paths), not a .md cross-reference, not a
//       hostname (last segment in TLD set), not a fragment of a larger
//       filename/placeholder/glob (adjacent ".", "-", "<", trailing "-", ".*").
//       A dotted key counts as real when its literal chain appears in code OR
//       every segment is a code token (optional chaining `limits?.max_wall_s`,
//       JSON schemas `{ "expect": { "exit": … } }` and destructuring break
//       literal chains) OR it is a file-ish key that exists at repo root.
//
// Negation rule: an occurrence with one of "there is no", "does not exist",
// "not a real", "fabricat*", "no longer", "was removed", "fake*" within ~40
// chars (either side, case-insensitive) AND in the same sentence is skipped
// (wave-49 (f): the old ~80-char any-context window let an unrelated negation
// vouch for a fabrication). Reference case:
// docs/denylist.md:119 "There is no `DONE_BLOCKED` verdict in the codebase."
// must NOT flag.
//
// Corpus (non-doc code, wave-41 spec, wave-49 scope fix): bin/ harness/
// scripts/ evals/ plugins/ mcp/ infra/ + EVERY root code file (run.mjs,
// package.json, vm.mjs, steroids-mcp.mjs, ...). Excludes: *.md (docs never
// vouch for docs), *.bak* (dead backups), this script and its test
// (self-exclusion: fixture strings must not vouch for themselves),
// node_modules, >2MB files, NUL-containing binaries. Single pass per run.

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "..", "..");

const CODE_DIRS = ["bin", "harness", "scripts", "evals", "plugins", "mcp", "infra"];
const SELF_FILES = new Set(["identifier-lint.mjs", "identifier-lint.test.mjs"]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const CODE_EXT = /\.(json|mjs|cjs|js|ts|sh|ya?ml|toml)$/;

const NEGATION_RE =
  /\b(there\s+is\s+no|does\s+not\s+exist|not\s+a\s+real|fabricat\w*|no\s+longer|was\s+removed|fake\w*)\b/i;
// wave-49 (f): 80 chars let an unrelated negation ~79 chars away vouch for a
// fabrication ("does not exist" placed near a real-looking backtick about
// something else). 40 covers the reference cases (docs/denylist.md:119 shape,
// ~10-25 chars, all single-sentence) with room; the same-sentence guard in
// negated() is the structural half of the fix.
const NEGATION_WINDOW = 40;

const UPPER_RE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const DOTTED_RE = /\b[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+\b/g;
const SPAN_RE = /`([^`\n]+)`/g;
const UPPER_MIN = 6;
const DOTTED_MIN = 6;
const TLD_SEGMENTS = new Set(["com", "net", "org", "dev", "io", "ai", "app", "info", "xyz"]);

// --- corpus index -----------------------------------------------------------

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      walk(abs, out);
    } else if (e.isFile()) {
      if (e.name.endsWith(".md")) continue;
      if (e.name.includes(".bak")) continue;
      if (SELF_FILES.has(e.name)) continue;
      out.push(abs);
    }
  }
}

// wave-49 (f): corpus scope = EVERY non-doc code file at repo root, not just
// run.mjs + package.json. vm.mjs / steroids-mcp.mjs / laya-*.mjs define real
// identifiers the docs reference — a doc backticking one of those was a false
// flag under the old two-file list. *.md never vouch (docs never vouch for
// docs), *.bak* is dead, self-excluded as everywhere else.
function rootCodeFiles(root) {
  const out = [];
  let names;
  try { names = readdirSync(root); } catch { return out; }
  for (const n of names.sort()) {
    if (!CODE_EXT.test(n) || n.endsWith(".md")) continue;
    if (n.includes(".bak") || SELF_FILES.has(n)) continue;
    try { if (statSync(path.join(root, n)).isFile()) out.push(path.join(root, n)); } catch { /* gone */ }
  }
  return out;
}

function buildCorpus(root) {
  const files = [];
  for (const d of CODE_DIRS) {
    const abs = path.join(root, d);
    if (existsSync(abs)) walk(abs, files);
  }
  for (const f of rootCodeFiles(root)) files.push(f);
  const tokens = new Set(); // word tokens: env vars, verdicts, JSON keys
  const chains = new Set(); // dotted chains + every dot-boundary suffix
  for (const f of files) {
    let text;
    try {
      if (!statSync(f).isFile() || statSync(f).size > MAX_FILE_BYTES) continue;
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue; // binary
    for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) tokens.add(m[0]);
    for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+/g)) {
      let chain = m[0];
      chains.add(chain);
      let i = chain.indexOf(".");
      while (i >= 0) {
        chain = chain.slice(i + 1);
        chains.add(chain);
        i = chain.indexOf(".");
      }
    }
  }
  return { count: files.length, tokens, chains };
}

function inCorpus(cand, corpus, root) {
  if (cand.includes(".")) {
    if (corpus.chains.has(cand)) return true;
    // Optional chaining / JSON schema / destructuring break literal chains
    // (`limits?.max_wall_s`, `{ "expect": { "exit": … } }`); if every segment
    // is a real code token the key is documented, not fabricated. A fabricated
    // key with a fabricated last segment (`queue.fake_key_zzz`) still fails.
    if (cand.split(".").every((s) => corpus.tokens.has(s))) return true;
    // File-ish dotted token (`foo.json`): exists at repo root => not fabricated.
    return CODE_EXT.test(cand) && existsSync(path.join(root, cand));
  }
  return corpus.tokens.has(cand);
}

// --- doc extraction ---------------------------------------------------------

// wave-49 (f): a sentence runs from just after a terminator (. ! ? ; followed by
// whitespace or end-of-text) up to the next one. `e.g.` / filenames survive: the
// terminator must be followed by whitespace to count.
function sentenceAround(text, pos) {
  const isBound = (i) => ".;!?".includes(text[i]) && (i + 1 >= text.length || /\s/.test(text[i + 1]));
  let ss = 0;
  for (let i = pos; i >= 0; i--) if (isBound(i)) { ss = i + 1; break; }
  let se = text.length;
  for (let i = pos; i < text.length; i++) if (isBound(i)) { se = i + 1; break; }
  return [ss, se];
}

function negated(text, start, end) {
  // wave-49 (f): the negation phrase must be in the SAME sentence as the
  // identifier — a "does not exist" about something else, however close, must
  // not suppress a genuine flag. \0 between the two sides keeps a phrase from
  // straddling the identifier and faking a match.
  const [ss, se] = sentenceAround(text, start);
  const around =
    text.slice(Math.max(ss, start - NEGATION_WINDOW), start) +
    "\u0000" +
    text.slice(end, Math.min(se, end + NEGATION_WINDOW));
  return NEGATION_RE.test(around);
}

function dottedOk(text, absStart, tok) {
  if (tok.length < DOTTED_MIN || tok.endsWith(".md")) return false;
  const segs = tok.split(".");
  if (segs.slice(1).every((s) => /^\d+$/.test(s))) return false; // version-like
  if (TLD_SEGMENTS.has(segs[segs.length - 1])) return false; // hostname
  const before = text.slice(Math.max(0, absStart - 12), absStart);
  if (before.includes("://") || before.includes("/")) return false; // URL/path
  // Fragment guard: adjacent punctuation means the token is part of a larger
  // filename, hidden file, placeholder or glob — not a standalone key.
  // (`jadx-…-all.jar`, `evidence-bundle.zip`, `.env.sample`, `<real.png>`,
  //  `settings.json.bak-<date>`, `next.config.*`)
  const end = absStart + tok.length;
  const prev = absStart > 0 ? text[absStart - 1] : "";
  if (prev === "." || prev === "-" || prev === "<") return false;
  if (text[end] === "-" || text.slice(end, end + 2) === ".*") return false;
  return true;
}

function extractOccurrences(docPath) {
  const text = readFileSync(docPath, "utf8");
  const lines = text.split("\n");
  const occ = []; // {tok, line, start, end} absolute offsets into text
  const push = (tok, lineNo, absStart) =>
    occ.push({ tok, line: lineNo, start: absStart, end: absStart + tok.length });
  let inFence = false;
  let lineStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
    } else if (inFence) {
      for (const m of line.matchAll(UPPER_RE))
        if (m[0].length >= UPPER_MIN) push(m[0], i + 1, lineStart + m.index);
      for (const m of line.matchAll(DOTTED_RE))
        if (dottedOk(text, lineStart + m.index, m[0])) push(m[0], i + 1, lineStart + m.index);
    } else {
      for (const sm of line.matchAll(SPAN_RE)) {
        const span = sm[1];
        const spanStart = lineStart + sm.index + 1; // offset of span content
        const hasSlash = span.includes("/");
        for (const m of span.matchAll(UPPER_RE))
          if (m[0].length >= UPPER_MIN) push(m[0], i + 1, spanStart + m.index);
        if (!hasSlash && !span.includes("://")) {
          for (const m of span.matchAll(DOTTED_RE))
            if (dottedOk(text, spanStart + m.index, m[0])) push(m[0], i + 1, spanStart + m.index);
        }
      }
    }
    lineStart += line.length + 1;
  }
  return { text, occ };
}

// --- published set (mirrors evals/docs.test.mjs) ----------------------------

function publishedDocs(root) {
  const files = [];
  for (const f of readdirSync(root)) {
    if (f.endsWith(".md")) {
      const abs = path.join(root, f);
      if (statSync(abs).isFile()) files.push(abs);
    }
  }
  const walkMd = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walkMd(abs);
      else if (e.name.endsWith(".md")) files.push(abs);
    }
  };
  for (const dir of ["docs", "agents"]) walkMd(path.join(root, dir));
  const recipes = path.join(root, "examples/recipes/README.md");
  if (existsSync(recipes)) files.push(recipes);
  return files.sort();
}

// --- main -------------------------------------------------------------------

const t0 = Date.now();
const argv = process.argv.slice(2);
let root = DEFAULT_ROOT;
const ri = argv.indexOf("--root");
if (ri >= 0) {
  root = path.resolve(argv[ri + 1] ?? "");
  argv.splice(ri, 2);
}
const all = argv.includes("--all");
if (all) argv.splice(argv.indexOf("--all"), 1);
const docArgs = argv.filter((a) => !a.startsWith("--"));

let docs = all ? publishedDocs(root) : [];
for (const d of docArgs) {
  const abs = path.isAbsolute(d) ? d : path.resolve(process.cwd(), d);
  if (!docs.includes(abs)) docs.push(abs);
}
if (docs.length === 0) {
  console.log("usage: node identifier-lint.mjs [--root DIR] [--all] [doc.md ...]");
  process.exit(0);
}

const corpus = buildCorpus(root);
const errors = [];
const flagged = new Map(); // tok -> Set("relpath:line")
let negatedSkipped = 0;
const seen = new Set(); // unique identifiers checked

for (const doc of docs) {
  let parsed;
  try {
    parsed = extractOccurrences(doc);
  } catch (e) {
    errors.push(`${doc}: ${e.message}`);
    continue;
  }
  const rel = path.relative(root, doc) || doc;
  for (const o of parsed.occ) {
    seen.add(o.tok);
    if (negated(parsed.text, o.start, o.end)) {
      negatedSkipped++;
      continue;
    }
    if (!inCorpus(o.tok, corpus, root)) {
      if (!flagged.has(o.tok)) flagged.set(o.tok, new Set());
      flagged.get(o.tok).add(`${rel}:${o.line}`);
    }
  }
}

const elapsed = Date.now() - t0;
if (errors.length > 0) {
  console.log(`IDENTIFIER-LINT ERROR — ${errors.length} read/analyze error(s), never a pass:`);
  for (const e of errors) console.log(`  ${e}`);
  process.exit(2);
}

const names = [...flagged.keys()].sort();
console.log(
  `IDENTIFIER-LINT ${flagged.size > 0 ? "REVIEW-IDENT" : "OK"} — ` +
    `${docs.length} doc(s), ${corpus.count} code file(s) indexed, ` +
    `${seen.size} unique identifier(s), ${flagged.size} flagged, ` +
    `${negatedSkipped} negation-skipped, ${elapsed}ms`,
);
for (const tok of names) {
  const occs = [...flagged.get(tok)].sort();
  console.log(`  ${tok}`);
  const shown = occs.slice(0, 5);
  console.log(`    ${shown.join(", ")}${occs.length > shown.length ? ` (+${occs.length - shown.length} more)` : ""}`);
}
console.log(
  `summary: verdict=${flagged.size > 0 ? "REVIEW-IDENT" : "OK"} docs=${docs.length} ` +
    `identifiers=${seen.size} flagged=${flagged.size} negated-skipped=${negatedSkipped}`,
);
process.exit(flagged.size > 0 ? 1 : 0);
