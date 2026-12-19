// fix-week-goals.mjs — two pool defects from week24/POOL-INTEGRITY.md, one pass:
// 1) DROP day5-10 + day9-8: their check paths contain the token "laya-rate", which
//    harness/denylist.mjs CIRCULAR_CHECK matches as a filename token -> every check
//    refused -> task never rated -> guaranteed 40-attempt burn. Enforcement stays
//    untouched; the goals go (coverage 114 goals ≈ 6.2 days, still a full week).
// 2) STATE THE CHECK CONTRACT in every remaining WEEK goal: 63 doc goals demanded
//    wc -l >= 40 + keyword greps the goal text never mentioned (guaranteed-fail /
//    burn material for the unattended brain). Append the exact contract per goal.
// Idempotent: refuses to run twice (marker). Backup required before running.
import fs from "node:fs";

const FEEDER = "/home/twigrapper/Projects/steroids-ai-harness/bin/steroids-feeder.mjs";
const DROP = new Set(["day5-10", "day9-8"]);
const src = fs.readFileSync(FEEDER, "utf8");
const START = "const WEEK = ";
const si = src.indexOf(START);
if (si < 0) { console.error("WEEK marker not found"); process.exit(1); }
if (src.includes("CHECK-CONTRACT")) { console.error("already fixed — refusing double-run"); process.exit(1); }
const ei = src.indexOf("\n];", si);
if (ei < 0) { console.error("WEEK terminator not found"); process.exit(1); }
const WEEK = new Function("return " + src.slice(si + START.length, ei + 2))();

const wordsOf = (check) => check.split("&&").map((p) => p.trim().split(/\s+/)[2]).filter(Boolean);
const out = WEEK.filter(([id]) => !DROP.has(id)).map(([id, goal, checks]) => {
  const isTest = String(checks[0]).includes("node --test");
  const contract = isTest
    ? ` At least 3 top-level test() calls; must pass node --test; include: ${wordsOf(checks[1])[0]}. (CHECK-CONTRACT)`
    : ` At least 40 lines; include: ${wordsOf(checks[1]).join(", ")}. (CHECK-CONTRACT)`;
  return [id, goal + contract, checks];
});

const rebuilt = `${START}${JSON.stringify(out, null, 1)};`;
fs.writeFileSync(FEEDER, src.slice(0, si) + rebuilt + src.slice(ei + 2));
console.log(`WEEK rebuilt: ${WEEK.length} -> ${out.length} goals (dropped ${[...DROP].join(", ")}), check contract stated on all.`);