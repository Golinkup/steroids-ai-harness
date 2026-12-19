#!/usr/bin/env node
// quality-check.mjs — suspicion report for brain-written docs. No deps, read-only.
//
// Why: the unattended worker's doc goals are verified only by cmd checks
// (`test $(wc -l < file) -ge 40` + `grep -qi <keyword>`). A keyword-soup or
// stub file passes those. This script scores files on soup/stub/hygiene/
// structure signals so a human knows WHICH 10% to spot-read.
//
// Usage:   node quality-check.mjs <doc.md> [doc2.md ...]
// Output:  ranked list, worst-first, one verdict line per file.
// Exit:    always 0 — this is a report, not a gate.
//
// Signals:
//   (a) keyword soup: repeated-4-gram fraction, unique/total word ratio,
//       count of pure-keyword-list and single-word-bullet lines
//   (b) stubs: lines < 3 words, bullet-only files, headings with no body
//   (c) hygiene: /home/... absolute paths, TODO/PLACEHOLDER tokens,
//       duplicated sentences
//   (d) structure: heading count vs length (words per heading),
//       code-fence balance

import { readFileSync } from "node:fs";

const STOPWORDS = new Set(
  ("the a an and or but is are was were be been being of to in on for with as by at from it its " +
    "this that these those not no can cannot will would should could has have had do does did so if " +
    "then than when where which who what how why all any each every some more most other another " +
    "only own same also very just now up down out off over under again further once here there " +
    "into about after before between during without within across per via one two three").split(" "),
);

const TODO_RE = /\b(TODO|FIXME|PLACEHOLDER|TBD|LOREM\s+IPSUM|XXX+)\b/i;
const HOME_RE = /\/home\/[A-Za-z0-9_.\/-]+/g;

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const wordsOf = (line) => (line.toLowerCase().match(/[a-z0-9]+/g) ?? []);

function analyze(path) {
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n");

  // Classify lines: code-fence interior, heading, blank, prose/bullet.
  let inFence = false;
  const fenceTick = (s) => /^\s*(```|~~~)/.test(s);
  const kind = [];
  let fenceCount = 0;
  for (const line of lines) {
    if (fenceTick(line)) {
      fenceCount++;
      inFence = !inFence;
      kind.push("code");
    } else if (inFence) {
      kind.push("code");
    } else if (/^\s*#{1,6}\s/.test(line)) {
      kind.push("heading");
    } else if (line.trim() === "") {
      kind.push("blank");
    } else {
      kind.push("prose");
    }
  }
  const fencesBalanced = fenceCount % 2 === 0;

  // Word stream (non-code lines) for n-gram / vocabulary stats.
  const proseLines = [];
  const allWords = [];
  lines.forEach((line, i) => {
    if (kind[i] !== "code" && line.trim() !== "") {
      proseLines.push({ line, i, isHeading: kind[i] === "heading" });
      allWords.push(...wordsOf(line));
    }
  });

  // (a) keyword-soup metrics
  const totalWords = allWords.length;
  const uniq = new Set(allWords);
  const uniqueRatio = totalWords ? uniq.size / totalWords : 0;
  let quadTotal = 0;
  const quadSeen = new Set();
  for (let i = 0; i + 3 < allWords.length; i++) {
    const g = allWords[i] + " " + allWords[i + 1] + " " + allWords[i + 2] + " " + allWords[i + 3];
    quadTotal++;
    quadSeen.add(g);
  }
  const rep4 = quadTotal ? 1 - quadSeen.size / quadTotal : 0;

  let kwListLines = 0; // pure keyword lists / vocab runs, no stopwords
  let singleWordBullets = 0;
  let proseCount = 0;
  let bulletCount = 0;
  let shortLines = 0; // < 3 words
  const headings = [];
  proseLines.forEach(({ line, i, isHeading }) => {
    const w = wordsOf(line);
    if (isHeading) headings.push(i);
    else {
      proseCount++;
      if (/^\s*[-*+]\s+/.test(line)) bulletCount++;
      if (w.length < 3) shortLines++;
      if (/^\s*[-*+]\s+[^\s]+\s*$/.test(line)) singleWordBullets++;
      const stripped = line.replace(/^\s*[-*+]\s+|^\s*\d+[.)]\s+/, "");
      const commas = (stripped.match(/,/g) ?? []).length;
      const noStop = w.length > 0 && !w.some((t) => STOPWORDS.has(t));
      const noEndPunct = !/[.!?:]$/.test(stripped.trim());
      if (w.length >= 4 && noStop && noEndPunct && (commas >= 2 || w.length >= 5)) kwListLines++;
    }
  });
  const kwFrac = proseCount ? (kwListLines + singleWordBullets) / proseCount : 0;
  const shortFrac = proseCount ? shortLines / proseCount : 0;
  const bulletOnly = proseCount >= 5 && bulletCount / proseCount >= 0.9;

  // (b) headings with no body (next non-blank non-heading line is a heading or EOF)
  let emptyHeadings = 0;
  headings.forEach((hi, k) => {
    let j = hi + 1;
    while (j < lines.length && (lines[j].trim() === "" || /^\s*#{1,6}\s/.test(lines[j]))) j++;
    if (j >= lines.length || kind[j] === "heading") emptyHeadings++;
    void k;
  });
  const emptyHFrac = headings.length ? emptyHeadings / headings.length : 0;

  // (c) hygiene
  const homePaths = (raw.match(HOME_RE) ?? []).length;
  const todoTokens = (raw.match(new RegExp(TODO_RE.source, "gi")) ?? []).length;
  const proseText = lines
    .filter((_, i) => kind[i] !== "code")
    .join(" ")
    .replace(/\s+/g, " ");
  const sentences = proseText
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 30);
  const sentCounts = new Map();
  for (const s of sentences) sentCounts.set(s, (sentCounts.get(s) ?? 0) + 1);
  let dupSentences = 0;
  for (const n of sentCounts.values()) if (n > 1) dupSentences += n - 1;
  const dupFrac = sentences.length ? dupSentences / sentences.length : 0;

  // (d) structure
  const wordsPerHeading = headings.length ? totalWords / headings.length : totalWords;
  const headingsPer100w = totalWords ? (headings.length / totalWords) * 100 : 0;

  // Score (0..100). Weights chosen so synthetic soup/stubs saturate and
  // normal prose stays low; calibrate against real corpus in QUALITY.md.
  const rep4Part = clamp01(rep4 / 0.5) * 25;
  const uniqPart = clamp01((0.5 - uniqueRatio) / 0.3) * 20;
  const kwPart = clamp01(kwFrac / 0.3) * 20;
  const shortPart = clamp01(shortFrac / 0.4) * 15;
  const bulletPart = bulletOnly ? 10 : 0;
  const emptyHPart = clamp01(emptyHFrac / 0.3) * 10;
  const hygPart = Math.min(20, homePaths * 4 + todoTokens * 4 + dupFrac * 25);
  let structPart = fencesBalanced ? 0 : 8;
  if (headings.length >= 3) structPart += wordsPerHeading < 15 ? 12 : wordsPerHeading < 30 ? 6 : 0;
  // Headings-only file with zero body lines: the worst stub shape, rank it worst.
  if (headings.length >= 3 && emptyHeadings === headings.length && proseCount === 0) structPart += 25;
  const score = Math.min(100, Math.round(rep4Part + uniqPart + kwPart + shortPart + bulletPart + emptyHPart + hygPart + structPart));

  const verdict = score >= 45 ? "LIKELY-SOUP" : score >= 18 ? "REVIEW" : "OK";

  return {
    path,
    score,
    verdict,
    m: {
      lines: lines.length,
      words: totalWords,
      headings: headings.length,
      rep4: rep4.toFixed(2),
      uniq: uniqueRatio.toFixed(2),
      kwLines: `${kwListLines + singleWordBullets}/${proseCount}`,
      shortFrac: shortFrac.toFixed(2),
      bulletOnly,
      emptyH: `${emptyHeadings}/${headings.length}`,
      home: homePaths,
      todo: todoTokens,
      dupSent: dupFrac.toFixed(2),
      wph: Math.round(wordsPerHeading),
      h100w: headingsPer100w.toFixed(1),
      fences: fencesBalanced ? "ok" : `UNBALANCED(${fenceCount})`,
      parts: { rep4Part, uniqPart, kwPart, shortPart, bulletPart, emptyHPart, hygPart, structPart },
    },
  };
}

// v2 (2026-12-18, QUALITY-CEILING §a): --gate N turns this into a gate —
// exit 1 when score >= N, exit 2 on read/analyze error, report mode unchanged.
const _rest = process.argv.slice(2);
const _g = _rest.indexOf("--gate");
const GATE = _g >= 0 ? Number(_rest[_g + 1]) : null;
const files = _g >= 0 ? _rest.filter((_, i) => i !== _g && i !== _g + 1) : _rest;
if (files.length === 0) {
  console.log("usage: node quality-check.mjs <doc.md> [more.md ...]");
  process.exit(0);
}

const results = [];
for (const f of files) {
  try {
    results.push(analyze(f));
  } catch (e) {
    results.push({ path: f, score: -1, verdict: `ERROR: ${e.message}`, m: null });
  }
}
results.sort((a, b) => b.score - a.score);

console.log(`QUALITY REPORT — ${results.length} file(s), worst-first (report only, exit 0)`);
console.log("");
for (const r of results) {
  if (!r.m) {
    console.log(`${String(r.score).padStart(3)}  ${"ERROR".padEnd(11)}  ${r.path}`);
    console.log(`      ${r.verdict}`);
    continue;
  }
  const m = r.m;
  console.log(
    `${String(r.score).padStart(3)}  ${r.verdict.padEnd(11)}  ${r.path}`,
  );
  console.log(
    `      rep4=${m.rep4} uniq=${m.uniq} kwLines=${m.kwLines} short=${m.shortFrac}` +
      ` bulletOnly=${m.bulletOnly ? "YES" : "no"} emptyH=${m.emptyH} dupSent=${m.dupSent}` +
      ` /home=${m.home} todo=${m.todo} w/head=${m.wph} head/100w=${m.h100w} fences=${m.fences}` +
      ` lines=${m.lines} words=${m.words}`,
  );
}
console.log("");
const verdicts = results.map((r) => r.verdict);
console.log(
  `summary: LIKELY-SOUP=${verdicts.filter((v) => v === "LIKELY-SOUP").length}` +
    ` REVIEW=${verdicts.filter((v) => v === "REVIEW").length}` +
    ` OK=${verdicts.filter((v) => v === "OK").length}`,
);
if (GATE != null && Number.isFinite(GATE)) {
  const r = results[0];
  if (!r || r.score < 0) process.exit(2); // read/analyze error: never a pass
  process.exit(r.score >= GATE ? 1 : 0);
}
process.exit(0);
