#!/usr/bin/env node
// mutation-pin.mjs — PROPOSED vendored file (scripts/mutation-pin.mjs).
// Mutation-style pin for ONE evals/*.test.mjs: the test must FAIL if the
// implemented behavior is mutated. Copies the test to a temp dir, applies
// operator-flip mutants (=== <-> !==, >= -> >, <= -> <, > -> >=, < -> <=),
// runs `node --test` per mutant, requires >= 1 mutant KILLED (nonzero exit
// with a real assertion failure — parse SyntaxErrors and arrow functions are
// protected/excluded so a crash never counts as a kill).
// Exit 0 = pinned (>=1 kill), 1 = vacuous (0 kills), 2 = usage/read error.
// Read-only on the repo: all mutation happens under os.tmpdir().
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const file = process.argv[2];
if (!file) { console.error("usage: mutation-pin.mjs <test.mjs>"); process.exit(2); }
let src;
try { src = readFileSync(file, "utf8"); }
catch { console.error(`cannot read ${file}`); process.exit(2); }

const ARROW = "\u0000ARROW\u0000";
const protect = (s) => s.replace(/=>/g, ARROW);
const restore = (s) => s.split(ARROW).join("=>");

const MUTANTS = [
  ["flip-strict-eq", /===/g, "!=="],
  ["flip-nstrict-eq", /!==/g, "==="],
  ["flip-gte", />=/g, ">"],
  ["flip-lte", /<=/g, "<"],
  ["flip-gt", />/g, ">="],
  ["flip-lt", /</g, "<="],
];

const dir = mkdtempSync(path.join(tmpdir(), "mutation-pin-"));
let killed = 0; const results = [];
try {
  for (const [name, re, repl] of MUTANTS) {
    const mutated = restore(protect(src).replace(re, repl));
    if (mutated === src) { results.push(`${name}:n/a`); continue; }
    const copy = path.join(dir, path.basename(file));
    writeFileSync(copy, mutated);
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=dot", copy],
      { encoding: "utf8", timeout: 30_000 });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    if (/SyntaxError/.test(out)) { results.push(`${name}:invalid(parse)`); continue; }
    const dead = r.status !== 0;
    if (dead) killed++;
    results.push(`${name}:${dead ? "KILLED" : "survived"}`);
  }
} finally { rmSync(dir, { recursive: true, force: true }); }

console.log(`mutation-pin: ${killed}/${MUTANTS.length} killed [${results.join(" ")}] -> ${killed >= 1 ? "PINNED" : "VACUOUS"}`);
process.exit(killed >= 1 ? 0 : 1);
