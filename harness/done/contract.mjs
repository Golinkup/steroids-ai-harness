// contract.mjs — the "done contract": what must be TRUE before an agent may stop.
//
// A contract lives in the project (steroids.contract.json), is owned by the human,
// and is executed by the harness — never self-reported by the agent. Zero dependencies.
//
//   {
//     "goal": "checkout page works",
//     "checks": [
//       { "id": "tests",  "run": "npm test" },
//       { "id": "build",  "run": "npm run build", "expect": { "stdout_contains": "built" } },
//       { "id": "page",   "type": "web", "url": "http://localhost:3000",
//         "start": "npm start", "assert": { "status": 200, "text_contains": "Checkout" } },
//       { "id": "report", "type": "file", "path": "dist/report.html", "min_bytes": 200 },
//       { "id": "api",    "type": "http", "url": "http://localhost:3000/api/health",
//         "start": "npm start",
//         "assert": { "status": 200, "body_contains": "\"ok\"", "header_equals": { "content-type": "application/json" } } },
//       { "id": "report-data", "type": "json", "run": "node scripts/emit-report.js",
//         "expect": { "path": "summary.passed", "gte": 21 } }
//     ],
//     "limits": { "max_blocks": 12, "timeout_s": 300 }
//   }

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { contractAllowlist } from "../allowlist.mjs";

export const CONTRACT_FILE = "steroids.contract.json";
export const SCHEMA_VERSION = 2;
export const DEFAULT_LIMITS = Object.freeze({ max_blocks: 12, timeout_s: 300 });

export function projectRoot() {
  return path.resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
}
export const contractPath = (root) => path.join(root, CONTRACT_FILE);
export const stateDir = (root) => path.join(root, ".steroids");

/** Locks live OUTSIDE the project so an agent editing the repo can't quietly re-bless a weaker contract. */
export function lockDir() {
  return path.join(process.env.STEROIDS_HOME || path.join(os.homedir(), ".steroids"), "locks");
}
const lockFile = (root) =>
  path.join(lockDir(), `${crypto.createHash("sha256").update(root).digest("hex").slice(0, 16)}.json`);

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]));
  }
  return value;
}
export const fingerprint = (obj) => crypto.createHash("sha256").update(JSON.stringify(stable(obj))).digest("hex");

const inferType = (c) => c.type || (c.run ? (c.expect?.path ? "json" : "command") : c.baseline ? "visual" : c.url ? "web" : c.path ? "file" : null);

/** Migrate an old contract shape to the current schema. Idempotent; never throws. */
export function migrateContract(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const out = { ...raw };
  const version = raw.schema === undefined ? 1 : raw.schema;
  if (version === 1) {
    out.schema = SCHEMA_VERSION;
    // Pre-schema contracts occasionally carried limits at the top level; fold
    // them into `limits` (an explicit limits field still wins).
    if (raw.max_blocks !== undefined || raw.timeout_s !== undefined) {
      out.limits = { ...(raw.limits && typeof raw.limits === "object" && !Array.isArray(raw.limits) ? raw.limits : {}) };
      if (raw.max_blocks !== undefined && out.limits.max_blocks === undefined) out.limits.max_blocks = raw.max_blocks;
      if (raw.timeout_s !== undefined && out.limits.timeout_s === undefined) out.limits.timeout_s = raw.timeout_s;
      delete out.max_blocks;
      delete out.timeout_s;
    }
  } else if (version === SCHEMA_VERSION) {
    out.schema = SCHEMA_VERSION;
  }
  return out;
}
export const migrate = migrateContract;

/** Optional `artifacts` is a path or list of paths a failing check hands the agent. */
export function artifactsOf(check) {
  const raw = check?.artifacts;
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((p) => typeof p === "string" && p.length > 0);
}
// A bare `url` still infers "web" (real browser + screenshot evidence); a browserless
// status/body/header check says `type: "http"` explicitly, and a `run` whose
// `expect.path` is set infers "json".

/** True when every dot segment of p is something jsonGet can walk: a name
 *  ("summary"), an index chain ("results[0][1]"), or a leading index ("[0]").
 *  jsonGet silently skips anything else, so a malformed path would assert
 *  against the wrong node — contracts must not contain one. */
export const jsonPathOk = (p) => String(p ?? "").split(".").every((s) => {
  const m = s.match(/^([^[\]]*)((?:\[\d+\])*)$/);
  return !!m && (m[1] !== "" || m[2] !== "");
});

/** Validate + normalise. Never throws: returns { ok, errors, contract }. */
export function normalize(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: ["contract must be a JSON object"], contract: null };
  const rawSchema = raw.schema === undefined ? 1 : raw.schema;
  if (!Number.isInteger(rawSchema) || rawSchema < 1 || rawSchema > SCHEMA_VERSION) {
    errors.push(`\`schema\` ${JSON.stringify(raw.schema)} is not supported (this harness understands schema 1..${SCHEMA_VERSION})`);
  }
  const migrated = rawSchema >= 1 && rawSchema <= SCHEMA_VERSION ? migrateContract(raw) : raw;
  if (!Array.isArray(migrated.checks) || migrated.checks.length === 0) errors.push("`checks` must be a non-empty array");

  const limits = { ...DEFAULT_LIMITS, ...(migrated.limits && typeof migrated.limits === "object" ? migrated.limits : {}) };
  limits.max_blocks = Math.min(50, Math.max(1, Math.trunc(Number(limits.max_blocks)) || DEFAULT_LIMITS.max_blocks));
  limits.timeout_s = Math.min(3600, Math.max(1, Number(limits.timeout_s) || DEFAULT_LIMITS.timeout_s));

  const seen = new Set();
  const checks = (Array.isArray(migrated.checks) ? migrated.checks : []).map((c, i) => {
    if (!c || typeof c !== "object") { errors.push(`checks[${i}] must be an object`); return null; }
    const type = inferType(c);
    const id = String(c.id || `check-${i + 1}`);
    if (seen.has(id)) errors.push(`duplicate check id "${id}"`);
    seen.add(id);
    if (type === "command") {
      if (!(typeof c.run === "string" && c.run.trim())) errors.push(`check "${id}": \`run\` must be a non-empty string`);
      else if (c.expect && "path" in c.expect) errors.push(`check "${id}": \`expect.path\` needs type "json" (a command check reads raw stdout, not JSON paths)`);
    }
    else if (type === "web" && !/^https?:\/\//i.test(String(c.url || ""))) errors.push(`check "${id}": \`url\` must be http(s)`);
    else if (type === "http" && !/^https?:\/\//i.test(String(c.url || ""))) errors.push(`check "${id}": \`url\` must be http(s)`);
    else if (type === "file" && !(typeof c.path === "string" && c.path)) errors.push(`check "${id}": \`path\` is required`);
    else if (type === "visual") {
      if (!(typeof c.baseline === "string" && c.baseline.trim())) errors.push(`check "${id}": \`baseline\` is required`);
      if (c.url !== undefined) {
        if (!/^https?:\/\//i.test(String(c.url || ""))) errors.push(`check "${id}": \`url\` must be http(s)`);
      } else if (!(typeof (c.current ?? c.path) === "string" && String(c.current ?? c.path).trim())) {
        errors.push(`check "${id}": visual check needs \`url\` or \`current\`/\`path\``);
      }
      if (c.threshold !== undefined && (!Number.isFinite(Number(c.threshold)) || Number(c.threshold) < 0 || Number(c.threshold) > 100)) {
        errors.push(`check "${id}": \`threshold\` must be a number 0-100`);
      }
    }
    else if (type === "json") {
      if (!(typeof c.run === "string" && c.run.trim())) errors.push(`check "${id}": \`run\` must be a non-empty string`);
      else if (!(c.expect && typeof c.expect.path === "string" && c.expect.path)) errors.push(`check "${id}": \`expect.path\` is required (dot path into the JSON output, e.g. "summary.passed" or "results[0].id")`);
      else if (!jsonPathOk(c.expect.path)) errors.push(`check "${id}": \`expect.path\` "${c.expect.path}" is malformed — each segment must be a name or name[0] (e.g. "results[0].id")`);
      else if (!["equals", "exists", "contains", "gt", "gte", "lt", "lte"].some((k) => k in c.expect)) errors.push(`check "${id}": \`expect\` needs one of equals/exists/contains/gt/gte/lt/lte`);
      else if ("exists" in c.expect && typeof c.expect.exists !== "boolean") errors.push(`check "${id}": \`expect.exists\` must be a boolean (exists: "false" would read as true)`);
    }
    else if (!["command", "web", "file", "http", "json", "visual"].includes(type)) errors.push(`check "${id}": unknown type (use run, url, path, or type "http"/"json"/"visual")`);
    if (c.artifacts !== undefined) {
      const list = Array.isArray(c.artifacts) ? c.artifacts : [c.artifacts];
      if (list.some((p) => typeof p !== "string" || !p.trim())) errors.push(`check "${id}": \`artifacts\` must be a path or array of non-empty paths`);
    }
    if (["web", "http", "visual"].includes(type) && c.auth !== undefined) {
      if (!c.auth || typeof c.auth !== "object" || Array.isArray(c.auth)) errors.push(`check "${id}": \`auth\` must be an object (e.g. { "storage_state": "auth.json" })`);
      else if (c.auth.storage_state !== undefined && !(typeof c.auth.storage_state === "string" && c.auth.storage_state.trim())) errors.push(`check "${id}": \`auth.storage_state\` must be a non-empty path`);
    }
    if (type === "web") {
      for (const [where, entries] of [["paths", c.paths], ["assert.paths", c.assert?.paths]]) {
        if (entries === undefined) continue;
        if (!Array.isArray(entries) || entries.length === 0) { errors.push(`check "${id}": \`${where}\` must be a non-empty array`); continue; }
        entries.forEach((entry, pi) => {
          if (typeof entry === "string") {
            if (!entry.trim()) errors.push(`check "${id}": \`${where}[${pi}]\` must be a non-empty path`);
          } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
            if (!(typeof entry.path === "string" && entry.path.trim())) errors.push(`check "${id}": \`${where}[${pi}].path\` must be a non-empty path`);
            if (entry.status !== undefined && !Number.isInteger(entry.status)) errors.push(`check "${id}": \`${where}[${pi}].status\` must be an integer HTTP status`);
          } else errors.push(`check "${id}": \`${where}[${pi}]\` must be a path string or { path, ...assert } object`);
        });
      }
    }
    if (c.retry !== undefined && (!Number.isInteger(c.retry) || c.retry < 0 || c.retry > 5)) errors.push(`check "${id}": \`retry\` must be an integer 0-5`);
    if (c.retry_delay_ms !== undefined && (!Number.isFinite(Number(c.retry_delay_ms)) || Number(c.retry_delay_ms) < 0 || Number(c.retry_delay_ms) > 10000)) errors.push(`check "${id}": \`retry_delay_ms\` must be 0-10000`);
    return { ...c, id, type, timeout_s: Number(c.timeout_s) || limits.timeout_s };
  }).filter(Boolean);

  // S2: a malformed tool allowlist is a contract error (never read as allow-all).
  const allowlistFields = {};
  for (const key of ["tool_allowlist", "allowlist", "tools"]) {
    if (migrated[key] !== undefined) allowlistFields[key] = migrated[key];
  }
  if (Object.keys(allowlistFields).length) {
    try { contractAllowlist(migrated); }
    catch (e) { errors.push(`\`tool_allowlist\`: ${e.message}`); }
  }

  return {
    ok: errors.length === 0,
    errors,
    contract: { schema: Number.isInteger(migrated.schema) ? migrated.schema : SCHEMA_VERSION, goal: typeof migrated.goal === "string" ? migrated.goal : "", checks, limits, ...allowlistFields },
  };
}

/** Read the contract from disk. { exists, ok, errors, contract, raw, fingerprint } */
export function loadContract(root = projectRoot()) {
  const file = contractPath(root);
  if (!fs.existsSync(file)) return { exists: false, ok: false, errors: [], contract: null, file };
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { return { exists: true, ok: false, errors: [`${CONTRACT_FILE} is not valid JSON: ${e.message}`], contract: null, file }; }
  const migrated = migrateContract(raw);
  const norm = normalize(raw);
  return { exists: true, file, raw, migrated, fingerprint: fingerprint(raw), ...norm };
}

export function writeContract(root, contract) {
  const out = contract && typeof contract === "object" && !Array.isArray(contract)
    ? { schema: SCHEMA_VERSION, ...contract }
    : contract;
  fs.writeFileSync(contractPath(root), `${JSON.stringify(out, null, 2)}\n`);
}

export function lock(root, fp, maxBlocks = DEFAULT_LIMITS.max_blocks) {
  fs.mkdirSync(lockDir(), { recursive: true });
  fs.writeFileSync(lockFile(root), JSON.stringify({ root, sha256: fp, max_blocks: maxBlocks, at: new Date().toISOString() }, null, 2));
}
/** The human's lock record (or null). Its max_blocks wins over whatever a tampered contract claims. */
export function lockInfo(root) {
  try { return JSON.parse(fs.readFileSync(lockFile(root), "utf8")); } catch { return null; }
}
export function unlock(root) {
  try { fs.unlinkSync(lockFile(root)); return true; } catch { return false; }
}
/** "unlocked" | "locked" (matches) | "tampered" (contract changed since the human locked it) */
export function lockStatus(root, fp) {
  let rec;
  try { rec = JSON.parse(fs.readFileSync(lockFile(root), "utf8")); } catch { return "unlocked"; }
  return rec.sha256 === fp ? "locked" : "tampered";
}
