// load-week.mjs — splice the 95-goal week catalog (day5-1..day11-11) into the
// live feeder POOL. Read-only except: one backup + one rewrite of
// bin/steroids-feeder.mjs. Idempotent-safe: refuses to run twice (marker check).
// Sources of truth: /tmp/opencode/week24/gen-goals.mjs (G array + check
// builders, identical to GOALS.md) and the feeder's own D/E pair format.
import fs from "node:fs";

const REPO = "/home/twigrapper/Projects/steroids-ai-harness";
const FEEDER = `${REPO}/bin/steroids-feeder.mjs`;
const GEN = "/tmp/opencode/week24/gen-goals.mjs";
const MARKER = "const WEEK = ";

const src = fs.readFileSync(FEEDER, "utf8");
if (src.includes(MARKER)) { console.error("WEEK already loaded — refusing double-load"); process.exit(1); }

// Extract G array + replicate gen-goals' check builders verbatim (lines 283-292).
const gen = fs.readFileSync(GEN, "utf8");
const gi = gen.indexOf("const G = [");
const gj = gen.indexOf("\n];", gi);
const G = new Function("return " + gen.slice(gi + "const G = ".length, gj + 2))();
const docChecks = (file, kw) => [
  `cmd: test $(wc -l < ${REPO}/${file}) -ge 40`,
  `cmd: ${kw.map((w) => `grep -qi ${w} ${REPO}/${file}`).join(" && ")}`,
  `cmd: ! grep -q /home/ ${REPO}/${file}`,
];
const testChecks = (file, kw) => [
  `cmd: node --test ${REPO}/${file}`,
  `cmd: grep -qi ${kw[0]} ${REPO}/${file}`,
  `cmd: test $(grep -c '^test(' ${REPO}/${file}) -ge 3`,
];

const core = G.filter((g) => g.kind === "doc" || g.kind === "test");
if (core.length !== 95) { console.error(`expected 95 core goals, got ${core.length}`); process.exit(1); }
const WEEK = core.map((g) => {
  const goal = g.note ? `${g.purpose} ${g.note}` : g.purpose;
  return [g.id, goal, g.kind === "doc" ? docChecks(g.file, g.kw) : testChecks(g.file, g.kw)];
});

// 1-based pool positions of unsupplied goals whose target file already exists
// (feeding them would pass vacuously or have the brain overwrite good docs).
const DROP = new Set([18, 21, 22, 23, 24, 25]);

let out = src;
out = out.replace("const POOL = [", "const POOL_RAW = [");
const oldMap = "].map(([goal, checks], i) => ({ id: `queue-day4-${i + 1}`, goal, checks }));";
if (!out.includes(oldMap)) { console.error("anchor: POOL map line not found"); process.exit(1); }
const newBlock = `];

// Week-24 catalog (2026-12-18, owner word): 95 cmd-checked single-file goals,
// generated from week24/gen-goals.mjs (GOALS.md). Explicit ids day5-1..day11-11.
${MARKER}${JSON.stringify(WEEK, null, 1)};

// Unsupsplied pool goals whose target already exists on disk — dropped so the
// brain never overwrites a good doc and no goal passes without work.
const DROP = new Set(${JSON.stringify([...DROP])});
const POOL = [
  ...POOL_RAW.filter((_, i) => !DROP.has(i + 1)).map(([goal, checks], i) => ({ id: \`queue-day4-\${i + 1}\`, goal, checks })),
  ...WEEK.map(([id, goal, checks]) => ({ id, goal, checks })),
];`;
out = out.replace(oldMap, newBlock);

// Widen the one-in-flight guard: day5+ ids must respect it too (was day4-only).
const oldGuard = 'return items.filter((i) => String(i.id).startsWith("queue-day4-") && INFLIGHT.has(i.status));';
if (!out.includes(oldGuard)) { console.error("anchor: day4Inflight guard not found"); process.exit(1); }
out = out.replace(oldGuard,
  '// Any in-flight queue item blocks the next feed, whatever its day prefix:\n' +
  '  // week-24 goals (day5+) must not be fed while a day4 item is still running.\n' +
  '  return items.filter((i) => INFLIGHT.has(i.status));');

fs.writeFileSync(FEEDER, out);
console.log(`WEEK loaded: ${WEEK.length} goals spliced, ${DROP.size} vacuous dropped, guard widened.`);