// restore-trap-goals.mjs — re-add day5-10 (docs/laya-rate.md) + day9-8
// (evals/laya-rate.test.mjs) to the feeder WEEK pool now that the wave-3
// denylist fix removed the CIRCULAR_CHECK false-positive that killed them.
// Entries come from steroids-feeder.mjs.bak-20261218-0200 (pre-drop) and get
// the same CHECK-CONTRACT augmentation as every other week goal. Idempotent.
import fs from "node:fs";

const FEEDER = "/home/twigrapper/Projects/steroids-ai-harness/bin/steroids-feeder.mjs";
const BAK = "/home/twigrapper/Projects/steroids-ai-harness/bin/steroids-feeder.mjs.bak-20261218-0200";
const WANT = new Set(["day5-10", "day9-8"]);

const extract = (src) => {
  const si = src.indexOf("const WEEK = ");
  const ei = src.indexOf("\n];", si);
  return { arr: new Function("return " + src.slice(si + "const WEEK = ".length, ei + 2))(), si, ei };
};
const cur = fs.readFileSync(FEEDER, "utf8");
const bak = fs.readFileSync(BAK, "utf8");
const C = extract(cur);
const B = extract(bak);
if (C.arr.some(([id]) => WANT.has(id))) { console.error("already restored — refusing"); process.exit(1); }

const wordsOf = (check) => check.split("&&").map((p) => p.trim().split(/\s+/)[2]).filter(Boolean);
const augment = ([id, goal, checks]) => {
  const isTest = String(checks[0]).includes("node --test");
  const contract = isTest
    ? ` At least 3 top-level test() calls; must pass node --test; include: ${wordsOf(checks[1])[0]}. (CHECK-CONTRACT)`
    : ` At least 40 lines; include: ${wordsOf(checks[1]).join(", ")}. (CHECK-CONTRACT)`;
  return [id, goal + contract, checks];
};
const restored = B.arr.filter(([id]) => WANT.has(id)).map(augment);
if (restored.length !== WANT.size) { console.error(`expected ${WANT.size} entries in backup, got ${restored.length}`); process.exit(1); }

const merged = [...C.arr, ...restored];
const rebuilt = `const WEEK = ${JSON.stringify(merged, null, 1)};`;
fs.writeFileSync(FEEDER, cur.slice(0, C.si) + rebuilt + cur.slice(C.ei + 2));
console.log(`restored ${restored.map(([id]) => id).join(", ")}; pool now ${21 + merged.length} goals.`);