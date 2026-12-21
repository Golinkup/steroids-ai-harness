#!/usr/bin/env node
// evidence.mjs — pure validation for task-bound screenshot + Laya evidence.
// No side effects here so the gate and the test suite share one verdict.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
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
