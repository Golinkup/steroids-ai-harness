#!/usr/bin/env node
// structural-check.mjs — PROPOSED vendored file (scripts/structural-check.mjs).
// Structure gate for one doc: exit 0 = pass, 1 = fail, 2 = unreadable.
// Fails when: code fences unbalanced, >30% of headings have no body, or
// (>=3 headings) fewer than 20 words per heading. Calibration 2026-12-18:
// real corpus wph 44-132 / emptyFrac 0.0; stub canaries wph 3-11, emptyFrac 0.63.
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) { console.error("usage: structural-check.mjs <doc.md>"); process.exit(2); }
let lines;
try { lines = readFileSync(file, "utf8").split("\n"); }
catch { console.error(`cannot read ${file}`); process.exit(2); }

let fence = false; const headings = []; let empty = 0; let words = 0;
for (let i = 0; i < lines.length; i++) {
  const l = lines[i];
  if (/^\s*(```|~~~)/.test(l)) { fence = !fence; continue; }
  if (fence) continue;
  if (/^\s*#{1,6}\s/.test(l)) { headings.push(i); continue; }
  words += (l.match(/[a-z0-9]+/gi) ?? []).length;
}
if (fence) { console.error("FAIL: unbalanced code fence"); process.exit(1); }
headings.forEach((h) => {
  let j = h + 1;
  while (j < lines.length && (lines[j].trim() === "" || /^\s*#{1,6}\s/.test(lines[j]))) j++;
  if (j >= lines.length || /^\s*#{1,6}\s/.test(lines[j])) empty++;
});
const ef = headings.length ? empty / headings.length : 0;
const wph = headings.length ? Math.round(words / headings.length) : words;
const bad = ef > 0.3 || (headings.length >= 3 && wph < 20);
console.log(`structural: headings=${headings.length} empty=${empty} emptyFrac=${ef.toFixed(2)} wordsPerHeading=${wph} -> ${bad ? "FAIL" : "pass"}`);
process.exit(bad ? 1 : 0);
