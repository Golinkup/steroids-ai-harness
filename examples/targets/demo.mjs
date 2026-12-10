#!/usr/bin/env node
// demo.mjs — run the harness's verifier against every example target.
//
//   node examples/targets/demo.mjs          (as installed in the repository)
//   node demo.mjs <repoRoot> <targetsDir>   (both arguments optional)
//
// examples/targets/ holds tiny apps that carry a pre-made steroids.contract.json.
// For each of them this demo runs `steroids done verify` in the target's own
// directory and prints one line per target with the verdict. The verdict is
// the verifier's exit status — 0 is the only pass. The demo exits 0 only when
// every target passed, so it can be used as a check of its own.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(process.argv[2] || path.join(HERE, "..", ".."));
const targetsDir = path.resolve(process.argv[3] || path.join(repoRoot, "examples", "targets"));

const targets = fs.existsSync(targetsDir)
  ? fs.readdirSync(targetsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(targetsDir, e.name, "steroids.contract.json")))
      .map((e) => e.name)
      .sort()
  : [];
if (targets.length === 0) {
  console.error(`no example target with a steroids.contract.json found in ${targetsDir}`);
  process.exit(1);
}

let ok = true;
for (const target of targets) {
  const dir = path.join(targetsDir, target);
  const r = spawnSync(process.execPath, [path.join(repoRoot, "harness", "run.mjs"), "done", "verify"], {
    cwd: dir,
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
    encoding: "utf8",
    timeout: 120000,
  });
  const verdict = r.status === 0 ? "DONE_PASS" : r.status === 1 ? "DONE_FAIL" : `exit ${r.status ?? `signal ${r.signal}`}`;
  console.log(`${target}: ${verdict}`);
  if (r.status !== 0) ok = false;
}
console.log(ok ? "TARGETS-OK" : "TARGETS-FAILING");
process.exit(ok ? 0 : 1);
