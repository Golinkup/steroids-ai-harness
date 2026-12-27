// json-audit.mjs — check that CLI `--json` output is parseable and deterministic.
//
// Stable key order has two layers:
//   1. helper layer: anything emitted through json-output.mjs is sorted;
//   2. audit layer: commands not yet migrated still must emit the same key
//      structure on repeated runs. auditJsonOutput() checks both parseability
//      and (for helper output) canonical ordering; auditCliJsonOutputs() runs
//      each command twice and compares key structure across invocations.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stableStringify } from "./json-output.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RUN_MJS = path.resolve(HERE, "..", "run.mjs");

// Commands that always print JSON and have no side effects on project state.
export const DEFAULT_AUDIT_COMMANDS = [
  ["mcp:capabilities"],
  ["mcp:inspect"],
  ["tools", "stats"],
  ["rag", "maxsim", "--query", "[[1,0]]", "--doc", "[[1,0]]"],
  ["tripwires", "list"],
  ["protocol", "openai", "tool", "--tool", '{"name":"x","description":"d","parameters":{"type":"object"}}'],
];

/** Recursively true when every object in `value` has its keys in sorted order. */
export function hasSortedKeys(value) {
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every(hasSortedKeys);
  const keys = Object.keys(value);
  for (let i = 1; i < keys.length; i++) if (keys[i - 1] > keys[i]) return false;
  return keys.every((k) => hasSortedKeys(value[k]));
}

/** Key-order structure only: object key sequences and array shapes, no leaf values. */
export function keyStructure(value) {
  if (Array.isArray(value)) return value.map(keyStructure);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).map((k) => [k, keyStructure(value[k])]));
  }
  return typeof value;
}

/** Audit one JSON document (stdout text). Never throws. */
export function auditJsonOutput(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${error.message}`, sortedKeys: false };
  }
  if (value === null || typeof value !== "object") {
    return { ok: false, error: "top-level JSON value must be an object or array", sortedKeys: false };
  }
  return {
    ok: true,
    error: null,
    sortedKeys: hasSortedKeys(value),
    canonical: hasSortedKeys(value),
    keys: Object.keys(value),
  };
}

/** Default runner: spawn harness/run.mjs with args in the current environment. */
export function defaultRunner(args, env = {}) {
  const r = spawnSync(process.execPath, [RUN_MJS, ...args], {
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, ...env },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * Run each command twice and compare key structure. Returns a report object;
 * `ok` is true only when every command exits 0, emits valid JSON, and keeps
 * the same key structure across both runs.
 */
export function auditCliJsonOutputs({ runner = defaultRunner, commands = DEFAULT_AUDIT_COMMANDS, env = {} } = {}) {
  const results = [];
  for (const args of commands) {
    const first = runner(args, env);
    const second = runner(args, env);
    const parsed = auditJsonOutput(first.stdout);
    const parsedSecond = auditJsonOutput(second.stdout);
    const problems = [];
    if (first.status !== 0) problems.push(`exit ${first.status}: ${String(first.stderr || "").trim().slice(0, 160)}`);
    if (!parsed.ok) problems.push(parsed.error);
    if (second.status !== 0) problems.push(`second run exit ${second.status}`);
    if (!parsedSecond.ok) problems.push(`second run: ${parsedSecond.error}`);
    let stableOrder = false;
    if (parsed.ok && parsedSecond.ok) {
      stableOrder = JSON.stringify(keyStructure(JSON.parse(first.stdout)))
        === JSON.stringify(keyStructure(JSON.parse(second.stdout)));
      if (!stableOrder) problems.push("key order changed between runs");
    }
    results.push({
      command: args.join(" "),
      ok: problems.length === 0,
      stableOrder,
      sortedKeys: parsed.sortedKeys,
      problems,
    });
  }
  return {
    schema: "steroids.json-audit.v1",
    ok: results.every((r) => r.ok),
    canonical: results.every((r) => r.sortedKeys),
    commands: results,
  };
}

/** CLI entrypoint (optional): `node harness/cli/json-audit.mjs` prints the audit. */
export async function cmdJsonAudit(argv = [], { runner, env } = {}) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: steroids json-audit [--json]   # audit CLI JSON outputs for parseability + stable key order");
    return 0;
  }
  const report = auditCliJsonOutputs({ runner, env });
  if (argv.includes("--json")) console.log(stableStringify(report));
  else {
    for (const row of report.commands) {
      console.log(`${row.ok ? "ok" : "FAIL"} ${row.command}${row.stableOrder ? " stable" : ""}${row.sortedKeys ? " sorted" : ""}${row.problems.length ? ` — ${row.problems.join("; ")}` : ""}`);
    }
  }
  return report.ok ? 0 : 1;
}
