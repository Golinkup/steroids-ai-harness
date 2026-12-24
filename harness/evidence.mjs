#!/usr/bin/env node
// evidence.mjs — pure validation for task-bound screenshot + Laya evidence.
// No side effects here so the gate and the test suite share one verdict.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { importLib } from "./paths.mjs";
import { listMcpItems, readMcpResource } from "./core/mcp-client.mjs";

// Resolve the repo/host sibling without hardcoding either installation layout.
// visual-compare is import-safe; its CLI only runs when invoked directly.
const { scoreImages } = await importLib("visual-compare.mjs");

export const MIN_BYTES = 100;
export const DEFAULT_HOME = process.env.HOME || "/home/TWIG";

/** SHA-256 of a buffer — reused by `run.mjs evidence pack` for the manifest. */
export const sha256Of = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/** Evidence file matching a pinned task: per-session file, else the global one. */
export function evidencePathFor(task, home = DEFAULT_HOME) {
  const file = task?.taskFile;
  if (file && path.basename(file) !== "HARNESS-TASK.json") {
    return path.join(path.dirname(file), `${path.basename(file, ".json")}.evidence.json`);
  }
  return path.join(home, "HARNESS-TASK.evidence.json");
}

export function comparePathFor(task, home = DEFAULT_HOME) {
  const file = task?.taskFile;
  if (file && path.basename(file) !== "HARNESS-TASK.json") {
    return path.join(path.dirname(file), `${path.basename(file, ".json")}.compare.json`);
  }
  return path.join(home, "HARNESS-TASK.compare.json");
}

export function readEvidence(file, fsm = fs) {
  try { return JSON.parse(fsm.readFileSync(file, "utf8")); }
  catch { return null; }
}

/**
 * Prove a screenshot is a real, non-uniform image. A fixed Laya sentence and
 * an arbitrary >=100-byte file proved only that *something* existed; a blank
 * or truncated file passed. Magic bytes plus a Pillow colour count prove an
 * actual frame was captured. No semantics are claimed — a human still judges
 * whether the content is correct.
 */
export function imageProofOf(file, home = DEFAULT_HOME) {
  const p = path.isAbsolute(file || "") ? file : path.join(home, file || "");
  let buf;
  try { buf = fs.readFileSync(p); } catch { return { ok: false, reason: `screenshot file gone: ${p}` }; }
  const png = buf.length > 8 && buf[0] === 0x89 && buf.slice(1, 4).toString() === "PNG";
  const jpg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (!png && !jpg) return { ok: false, reason: `not a PNG/JPEG image: ${p}`, bytes: buf.length };
  const py = `
from PIL import Image
import sys
im = Image.open(sys.argv[1]).convert('RGB')
im.thumbnail((96,96))
colors = len(set(im.getdata()))
print(colors)
`;
  let colors = 0;
  try {
    const r = spawnSync("python3", ["-c", py, p], { encoding: "utf8", timeout: 20000 });
    colors = Number(String(r.stdout || "").trim());
  } catch { return { ok: false, reason: "Pillow decode unavailable", bytes: buf.length }; }
  if (!Number.isFinite(colors) || colors < 2) {
    return { ok: false, reason: `image is blank/uniform (${colors} colours)`, bytes: buf.length };
  }
  return { ok: true, decodable: true, colors, bytes: buf.length, path: p };
}

/**
 * Checks, in order: record -> task match -> captured after pin -> real
 * screenshot still on disk -> Laya actually consulted. Any failure closes the
 * gate, the same fail-closed rule used for a stale VM score cache.
 */
export function evidenceStatus(ev, task, nowMs = Date.now(), fsm = fs, home = DEFAULT_HOME, imageValidator = imageProofOf) {
  const checks = { record: false, task: false, fresh: false, screenshot: false, realImage: false };
  const fail = (reason) => ({ ok: false, reason, checks });
  if (!ev || typeof ev !== "object") return fail("no evidence record");
  checks.record = true;

  const taskId = task?.task?.id ?? task?.id ?? null;
  if (!taskId || !ev.taskId) return fail("evidence record has no task id");
  if (ev.taskId !== taskId) return fail(`evidence belongs to task ${ev.taskId}, not ${taskId}`);
  checks.task = true;

  const ts = Date.parse(ev.ts ?? "");
  if (!Number.isFinite(ts)) return fail("evidence has no valid timestamp");
  if (ts > nowMs + 60_000) return fail("evidence timestamp is in the future");
  const pinFile = task?.taskFile;
  if (!pinFile) return fail("task has no pin file to compare evidence against");
  // Prefer the stable pin time recorded in the task; fall back to the file
  // mtime for tasks pinned before pinnedAt existed.
  let pinMs = Date.parse(task?.pinnedAt ?? task?.task?.pinnedAt ?? "");
  if (!Number.isFinite(pinMs)) {
    try { pinMs = fsm.statSync(pinFile).mtimeMs; }
    catch { return fail(`cannot stat task pin ${pinFile}`); }
  }
  // 1s tolerance for filesystem timestamp rounding; evidence is written after
  // the pin, never before it.
  if (ts < pinMs - 1000) return fail("evidence predates the task pin");
  checks.fresh = true;

  const validateShot = (shot) => {
    if (!shot?.exists || !Number(shot.bytes) || Number(shot.bytes) < MIN_BYTES) {
      return `screenshot missing or under ${MIN_BYTES} bytes`;
    }
    const p = path.isAbsolute(shot.path ?? "") ? shot.path : path.join(home, shot.path ?? "");
    try {
      const st = fsm.statSync(p);
      if (!st.isFile() || st.size < MIN_BYTES) return `screenshot file invalid: ${p}`;
      if (st.size !== Number(shot.bytes)) return `screenshot changed since evidence was recorded: ${p}`;
    } catch { return `screenshot file gone: ${p}`; }
    return null;
  };
  // Validate both the primary field and every extra width; an inconsistent
  // record must not pass by hiding behind a valid sibling.
  const allShots = Array.isArray(ev.screenshots) ? [...ev.screenshots] : [];
  if (ev.screenshot && Object.keys(ev.screenshot).length) allShots.push(ev.screenshot);
  if (!allShots.length) allShots.push({});
  // The same shot is often recorded in both `screenshots` and `screenshot`.
  const uniq = [...new Map(allShots.map((s) => [s.path || JSON.stringify(s), s])).values()];
  for (const shot of uniq) {
    const why = validateShot(shot);
    if (why) return fail(why);
  }
  checks.screenshot = true;

  // Never trust imageProofs embedded in a mutable evidence record. Decode every
  // current file again; the optional validator keeps unit tests hermetic.
  const proofs = [];
  for (const shot of uniq) {
    const p = path.isAbsolute(shot.path ?? "") ? shot.path : path.join(home, shot.path ?? "");
    let proof;
    try { proof = imageValidator(p, home); }
    catch (error) { return fail(`screenshot validation failed: ${error?.message ?? error}`); }
    if (!proof?.ok || proof.decodable !== true || Number(proof.colors) < 2) {
      return fail(`screenshot is not a real image: ${proof?.reason || "no proof"}`);
    }
    proofs.push(proof);
  }
  checks.realImage = true;

  return {
    ok: true,
    reason: `task ${taskId}: ${uniq.length} real image(s), ${Math.min(...proofs.map((p) => p.colors))}+ colours`,
    checks,
  };
}

/**
 * Parity verdict from visual-compare.mjs: fresh, right task, every compared
 * width has both files, and the worst-width similarity clears the threshold.
 */
export function parityStatus(rec, task, nowMs = Date.now(), fsm = fs, pairScorer = scoreImages) {
  const checks = { record: false, task: false, fresh: false, shots: false, score: false };
  const fail = (reason) => ({ ok: false, reason, checks });
  if (!rec || typeof rec !== "object") return fail("no visual comparison record");
  checks.record = true;
  const taskId = task?.task?.id ?? task?.id ?? null;
  if (!taskId || !rec.taskId || rec.taskId !== taskId) return fail("visual comparison has the wrong task id");
  checks.task = true;
  const ts = Date.parse(rec.ts ?? "");
  if (!Number.isFinite(ts) || ts > nowMs + 60_000) return fail("visual comparison has no valid timestamp");
  const pinFile = task?.taskFile;
  if (!pinFile) return fail("task has no pin file");
  // Prefer the stable pin time recorded in the task; fall back to the file
  // mtime for tasks pinned before pinnedAt existed.
  let pinMs = Date.parse(task?.pinnedAt ?? task?.task?.pinnedAt ?? "");
  if (!Number.isFinite(pinMs)) {
    try { pinMs = fsm.statSync(pinFile).mtimeMs; }
    catch { return fail(`cannot stat task pin ${pinFile}`); }
  }
  if (ts < pinMs - 1000) return fail("visual comparison predates the task pin");
  checks.fresh = true;
  const widths = Array.isArray(rec.widths) ? rec.widths : [];
  if (!widths.length) return fail("visual comparison has no widths");
  const actualScores = [];
  for (const w of widths) {
    for (const p of [w.targetPath, w.buildPath]) {
      try {
        const st = fsm.statSync(p);
        if (!st.isFile() || st.size < MIN_BYTES) return fail(`comparison image invalid: ${p}`);
      } catch { return fail(`comparison image gone: ${p}`); }
    }
    let actual;
    try { actual = pairScorer({ path: w.targetPath }, { path: w.buildPath }); }
    catch (error) { return fail(`visual comparison failed: ${error?.message ?? error}`); }
    if (!Number.isFinite(actual) || actual < 0 || actual > 100) {
      return fail(`visual parity could not be recomputed for ${w.targetPath} and ${w.buildPath}`);
    }
    if (Number(w.similarity) !== actual) {
      return fail(`recorded width parity ${Number(w.similarity)} does not match recomputed ${actual}`);
    }
    actualScores.push(actual);
  }
  checks.shots = true;
  const threshold = Number(task?.parityThreshold ?? 95);
  const score = Math.min(...actualScores);
  if (Number(rec.score) !== score) {
    return fail(`recorded visual parity ${Number(rec.score)} does not match recomputed ${score}`);
  }
  if (score < threshold) return fail(`visual parity ${score}/${threshold} below threshold`);
  checks.score = true;
  return {
    ok: true,
    reason: `task ${taskId}: visual parity ${score}/${threshold} across ${widths.length} width(s)`,
    checks,
  };
}

// --- MCP resource/prompt evidence snapshots (A11) ---------------------------
// A snapshot is a bounded, deterministic JSON record of what an external MCP
// server advertises and returns for read-only resources/prompts. It is written
// only after every list query succeeds; a dead or broken server returns
// {ok:false, reason} and writes nothing, so no file can pretend to be evidence.

export const MCP_SNAPSHOT_SCHEMA = "steroids.mcp-snapshot.v1";
export const MCP_SNAPSHOT_MAX_RESOURCE_BYTES = 4096;
export const MCP_SNAPSHOT_MAX_ITEMS = 500;

/** Stable JSON (sorted object keys, undefined keys dropped) for hashing. */
export function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

/** SHA-256 of the canonical JSON encoding of any JSON value. */
export function sha256OfJson(value) {
  return sha256Of(Buffer.from(canonicalJson(value), "utf8"));
}

function snapshotNow(now) {
  if (now === undefined || now === null) return new Date().toISOString();
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`snapshotMcpServer: invalid now value: ${String(now)}`);
  }
  return date.toISOString();
}

function boundedInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function hashBody(body) {
  const buf = Buffer.from(canonicalJson(body), "utf8");
  return { bytes: buf.length, sha256: sha256Of(buf) };
}

function resourceBody(item) {
  return {
    uri: String(item?.uri ?? ""),
    name: item?.name ?? null,
    description: item?.description ?? null,
    mimeType: item?.mimeType ?? null,
    ...(Number.isFinite(item?.size) ? { size: Number(item.size) } : {}),
  };
}

function templateBody(item) {
  return {
    uriTemplate: String(item?.uriTemplate ?? ""),
    name: item?.name ?? null,
    description: item?.description ?? null,
  };
}

function promptBody(item) {
  const args = Array.isArray(item?.arguments)
    ? item.arguments.map((a) => ({
        name: String(a?.name ?? ""),
        description: a?.description ?? null,
        required: a?.required === true,
      }))
    : [];
  return {
    name: String(item?.name ?? ""),
    description: item?.description ?? null,
    arguments: args,
  };
}

function snapshotResourceContents(contents, maxResourceBytes) {
  const buf = Buffer.from(canonicalJson(contents), "utf8");
  const texts = [];
  let blobBytes = 0;
  for (const item of contents) {
    if (typeof item?.text === "string") texts.push(item.text);
    if (typeof item?.blob === "string") {
      blobBytes += Buffer.byteLength(item.blob, "base64");
    }
  }
  let text = texts.length ? texts.join("\n") : null;
  let truncated = false;
  if (text !== null && Buffer.byteLength(text, "utf8") > maxResourceBytes) {
    text = Buffer.from(text, "utf8").subarray(0, maxResourceBytes).toString("utf8");
    truncated = true;
  }
  return {
    ok: true,
    bytes: buf.length,
    sha256: sha256Of(buf),
    contentCount: contents.length,
    ...(text !== null ? { text } : {}),
    ...(blobBytes ? { blobBytes } : {}),
    truncated,
  };
}

/**
 * Query a connected MCP client and build the snapshot object (no filesystem).
 * Throws when a list method fails for any reason other than -32601.
 */
export async function collectMcpSnapshot(client, opts = {}) {
  const serverName =
    typeof opts.serverName === "string" && opts.serverName.trim()
      ? opts.serverName.trim()
      : "mcp";
  const ts = snapshotNow(opts.now);
  const maxResourceBytes = boundedInt(
    opts.maxResourceBytes,
    MCP_SNAPSHOT_MAX_RESOURCE_BYTES,
    0,
    1024 * 1024,
  );
  const maxItems = boundedInt(opts.maxItems, MCP_SNAPSHOT_MAX_ITEMS, 1, 5000);
  const readResources = opts.readResources !== false;

  const [resourceList, templateList, promptList] = [
    await listMcpItems(client, "resources/list", "resources", { maxItems }),
    await listMcpItems(client, "resources/templates/list", "resourceTemplates", {
      maxItems,
    }),
    await listMcpItems(client, "prompts/list", "prompts", { maxItems }),
  ];

  const resources = [];
  const sortedResources = [...resourceList.items].sort((a, b) =>
    String(a?.uri ?? "").localeCompare(String(b?.uri ?? "")),
  );
  for (const item of sortedResources) {
    const body = resourceBody(item);
    let read;
    if (!readResources) {
      read = { ok: false, skipped: true, error: "resource reads disabled" };
    } else if (!body.uri) {
      read = { ok: false, error: "resource has no uri" };
    } else {
      try {
        const contents = await readMcpResource(client, body.uri);
        read = snapshotResourceContents(contents, maxResourceBytes);
      } catch (error) {
        read = {
          ok: false,
          ...(error?.code === -32601 ? { unsupported: true } : {}),
          error: error?.message ?? String(error),
        };
      }
    }
    resources.push({ ...body, ...hashBody(body), read });
  }

  const resourceTemplates = [...templateList.items]
    .map((item) => {
      const body = templateBody(item);
      return { ...body, ...hashBody(body) };
    })
    .sort((a, b) => a.uriTemplate.localeCompare(b.uriTemplate));

  const prompts = [...promptList.items]
    .map((item) => {
      const body = promptBody(item);
      return { ...body, ...hashBody(body) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const manifest = {
    resources: resources.map((r) => ({
      uri: r.uri,
      bytes: r.bytes,
      sha256: r.sha256,
      ...(r.read?.ok
        ? { readBytes: r.read.bytes, readSha256: r.read.sha256 }
        : {}),
    })),
    resourceTemplates: resourceTemplates.map((t) => ({
      uriTemplate: t.uriTemplate,
      bytes: t.bytes,
      sha256: t.sha256,
    })),
    prompts: prompts.map((p) => ({
      name: p.name,
      bytes: p.bytes,
      sha256: p.sha256,
    })),
  };
  manifest.sha256 = sha256OfJson(manifest);

  const connection = opts.connection || null;
  const config = connection?.config || null;
  const readErrors = resources.filter((r) => r.read && !r.read.ok && !r.read.skipped).length;

  return {
    schema: MCP_SNAPSHOT_SCHEMA,
    ts,
    server: {
      name: serverName,
      transport: client?.type ?? config?.transport ?? null,
      ...(config?.command ? { command: config.command } : {}),
      ...(Array.isArray(config?.args) ? { args: [...config.args] } : {}),
      ...(connection?.serverInfo ? { serverInfo: connection.serverInfo } : {}),
    },
    capabilities: {
      resources: resourceList.supported,
      resourceTemplates: templateList.supported,
      prompts: promptList.supported,
    },
    limits: { maxItems, maxResourceBytes, readResources },
    truncated: {
      resources: resourceList.truncated,
      resourceTemplates: templateList.truncated,
      prompts: promptList.truncated,
    },
    complete: readErrors === 0 && !resourceList.truncated && !promptList.truncated && !templateList.truncated,
    resources,
    resourceTemplates,
    prompts,
    manifest,
  };
}

/**
 * Verify a snapshot's internal integrity: schema, sorted entries, per-item
 * hashes and the manifest digest. Returns {ok, reason, checks}.
 */
export function verifyMcpSnapshot(snapshot) {
  const checks = { schema: false, sorted: false, items: false, manifest: false };
  const fail = (reason) => ({ ok: false, reason, checks });
  if (!snapshot || typeof snapshot !== "object") return fail("no snapshot object");
  if (snapshot.schema !== MCP_SNAPSHOT_SCHEMA) return fail(`unknown schema: ${snapshot.schema}`);
  checks.schema = true;
  if (!snapshot.manifest || typeof snapshot.manifest !== "object") return fail("missing manifest");

  const resources = Array.isArray(snapshot.resources) ? snapshot.resources : [];
  const templates = Array.isArray(snapshot.resourceTemplates) ? snapshot.resourceTemplates : [];
  const prompts = Array.isArray(snapshot.prompts) ? snapshot.prompts : [];
  for (let i = 1; i < resources.length; i++) {
    if (String(resources[i - 1].uri).localeCompare(String(resources[i].uri)) > 0) {
      return fail("resources are not sorted by uri");
    }
  }
  for (let i = 1; i < templates.length; i++) {
    if (String(templates[i - 1].uriTemplate).localeCompare(String(templates[i].uriTemplate)) > 0) {
      return fail("resourceTemplates are not sorted");
    }
  }
  for (let i = 1; i < prompts.length; i++) {
    if (String(prompts[i - 1].name).localeCompare(String(prompts[i].name)) > 0) {
      return fail("prompts are not sorted by name");
    }
  }
  checks.sorted = true;

  for (const r of resources) {
    const body = resourceBody(r);
    if (r.sha256 !== sha256OfJson(body) || r.bytes !== Buffer.byteLength(canonicalJson(body), "utf8")) {
      return fail(`resource metadata hash mismatch: ${r.uri}`);
    }
  }
  for (const t of templates) {
    const body = templateBody(t);
    if (t.sha256 !== sha256OfJson(body) || t.bytes !== Buffer.byteLength(canonicalJson(body), "utf8")) {
      return fail(`resource template hash mismatch: ${t.uriTemplate}`);
    }
  }
  for (const p of prompts) {
    const body = promptBody(p);
    if (p.sha256 !== sha256OfJson(body) || p.bytes !== Buffer.byteLength(canonicalJson(body), "utf8")) {
      return fail(`prompt hash mismatch: ${p.name}`);
    }
  }
  checks.items = true;

  const expected = {
    resources: resources.map((r) => ({
      uri: r.uri,
      bytes: r.bytes,
      sha256: r.sha256,
      ...(r.read?.ok ? { readBytes: r.read.bytes, readSha256: r.read.sha256 } : {}),
    })),
    resourceTemplates: templates.map((t) => ({
      uriTemplate: t.uriTemplate,
      bytes: t.bytes,
      sha256: t.sha256,
    })),
    prompts: prompts.map((p) => ({
      name: p.name,
      bytes: p.bytes,
      sha256: p.sha256,
    })),
  };
  const { sha256: recorded, ...manifestBody } = snapshot.manifest;
  if (canonicalJson(manifestBody) !== canonicalJson(expected)) {
    return fail("manifest entries do not match snapshot items");
  }
  if (recorded !== sha256OfJson(expected)) {
    return fail("manifest digest mismatch");
  }
  checks.manifest = true;
  return {
    ok: true,
    reason: `manifest ${recorded.slice(0, 12)} (${resources.length} resources, ${prompts.length} prompts)`,
    checks,
  };
}

function snapshotFileFor({ outFile, evidenceDir, serverName, ts }) {
  if (typeof outFile === "string" && outFile.trim()) return path.resolve(outFile);
  const dir = evidenceDir
    ? path.resolve(evidenceDir)
    : path.join(process.env.HOME || DEFAULT_HOME, ".steroids", "evidence", "mcp");
  const safe = serverName.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64) || "mcp";
  return path.join(dir, `${safe}-${ts.replace(/[:.]/g, "-")}.json`);
}

async function resolveSnapshotSource(source, serverName) {
  if (!source || typeof source !== "object") {
    return { error: "snapshotMcpServer: a ServerRegistry, connection or MCP client is required" };
  }
  if (typeof source.send === "function") {
    return { client: source, connection: null, close: async () => {} };
  }
  if (typeof source.get === "function" && typeof source.connect === "function") {
    const existing = source.get(serverName);
    if (!existing) return { error: `server ${serverName} is not registered` };
    let opened = false;
    if (existing.status !== "connected" || !existing.client) {
      try {
        await source.connect(serverName);
      } catch (error) {
        return { error: `connect failed: ${error?.message ?? error}` };
      }
      opened = true;
    }
    const connection = source.get(serverName);
    if (!connection?.client) return { error: `server ${serverName} is not connected` };
    return {
      client: connection.client,
      connection,
      close: async () => {
        if (opened) {
          try {
            await source.disconnect(serverName);
          } catch {
            /* already closed */
          }
        }
      },
    };
  }
  if (source.client && typeof source.client.send === "function") {
    return { client: source.client, connection: source, close: async () => {} };
  }
  return { error: "snapshotMcpServer: expected a ServerRegistry, connection or MCP client" };
}

/**
 * Query an MCP server (via ServerRegistry, connection, or raw client) and
 * write a bounded JSON snapshot of resources, templates and prompts.
 * Fail closed: if the server is unreachable or a list query fails, returns
 * {ok:false, reason} and writes no file.
 *
 * @param {object} source ServerRegistry, ServerConnection, or client with send()
 * @param {object} opts
 * @param {string} opts.serverName registry/config name (required)
 * @param {string} [opts.outFile] explicit snapshot path
 * @param {string} [opts.evidenceDir] directory (default ~/.steroids/evidence/mcp)
 * @param {string|number|Date} [opts.now] fixed timestamp for deterministic runs
 * @param {number} [opts.maxResourceBytes] content limit per resource (default 4096)
 * @param {number} [opts.maxItems] list cap (default 500)
 * @returns {Promise<{ok:true, file:string, manifestSha256:string, snapshot:object}|{ok:false, reason:string}>}
 */
export async function snapshotMcpServer(source, opts = {}) {
  const serverName =
    typeof opts.serverName === "string" && opts.serverName.trim()
      ? opts.serverName.trim()
      : null;
  if (!serverName) {
    return { ok: false, reason: "snapshotMcpServer: serverName is required" };
  }
  let resolved;
  try {
    resolved = await resolveSnapshotSource(source, serverName);
  } catch (error) {
    return { ok: false, reason: `connect failed: ${error?.message ?? error}` };
  }
  if (resolved.error) return { ok: false, reason: resolved.error };

  try {
    let snapshot;
    try {
      snapshot = await collectMcpSnapshot(resolved.client, {
        ...opts,
        serverName,
        connection: resolved.connection,
      });
    } catch (error) {
      return {
        ok: false,
        reason: `mcp snapshot failed: ${error?.message ?? error}`,
      };
    }
    let file;
    try {
      file = snapshotFileFor({
        outFile: opts.outFile,
        evidenceDir: opts.evidenceDir,
        serverName,
        ts: snapshot.ts,
      });
    } catch (error) {
      return { ok: false, reason: `snapshot path failed: ${error?.message ?? error}` };
    }
    const json = `${JSON.stringify(snapshot, null, 2)}\n`;
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, json);
      fs.renameSync(tmp, file);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* nothing to remove */
      }
      return { ok: false, reason: `cannot write snapshot: ${error?.message ?? error}` };
    }
    return { ok: true, file, manifestSha256: snapshot.manifest.sha256, snapshot };
  } finally {
    await resolved.close?.();
  }
}

/** Read a snapshot file; null when missing or not valid JSON. */
export function readMcpSnapshot(file, fsm = fs) {
  try {
    return JSON.parse(fsm.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// ───────────────────────── evidence bundle zip (E1) ─────────────────────────
// One self-contained `evidence-bundle.zip` per verify run: the JSON report,
// every captured screenshot/snapshot/video/HAR it references, and a sha256
// manifest over the lot. Written with a tiny stored/deflated ZIP encoder so the
// harness stays zero-dependency; external `unzip`/Python zipfile read it.

export const EVIDENCE_BUNDLE_SCHEMA = "steroids.evidence-bundle.v1";

function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 1980) {
    return { time: 0, date: (1 << 5) | 1 }; // 1980-01-01 00:00:00
  }
  return {
    time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | (Math.floor(d.getSeconds() / 2) & 0x1f),
    date: (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f),
  };
}

function normalizeZipName(name) {
  const parts = String(name ?? "").replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
  if (!parts.length) throw new Error("zip entry has an empty name");
  if (parts.some((p) => p === "..")) throw new Error(`unsafe zip entry name: ${name}`);
  return parts.join("/");
}

/**
 * Minimal ZIP archive writer (PKZIP 2.0, method 0 store or 8 deflateRaw).
 * entries: [{ name, data?, path?, mtime? }]. Deterministic order if caller sorts.
 */
export function createZip(entries = [], { compress = true } = {}) {
  const locals = [];
  const centrals = [];
  const used = new Set();
  let offset = 0;
  for (const entry of entries) {
    if (!entry) continue;
    const name = normalizeZipName(entry.name ?? entry.path);
    if (used.has(name)) throw new Error(`duplicate zip entry: ${name}`);
    used.add(name);
    const data = Buffer.isBuffer(entry.data)
      ? entry.data
      : entry.data != null
        ? Buffer.from(String(entry.data), "utf8")
        : fs.readFileSync(entry.path);
    if (data.length > 0xffffffff) throw new Error(`zip entry too large: ${name}`);
    const crc = zlib.crc32(data) >>> 0;
    let method = 0;
    let payload = data;
    if (compress !== false && data.length > 0) {
      const deflated = zlib.deflateRawSync(data, { level: 6 });
      if (deflated.length < data.length) {
        method = 8;
        payload = deflated;
      }
    }
    if (payload.length > 0xffffffff) throw new Error(`zip entry too large: ${name}`);
    const nameBuf = Buffer.from(name, "utf8");
    const { time, date } = dosDateTime(entry.mtime ?? Date.UTC(1980, 0, 1));
    const flags = 0x0800; // UTF-8 names

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // made by Unix, spec 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }
  const count = centrals.length / 2;
  if (count > 0xffff) throw new Error("zip has too many entries (ZIP64 not supported)");
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

/**
 * Build an evidence bundle in memory from entries ({name|path, data|path}).
 * Every entry's bytes + sha256 go into manifest.json (which is itself in the zip).
 */
export function createEvidenceBundle(entries = [], { now = Date.now(), manifestName = "manifest.json", metadata = {}, compress = true } = {}) {
  const packed = [];
  for (const entry of entries) {
    if (!entry) continue;
    let data;
    if (entry.data != null) {
      if (Buffer.isBuffer(entry.data)) data = entry.data;
      else if (entry.data instanceof Uint8Array) data = Buffer.from(entry.data);
      else if (typeof entry.data === "string") data = Buffer.from(entry.data, "utf8");
      else data = Buffer.from(`${JSON.stringify(entry.data, null, 2)}\n`, "utf8");
    } else if (typeof entry.path === "string") {
      data = fs.readFileSync(entry.path);
    } else {
      continue;
    }
    const name = normalizeZipName(entry.name ?? path.basename(entry.path ?? "file"));
    packed.push({ name, data });
  }
  packed.sort((a, b) => a.name.localeCompare(b.name));
  const seen = new Set();
  for (const p of packed) {
    if (seen.has(p.name)) throw new Error(`duplicate evidence bundle entry: ${p.name}`);
    seen.add(p.name);
  }
  if (seen.has(normalizeZipName(manifestName))) throw new Error(`evidence entry collides with ${manifestName}`);
  const files = packed.map((p) => ({ path: p.name, bytes: p.data.length, sha256: sha256Of(p.data) }));
  const manifest = {
    schema: EVIDENCE_BUNDLE_SCHEMA,
    createdAt: new Date(now).toISOString(),
    ...metadata,
    count: files.length,
    files,
  };
  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const buffer = createZip([...packed, { name: normalizeZipName(manifestName), data: manifestBuf }], { compress });
  return { buffer, manifest, entries: files };
}

/** Write an evidence bundle zip atomically; returns {ok, file, bytes, sha256, manifest}. */
export function writeEvidenceBundle(outFile, entries = [], opts = {}) {
  try {
    const bundle = createEvidenceBundle(entries, opts);
    const file = path.resolve(outFile);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmp, bundle.buffer);
      fs.renameSync(tmp, file);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
      throw error;
    }
    return {
      ok: true,
      file,
      bytes: bundle.buffer.length,
      sha256: sha256Of(bundle.buffer),
      manifest: bundle.manifest,
      count: bundle.entries.length,
    };
  } catch (error) {
    return { ok: false, reason: `evidence bundle failed: ${error?.message ?? error}` };
  }
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function bundleNameFor(absPath, { root, evidenceDir }) {
  const abs = path.resolve(absPath);
  if (root && isInside(root, abs)) return path.relative(root, abs).split(path.sep).join("/");
  if (evidenceDir && isInside(evidenceDir, abs)) {
    return `evidence/${path.relative(evidenceDir, abs).split(path.sep).join("/")}`;
  }
  return path.basename(abs);
}

const EVIDENCE_PATH_KEYS = new Set([
  "file", "path", "video", "videoFile", "har", "harFile",
  "elementTree", "elementTreeFile", "element_tree", "trace", "traceFile",
  "screenshot", "screenshots", "baseline", "pages",
  "artifacts", "files", "evidence", "evidenceFiles",
]);

function collectEvidencePaths(value, out, depth = 0) {
  if (value == null || depth > 6) return;
  if (typeof value === "string") {
    if (value && !/^(?:https?:|data:)/i.test(value)) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectEvidencePaths(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (EVIDENCE_PATH_KEYS.has(key)) collectEvidencePaths(child, out, depth + 1);
    }
  }
}

/**
 * Collect the report JSON plus every evidence artifact it references into one
 * zip. Relative result evidence paths resolve against `root`; missing files are
 * skipped (with a note in the manifest) rather than failing the bundle.
 */
export function bundleVerifyEvidence(root, report, { outFile, now = Date.now(), evidenceDir, extraFiles = [] } = {}) {
  const base = path.resolve(root || process.cwd());
  const dir = evidenceDir ? path.resolve(evidenceDir) : path.join(base, ".steroids", "evidence");
  const out = outFile ? path.resolve(outFile) : path.join(dir, "evidence-bundle.zip");
  const entries = [];
  const seenAbs = new Set();
  const missing = [];
  const addPath = (file, explicitName) => {
    if (typeof file !== "string" || !file.trim()) return;
    const abs = path.isAbsolute(file) ? path.resolve(file) : path.resolve(base, file);
    if (abs === out) return;
    if (seenAbs.has(abs)) return;
    seenAbs.add(abs);
    try {
      if (!fs.statSync(abs).isFile()) { missing.push(file); return; }
    } catch { missing.push(file); return; }
    let name = explicitName ?? bundleNameFor(abs, { root: base, evidenceDir: dir });
    entries.push({ name, path: abs });
  };
  for (const extra of extraFiles || []) {
    if (typeof extra === "string") addPath(extra);
    else if (extra && typeof extra === "object") {
      if (extra.data != null) entries.push({ name: extra.name ?? "extra.bin", data: extra.data });
      else if (extra.path) addPath(extra.path, extra.name);
    }
  }
  if (report && typeof report === "object") {
    entries.push({ name: "report.json", data: `${JSON.stringify(report, null, 2)}\n` });
    const references = new Set();
    for (const r of Array.isArray(report.results) ? report.results : []) {
      collectEvidencePaths(r?.evidence, references);
      for (const key of ["video", "har", "elementTree", "trace", "traceFile", "artifacts", "files"]) {
        if (key in (r || {})) collectEvidencePaths(r[key], references);
      }
    }
    for (const key of ["evidence", "evidenceFiles", "artifacts", "files"]) {
      if (key in report) collectEvidencePaths(report[key], references);
    }
    for (const ref of references) addPath(ref);
  }
  // Deterministic ordering; report.json is handled above (avoid duplicate name).
  entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const unique = [];
  const names = new Set();
  for (const e of entries) {
    let name = e.name;
    if (names.has(name)) {
      if (typeof e.data === "string" || Buffer.isBuffer(e.data)) continue; // data duplicate
      name = `files/${names.size}-${path.basename(e.path ?? name)}`;
    }
    names.add(name);
    unique.push({ ...e, name });
  }
  const result = writeEvidenceBundle(out, unique, {
    now,
    metadata: { verdict: report?.verdict ?? null, ...(missing.length ? { missing } : {}) },
  });
  return result.ok ? { ...result, report: report?.verdict ?? null, missing } : result;
}

/** Files for `evidence pack --bundle`: task evidence JSON records + screenshots. */
export function evidencePackEntries(home = DEFAULT_HOME, fsm = fs) {
  const taskDir = path.join(home, "HARNESS-TASKS");
  const entries = [];
  const seen = new Set();
  const add = (file, name) => {
    const abs = path.isAbsolute(file) ? path.resolve(file) : path.resolve(home, file);
    if (seen.has(abs)) return;
    try { if (!fsm.statSync(abs).isFile()) return; } catch { return; }
    seen.add(abs);
    entries.push({ name: name || bundleNameFor(abs, { root: home }), path: abs });
  };
  let names = [];
  try { names = fsm.readdirSync(taskDir); } catch { /* no tasks dir yet */ }
  for (const n of names.filter((x) => x.endsWith(".evidence.json")).sort()) {
    const abs = path.join(taskDir, n);
    if (!fsm.existsSync(abs)) continue;
    add(abs, `HARNESS-TASKS/${n}`);
    try {
      const rec = JSON.parse(fsm.readFileSync(abs, "utf8"));
      for (const shot of rec?.screenshots || []) if (shot?.path) add(shot.path);
      if (rec?.screenshot?.path) add(rec.screenshot.path);
    } catch { /* non-JSON record is still packed as bytes */ }
  }
  return entries;
}

/** Bundle the task evidence pack (same file set as `evidence pack`) into a zip. */
export function bundleEvidencePack(home = DEFAULT_HOME, { outFile, now = Date.now(), include = [] } = {}) {
  const entries = [...evidencePackEntries(home), ...(include || [])];
  const out = outFile
    ? path.resolve(outFile)
    : path.join(home, ".steroids", "evidence", "evidence-bundle.zip");
  return writeEvidenceBundle(out, entries, { now, metadata: { kind: "evidence-pack" } });
}

// ───────────────────────── browser element tree (E3) ─────────────────────────
// Failures must name the exact missing selector state, not just "selector not
// found". The snapshot is a bounded flat list of DOM nodes with a unique-ish
// path, attributes, text and visibility. Pure JSON, no dependencies.

export const ELEMENT_TREE_SCHEMA = "steroids.element-tree.v1";
export const ELEMENT_TREE_MAX_NODES = 400;

/** Runs in the browser (serialized by Playwright page.evaluate). */
export function collectElementTreeInPage({ maxNodes = ELEMENT_TREE_MAX_NODES, maxDepth = 12 } = {}) {
  const nodes = [];
  let truncated = false;
  const escape = (value) => {
    const s = String(value);
    return globalThis.CSS && typeof globalThis.CSS.escape === "function"
      ? globalThis.CSS.escape(s)
      : s.replace(/["\\]/g, "\\$&");
  };
  const localSelector = (el) => {
    const tag = String(el.tagName || "").toLowerCase();
    if (!tag) return "";
    if (el.id) return `#${escape(el.id)}`;
    const testId = el.getAttribute && el.getAttribute("data-testid");
    if (testId) return `${tag}[data-testid=${JSON.stringify(testId)}]`;
    const name = el.getAttribute && el.getAttribute("name");
    if (name) return `${tag}[name=${JSON.stringify(name)}]`;
    const parent = el.parentElement;
    if (!parent) return tag;
    const same = [...parent.children].filter((c) => c.tagName === el.tagName);
    if (same.length <= 1) return tag;
    return `${tag}:nth-of-type(${same.indexOf(el) + 1})`;
  };
  const attrNames = ["id", "name", "type", "role", "aria-label", "placeholder", "data-testid", "href", "title", "alt", "class"];
  const walk = (el, depth, parentPath) => {
    if (!el || depth > maxDepth) return;
    if (nodes.length >= maxNodes) { truncated = true; return; }
    const tag = String(el.tagName || "").toLowerCase();
    if (!tag || ["script", "style", "noscript", "template", "head", "meta", "link"].includes(tag)) return;
    const local = localSelector(el);
    const path = parentPath ? `${parentPath} > ${local}` : local;
    let visible = true;
    try {
      if (typeof el.getBoundingClientRect === "function") {
        const r = el.getBoundingClientRect();
        visible = Number(r.width) > 0 && Number(r.height) > 0;
      }
      if (visible && el.ownerDocument?.defaultView?.getComputedStyle) {
        const st = el.ownerDocument.defaultView.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") visible = false;
      }
    } catch { /* visibility is best effort */ }
    const attrs = {};
    for (const n of attrNames) {
      const v = el.getAttribute ? el.getAttribute(n) : null;
      if (v !== null && v !== undefined && v !== "") attrs[n] = String(v).slice(0, 120);
    }
    const rawText = String(el.innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
    const node = {
      tag,
      selector: path,
      path,
      role: attrs.role || (tag === "button" ? "button" : tag === "a" ? "link" : null),
      text: rawText.slice(0, 120),
      visible,
      disabled: el.disabled === true || el.getAttribute?.("aria-disabled") === "true",
      attrs,
    };
    if (el.value !== undefined && el.value !== null && typeof el.value === "string") node.value = el.value.slice(0, 120);
    nodes.push(node);
    for (const child of el.children || []) walk(child, depth + 1, path);
  };
  const root = document.body || document.documentElement;
  if (root) walk(root, 0, "");
  return {
    url: typeof location !== "undefined" ? String(location.href) : "",
    title: typeof document !== "undefined" ? String(document.title || "") : "",
    nodes,
    truncated,
  };
}

/** Normalize raw in-page output into the stable snapshot shape. */
export function normalizeElementTree(raw, { maxNodes = ELEMENT_TREE_MAX_NODES } = {}) {
  const source = Array.isArray(raw) ? { nodes: raw } : raw && typeof raw === "object" ? raw : {};
  const list = Array.isArray(source.nodes) ? source.nodes : [];
  const nodes = list.slice(0, Math.max(0, maxNodes)).map((n) => ({
    tag: String(n?.tag ?? ""),
    selector: String(n?.selector ?? n?.path ?? ""),
    path: String(n?.path ?? n?.selector ?? ""),
    role: n?.role ?? null,
    text: String(n?.text ?? ""),
    visible: n?.visible !== false,
    disabled: n?.disabled === true,
    attrs: n?.attrs && typeof n.attrs === "object" ? { ...n.attrs } : {},
    ...(n?.value !== undefined ? { value: String(n.value) } : {}),
  }));
  return {
    schema: ELEMENT_TREE_SCHEMA,
    ...(source.capturedAt ? { capturedAt: String(source.capturedAt) } : {}),
    url: String(source.url ?? ""),
    title: String(source.title ?? ""),
    count: nodes.length,
    truncated: source.truncated === true || list.length > nodes.length,
    nodes,
    ...(source.error ? { error: String(source.error) } : {}),
  };
}

export async function captureElementTree(page, opts = {}) {
  const maxNodes = Math.max(1, Number(opts.maxNodes) || ELEMENT_TREE_MAX_NODES);
  const maxDepth = Math.max(0, Number(opts.maxDepth ?? 12));
  const now = opts.now ?? Date.now();
  if (!page || typeof page.evaluate !== "function") {
    return normalizeElementTree({ error: "captureElementTree: page.evaluate unavailable", nodes: [] }, { maxNodes });
  }
  try {
    const raw = await page.evaluate(collectElementTreeInPage, { maxNodes, maxDepth });
    return normalizeElementTree({ capturedAt: new Date(now).toISOString(), ...raw }, { maxNodes });
  } catch (error) {
    return normalizeElementTree({ error: String(error?.message ?? error), nodes: [] }, { maxNodes });
  }
}

/** Persist an element-tree snapshot JSON (atomic); returns {ok,file,bytes,sha256,tree}. */
export async function writeElementTree(page, file, opts = {}) {
  const tree = opts.tree ? normalizeElementTree(opts.tree, opts) : await captureElementTree(page, opts);
  try {
    const abs = path.resolve(file);
    const json = `${JSON.stringify(tree, null, 2)}\n`;
    const buf = Buffer.from(json, "utf8");
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, abs);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
      throw error;
    }
    return { ok: !tree.error, file: abs, bytes: buf.length, sha256: sha256Of(buf), tree, ...(tree.error ? { reason: tree.error } : {}) };
  } catch (error) {
    return { ok: false, reason: `element tree write failed: ${error?.message ?? error}`, tree };
  }
}

function formatTreeCandidate(node) {
  const attrs = node.attrs || {};
  const bits = [];
  if (attrs.id) bits.push(`#${attrs.id}`);
  if (attrs.name) bits.push(`name=${JSON.stringify(attrs.name)}`);
  if (attrs.type) bits.push(`type=${JSON.stringify(attrs.type)}`);
  if (attrs.placeholder) bits.push(`placeholder=${JSON.stringify(attrs.placeholder)}`);
  if (attrs["data-testid"]) bits.push(`data-testid=${JSON.stringify(attrs["data-testid"])}`);
  const label = node.text ? ` "${String(node.text).slice(0, 48)}"` : "";
  return `<${node.tag}${bits.length ? ` ${bits.join(" ")}` : ""}>${label}${node.visible === false ? " [hidden]" : ""}`;
}

/**
 * Name the missing selector and the page state it was missing from: node count,
 * URL, and the closest candidates from the snapshot so a failure is actionable.
 */
export function describeMissingSelector(selector, tree, { limit = 8 } = {}) {
  const snap = Array.isArray(tree) ? normalizeElementTree(tree) : normalizeElementTree(tree || {});
  const nodes = snap.nodes;
  const sel = String(selector ?? "");
  // Match the last compound selector (`div > button#pay` -> `button#pay`) as
  // well as an exact recorded selector/path, so a real collected tree does not
  // report an existing element as missing just because its path has a prefix.
  const last = sel.trim().split(/\s*>\s*|\s+/).pop() || sel;
  const id = (last.match(/#([\w-]+)/) || [])[1] || null;
  const tag = (last.match(/^([a-z][\w-]*)/i) || [])[1]?.toLowerCase() || null;
  const attrName = (last.match(/\[([\w-]+)/) || [])[1] || null;
  const attrVal = (last.match(/\[[\w-]+=["']?([^"'\]]+)/) || [])[1] || null;
  const classes = [...last.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  const matches = (n) => {
    if (n.selector === sel || n.path === sel) return true;
    if (tag && n.tag !== tag) return false;
    if (id && n.attrs?.id !== id) return false;
    if (attrName) {
      const value = n.attrs?.[attrName];
      if (value === undefined) return false;
      if (attrVal && !String(value).includes(attrVal)) return false;
    }
    if (classes.length && !classes.every((c) => String(n.attrs?.class ?? "").split(/\s+/).includes(c))) return false;
    return Boolean(tag || id || attrName || classes.length);
  };
  const exact = nodes.filter(matches);
  if (exact.length) {
    return {
      selector: sel,
      found: true,
      count: snap.count,
      url: snap.url,
      nearby: exact.slice(0, limit),
      message: `selector ${JSON.stringify(sel)} matched ${exact.length} node(s) in element tree (${snap.count} nodes, ${snap.url || "unknown url"}): ${exact.slice(0, limit).map(formatTreeCandidate).join(", ")}`,
    };
  }
  const needle = sel.toLowerCase();
  const scored = nodes.map((n, index) => {
    let score = 0;
    if (n.visible) score += 2;
    if (n.visible === false) score -= 3;
    if (tag && n.tag === tag) score += 3;
    if (id && n.attrs?.id === id) score += 6;
    if (id && n.selector?.includes(`#${id}`)) score += 4;
    if (attrName && n.attrs?.[attrName] !== undefined) score += 3;
    if (attrName && attrVal && String(n.attrs?.[attrName]).includes(attrVal)) score += 4;
    if (n.text && needle && n.text.toLowerCase().includes(needle)) score += 3;
    if (n.selector && needle && n.selector.toLowerCase().includes(needle)) score += 2;
    if (["button", "a", "input", "select", "textarea"].includes(n.tag)) score += 1;
    return { n, score, index };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
  const positive = scored.filter((x) => x.score > 0);
  const nearby = (positive.length ? positive : scored).slice(0, Math.max(1, limit)).map((x) => x.n);
  const visible = nodes.filter((n) => n.visible).length;
  const summary = nearby.length ? nearby.map(formatTreeCandidate).join(", ") : "(no DOM nodes captured)";
  return {
    selector: sel,
    found: false,
    count: snap.count,
    url: snap.url,
    nearby,
    message: `selector ${JSON.stringify(sel)} not found in element tree (${snap.count} node(s), ${visible} visible, url ${snap.url || "unknown"}); nearest: ${summary}`,
  };
}

// ───────────────────────── HAR capture on failures (E4) ─────────────────────────
// Zero-dependency HAR 1.2 recorder driven by Playwright page events. Works with
// any page-like event emitter, so tests inject fakes and never need a browser.

export function createHarCapture(page, { now = () => Date.now() } = {}) {
  const records = [];
  const byRequest = new Map();
  const listeners = [];
  const val = (obj, name, fallback = undefined) => {
    if (!obj) return fallback;
    try {
      const v = obj[name];
      if (typeof v === "function") {
        const out = v.call(obj);
        return out && typeof out.then === "function" ? fallback : out;
      }
      return v ?? fallback;
    } catch { return fallback; }
  };
  const add = (event, fn) => {
    if (page && typeof page.on === "function") {
      page.on(event, fn);
      listeners.push([event, fn]);
    }
  };
  add("request", (req) => {
    if (!req) return;
    const rec = { request: req, response: null, startMs: now(), endMs: null, failure: null };
    records.push(rec);
    byRequest.set(req, rec);
  });
  add("response", (resp) => {
    if (!resp) return;
    const req = val(resp, "request", null);
    let rec = req ? byRequest.get(req) ?? null : null;
    if (!rec) {
      rec = { request: req, response: resp, startMs: now(), endMs: null, failure: null };
      records.push(rec);
      if (req) byRequest.set(req, rec);
    }
    rec.response = resp;
  });
  add("requestfinished", (req) => {
    const rec = byRequest.get(req);
    if (rec) rec.endMs = now();
  });
  add("requestfailed", (req) => {
    const rec = byRequest.get(req);
    if (rec) {
      rec.endMs = now();
      rec.failure = val(req, "failure", "request failed") ?? "request failed";
    }
  });
  const detach = () => {
    if (!page) return;
    for (const [event, fn] of listeners) {
      try {
        if (typeof page.off === "function") page.off(event, fn);
        else if (typeof page.removeListener === "function") page.removeListener(event, fn);
      } catch { /* listener already gone */ }
    }
    listeners.length = 0;
  };
  const headersOf = async (obj) => {
    if (!obj) return {};
    for (const method of ["allHeaders", "headers"]) {
      try {
        if (typeof obj[method] === "function") {
          const h = await obj[method]();
          if (h && typeof h === "object" && !Array.isArray(h)) return h;
        }
      } catch { /* fall through to raw headers */ }
    }
    const raw = obj.headers;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
    return {};
  };
  const headerList = (headers) => Object.entries(headers || {}).map(([name, value]) => ({
    name,
    value: Array.isArray(value) ? value.join(", ") : String(value),
  }));
  const buildHar = async () => {
    const entries = [];
    for (const rec of records) {
      const req = rec.request;
      const resp = rec.response;
      const reqHeaders = headerList(await headersOf(req));
      const respHeaders = headerList(await headersOf(resp));
      const start = rec.startMs;
      const end = rec.endMs ?? start;
      const time = Math.max(0, Number(end) - Number(start));
      const url = String(val(req, "url", val(resp, "url", "")) ?? "");
      let pathname = url;
      let queryString = [];
      try {
        const parsed = new URL(url);
        pathname = parsed.pathname;
        queryString = [...parsed.searchParams].map(([name, value]) => ({ name, value }));
      } catch { /* relative or opaque URL */ }
      const method = String(val(req, "method", "GET") ?? "GET").toUpperCase();
      const postData = val(req, "postData", null);
      const status = Number(val(resp, "status", 0)) || 0;
      const contentType = respHeaders.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
      const contentLength = Number(respHeaders.find((h) => h.name.toLowerCase() === "content-length")?.value) || 0;
      const entry = {
        startedDateTime: new Date(start).toISOString(),
        time,
        request: {
          method,
          url,
          httpVersion: "HTTP/1.1",
          cookies: [],
          headers: reqHeaders,
          queryString,
          ...(postData != null ? { postData: String(postData) } : {}),
          headersSize: -1,
          bodySize: postData != null ? Buffer.byteLength(String(postData)) : 0,
        },
        response: {
          status,
          statusText: String(val(resp, "statusText", "") ?? ""),
          httpVersion: "HTTP/1.1",
          cookies: [],
          headers: respHeaders,
          content: { size: contentLength, mimeType: contentType },
          redirectURL: String(val(resp, "url", url) ?? url),
          headersSize: -1,
          bodySize: contentLength,
        },
        cache: {},
        timings: { blocked: -1, dns: -1, connect: -1, send: 0, wait: time, receive: 0, ssl: -1 },
        _resourceType: String(val(req, "resourceType", "") ?? "") || "other",
        _path: pathname,
      };
      if (rec.failure) {
        // Playwright's failure() is { errorText }; keep it human-readable.
        entry._failureText = typeof rec.failure === "string"
          ? rec.failure
          : String(rec.failure?.errorText ?? rec.failure?.message ?? JSON.stringify(rec.failure));
      }
      entries.push(entry);
    }
    return {
      log: {
        version: "1.2",
        creator: { name: "steroids-evidence", version: "1.0" },
        pages: [{
          startedDateTime: entries[0]?.startedDateTime ?? new Date(now()).toISOString(),
          id: "page_1",
          title: typeof page?.title === "string" ? page.title : "",
          pageTimings: {},
        }],
        entries,
      },
    };
  };
  return {
    page,
    count: () => records.length,
    har: buildHar,
    detach,
    async stop({ write = true, file } = {}) {
      detach();
      const har = await buildHar();
      if (!write || !file) return { ok: true, written: false, entries: records.length, har };
      try {
        const abs = path.resolve(file);
        const json = `${JSON.stringify(har, null, 2)}\n`;
        const buf = Buffer.from(json, "utf8");
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const tmp = `${abs}.tmp-${process.pid}-${crypto.randomUUID()}`;
        try {
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, abs);
        } catch (error) {
          try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
          throw error;
        }
        return { ok: true, written: true, file: abs, bytes: buf.length, sha256: sha256Of(buf), entries: records.length, har };
      } catch (error) {
        return { ok: false, written: false, entries: records.length, har, reason: `har write failed: ${error?.message ?? error}` };
      }
    },
  };
}

export function startHarCapture(page, file, opts = {}) {
  const capture = createHarCapture(page, opts);
  return {
    ...capture,
    file,
    stop(overrides = {}) {
      return capture.stop({ write: true, file, ...overrides });
    },
  };
}

// ───────────────────────── browser video + evidence page (E2) ─────────────────────────
// Playwright records video at context creation and writes it on context.close.
// `openWebEvidencePage` tries recording once, falls back to a plain context if
// the browser lacks video support (CI/minimal builds), and wires HAR + element
// tree capture into one close({failed}) call.

export function webEvidencePaths(evidenceDir, id = "web", now = Date.now()) {
  const dir = path.resolve(evidenceDir);
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const safe = String(id || "web").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "web";
  const base = `${safe}-${stamp}`;
  return {
    dir,
    base,
    screenshot: path.join(dir, `${base}.png`),
    videoDir: path.join(dir, `${base}.video`),
    video: path.join(dir, `${base}.webm`),
    har: path.join(dir, `${base}.har`),
    elementTree: path.join(dir, `${base}.elements.json`),
    trace: path.join(dir, `${base}.trace.json`),
  };
}

async function videoPathOf(page) {
  try {
    const video = typeof page?.video === "function" ? page.video() : page?.video;
    if (!video) return null;
    let p = typeof video.path === "function" ? await video.path() : video.path;
    if (!p) return null;
    p = String(p);
    if (p.startsWith("file://")) {
      try { p = decodeURIComponent(new URL(p).pathname); } catch { /* keep raw */ }
    }
    return p;
  } catch {
    return null;
  }
}

async function finalizeVideo(page, paths, { keep = false } = {}) {
  const src = await videoPathOf(page);
  if (!src) return { ok: false, recorded: false, kept: false, reason: "no video recorded by browser" };
  if (!fs.existsSync(src)) {
    return { ok: false, recorded: false, kept: false, reason: `video file missing: ${src}` };
  }
  if (!keep) {
    try { fs.rmSync(src, { force: true }); } catch { /* best effort */ }
    try { fs.rmSync(paths.videoDir, { recursive: true, force: true }); } catch { /* best effort */ }
    return { ok: true, recorded: true, kept: false };
  }
  try {
    fs.mkdirSync(path.dirname(paths.video), { recursive: true });
    if (path.resolve(src) !== path.resolve(paths.video)) {
      try {
        fs.renameSync(src, paths.video);
      } catch {
        fs.copyFileSync(src, paths.video);
        try { fs.rmSync(src, { force: true }); } catch { /* best effort */ }
      }
    }
    try { fs.rmSync(paths.videoDir, { recursive: true, force: true }); } catch { /* best effort */ }
    const bytes = fs.statSync(paths.video).size;
    return {
      ok: true,
      recorded: true,
      kept: true,
      file: paths.video,
      bytes,
      sha256: sha256Of(fs.readFileSync(paths.video)),
    };
  } catch (error) {
    return { ok: false, recorded: true, kept: false, reason: `video keep failed: ${error?.message ?? error}` };
  }
}

/**
 * Open a browser context/page with optional Playwright video + HAR recording
 * and element-tree capture. Gracefully degrades: if recordVideo is rejected by
 * the browser, retries without it and reports `video.error` instead of failing.
 * close({failed}) keeps video/HAR/tree for failures and discards them on pass.
 */
export async function openWebEvidencePage(browser, {
  id = "web",
  evidenceDir,
  now = Date.now(),
  viewport = { width: 1280, height: 800 },
  video = true,
  har = true,
  contextOptions = {},
  // Test seams:
  newContext,
  newPage,
} = {}) {
  if (!browser || typeof browser.newContext !== "function") {
    return { ok: false, reason: "browser unavailable (no newContext)" };
  }
  const dir = evidenceDir ? path.resolve(evidenceDir) : path.resolve(process.cwd(), ".steroids", "evidence");
  fs.mkdirSync(dir, { recursive: true });
  const paths = webEvidencePaths(dir, id, now);
  const wantVideo = video !== false && process.env.STEROIDS_DISABLE_VIDEO !== "1";
  const wantHar = har !== false && process.env.STEROIDS_DISABLE_HAR !== "1";
  const makeContext = newContext || ((options) => browser.newContext(options));
  const baseOptions = { viewport, ...contextOptions };
  let context = null;
  let videoError = null;
  let videoEnabled = false;
  if (wantVideo) {
    try {
      context = await makeContext({ ...baseOptions, recordVideo: { dir: paths.videoDir, size: viewport } });
      videoEnabled = true;
    } catch (error) {
      videoError = String(error?.message ?? error);
      context = null;
    }
  }
  if (!context) {
    try {
      context = await makeContext(baseOptions);
    } catch (error) {
      return {
        ok: false,
        reason: `browser context failed: ${String(error?.message ?? error)}`,
        paths,
        video: { requested: wantVideo, enabled: false, error: videoError },
      };
    }
  }
  let page = null;
  try {
    if (newPage) page = await newPage(context);
    else if (context && typeof context.newPage === "function") page = await context.newPage();
    else if (typeof browser.newPage === "function") page = await browser.newPage({ viewport });
    if (!page) throw new Error("browser produced no page");
  } catch (error) {
    try { await context?.close?.(); } catch { /* best effort */ }
    return { ok: false, reason: `browser page failed: ${String(error?.message ?? error)}`, paths };
  }
  const harCapture = wantHar ? createHarCapture(page) : null;
  let closed = null;
  const result = {
    ok: true,
    context,
    page,
    paths,
    video: { requested: wantVideo, enabled: videoEnabled, file: paths.video, error: videoError },
    har: { requested: wantHar, file: paths.har },
    async close({ failed = true, keepVideo = failed, keepHar = failed, keepElementTree = failed, elementTree = null } = {}) {
      if (closed) return closed;
      // Order matters: the element tree and the HAR both read live page /
      // request objects, so capture them BEFORE closing the context. Playwright
      // only finalizes (writes) the video on context.close, so the video is
      // finalized last.
      let elementResult = elementTree;
      if (!elementResult && keepElementTree && typeof page?.evaluate === "function") {
        elementResult = await writeElementTree(page, paths.elementTree, { now });
      }
      let harResult;
      if (harCapture) {
        harResult = await harCapture.stop({ write: keepHar, file: paths.har });
        if (!keepHar) {
          try { fs.rmSync(paths.har, { force: true }); } catch { /* best effort */ }
        }
        result.har = { ...result.har, ...harResult };
      } else {
        harResult = { ok: true, written: false, entries: 0 };
      }
      let closeError = null;
      try { await context?.close?.(); } catch (error) { closeError = String(error?.message ?? error); }
      let videoResult;
      if (videoEnabled) {
        videoResult = await finalizeVideo(page, paths, { keep: keepVideo });
        result.video = { ...result.video, ...videoResult };
      } else {
        videoResult = { ok: false, recorded: false, kept: false, ...(videoError ? { reason: videoError } : {}) };
        result.video = { ...result.video, ...videoResult };
      }
      closed = {
        ok: true,
        failed,
        paths,
        video: result.video,
        har: result.har,
        elementTree: resultElement(elementResult),
        closeError,
      };
      result.elementTree = closed.elementTree;
      return closed;
    },
  };
  function resultElement(value) {
    if (!value) return null;
    if (value.tree) return { ok: value.ok, file: value.file, bytes: value.bytes, sha256: value.sha256, tree: value.tree, ...(value.reason ? { reason: value.reason } : {}) };
    return value;
  }
  return result;
}
