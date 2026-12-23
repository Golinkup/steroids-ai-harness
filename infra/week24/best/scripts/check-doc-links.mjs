#!/usr/bin/env node
// check-doc-links.mjs — PROPOSED vendored file (scripts/check-doc-links.mjs).
// Per-goal link resolution for ONE new doc (suite-wide backstop: evals/docs.test.mjs).
// Exit 0 = all relative links resolve, 1 = broken link(s), 2 = unreadable.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const file = process.argv[2];
if (!file) { console.error("usage: check-doc-links.mjs <doc.md>"); process.exit(2); }
let text;
try { text = readFileSync(file, "utf8"); }
catch { console.error(`cannot read ${file}`); process.exit(2); }

const broken = [];
for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
  const raw = m[1].replace(/^<|>$/g, "");
  if (/^(https?:|mailto:)/.test(raw)) continue;
  const [targetPath, anchor] = raw.split("#");
  const target = targetPath ? path.resolve(path.dirname(file), decodeURIComponent(targetPath)) : file;
  if (!existsSync(target)) { broken.push(`${path.basename(file)} -> ${raw} (missing file)`); continue; }
  if (anchor && target.endsWith(".md")) {
    const anchors = new Set(
      readFileSync(target, "utf8").split("\n")
        .filter((l) => /^#{1,6}\s/.test(l))
        .map((l) => l.replace(/^#{1,6}\s+/, "").trim().toLowerCase()
          .replace(/[`*_~]/g, "").replace(/[^\p{L}\p{N} -]/gu, "").replace(/ /g, "-")),
    );
    const a = decodeURIComponent(anchor).replace(/-/g, " ");
    if (!anchors.has(a) && !anchors.has(decodeURIComponent(anchor)))
      broken.push(`${path.basename(file)} -> ${raw} (missing anchor)`);
  }
}
if (broken.length) { console.error("FAIL broken links:\n" + broken.join("\n")); process.exit(1); }
console.log("check-doc-links: all relative links resolve");
process.exit(0);
