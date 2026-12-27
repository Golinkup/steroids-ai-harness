// queue-view.mjs — `steroids queue`: read-only view of the queue state file.
//
// The queue CLI (bin/steroids-queue.mjs) writes ~/.local/state/steroids-247/
// queue.json; operators need to see task ages and which items look stuck
// without opening the JSON. This viewer never writes state and never claims
// or approves anything — it reports what the file says plus warning rules:
//
//   active  older than the claim lease (FREEQUEUE_CLAIM_TTL_MS, default 45m)
//           => stuck: the worker may be gone; repin or ack
//   waiting older than STEROIDS_QUEUE_WAITING_WARN_MS (default 2h)
//   pending older than STEROIDS_QUEUE_PENDING_WARN_MS (default 24h)
//   proposed older than STEROIDS_QUEUE_PROPOSED_WARN_MS (default 24h)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stableStringify } from "./json-output.mjs";

export const DEFAULT_CLAIM_TTL_MS = 45 * 60 * 1000;
export const DEFAULT_WAITING_WARN_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_PENDING_WARN_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PROPOSED_WARN_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_ACTIVE = 3;

/** "45s", "3m 20s", "2h 5m", "1d 3h" from a millisecond age. */
export function formatAge(ageMs) {
  const s = Math.max(0, Math.round(Number(ageMs || 0) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

/** Resolve the queue state path the same way bin/steroids-queue.mjs does. */
export function defaultQueueFile(env = process.env) {
  if (env.STEROIDS_QUEUE_FILE) return env.STEROIDS_QUEUE_FILE;
  const home = env.HOME || os.homedir();
  return path.join(home, ".local", "state", "steroids-247", "queue.json");
}

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function thresholdsFromEnv(env = process.env) {
  return {
    claimTtlMs: positiveNumber(env.FREEQUEUE_CLAIM_TTL_MS, DEFAULT_CLAIM_TTL_MS),
    waitingWarnMs: positiveNumber(env.STEROIDS_QUEUE_WAITING_WARN_MS, DEFAULT_WAITING_WARN_MS),
    pendingWarnMs: positiveNumber(env.STEROIDS_QUEUE_PENDING_WARN_MS, DEFAULT_PENDING_WARN_MS),
    proposedWarnMs: positiveNumber(env.STEROIDS_QUEUE_PROPOSED_WARN_MS, DEFAULT_PROPOSED_WARN_MS),
    maxActive: Math.floor(positiveNumber(env.FREEQUEUE_MAX_ACTIVE, DEFAULT_MAX_ACTIVE)),
  };
}

/** Read queue.json without throwing. */
export function readQueueFile(file) {
  if (!file || !fs.existsSync(file)) return { exists: false, error: null, nextId: 1, items: [], file };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { exists: true, error: `invalid queue JSON: ${error.message}`, nextId: 1, items: [], file };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { exists: true, error: "queue state must be a JSON object", nextId: 1, items: [], file };
  }
  if (!Array.isArray(raw.items)) {
    return { exists: true, error: "queue state is missing an items array", nextId: 1, items: [], file };
  }
  return { exists: true, error: null, nextId: Number(raw.nextId) || 1, items: raw.items.filter((it) => it && typeof it === "object"), file };
}

function parseTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const t = Date.parse(String(value ?? ""));
  return Number.isFinite(t) ? t : null;
}

function sinceFor(item) {
  switch (item.status) {
    case "active": return item.claimedAt || item.startedAt || item.createdAt || item.approvedAt;
    case "waiting": return item.waitingSince || item.approvedAt || item.createdAt;
    case "pending": return item.approvedAt || item.createdAt;
    default: return item.createdAt || item.approvedAt;
  }
}

/** Turn raw queue state into a view model with ages and warning messages. */
export function computeQueueView(queue, { now = Date.now(), env = process.env } = {}) {
  const t = thresholdsFromEnv(env);
  const items = [];
  const countByStatus = {};
  let activeSlots = 0;
  let stuckCount = 0;

  for (const raw of queue.items || []) {
    const status = String(raw.status || "unknown");
    const sinceRaw = sinceFor(raw);
    const since = parseTime(sinceRaw);
    const ageMs = since === null ? null : Math.max(0, now - since);
    const age = ageMs === null ? "?" : formatAge(ageMs);
    const warnings = [];
    const addWarning = (code, message) => warnings.push({ code, message, stuck: code.startsWith("stuck-") });

    if (since === null) {
      addWarning("missing-timestamp", `no usable timestamp for status ${status} — age unknown`);
    } else if (status === "active" && ageMs > t.claimTtlMs) {
      addWarning("stuck-active", `active ${age} > ${formatAge(t.claimTtlMs)} claim lease — worker may be gone; repin or ack`);
    } else if (status === "waiting" && ageMs > t.waitingWarnMs) {
      addWarning("stuck-waiting", `waiting ${age} > ${formatAge(t.waitingWarnMs)} — needs a human ack or repin`);
    } else if (status === "pending" && ageMs > t.pendingWarnMs) {
      addWarning("stuck-pending", `pending ${age} > ${formatAge(t.pendingWarnMs)} — no worker has claimed it`);
    } else if (status === "proposed" && ageMs > t.proposedWarnMs) {
      addWarning("stuck-proposed", `proposed ${age} > ${formatAge(t.proposedWarnMs)} — awaiting approval/drain`);
    }
    if (status === "active") {
      activeSlots += 1;
      if (raw.checks !== undefined && (!Array.isArray(raw.checks) || raw.checks.length === 0)) {
        addWarning("no-checks", "active item has no checks recorded");
      }
    }
    if (warnings.some((w) => w.stuck)) stuckCount += 1;
    countByStatus[status] = (countByStatus[status] || 0) + 1;
    items.push({
      id: String(raw.id ?? "(no-id)"),
      goal: String(raw.goal ?? ""),
      status,
      ageMs,
      age,
      checks: Array.isArray(raw.checks) ? raw.checks.length : 0,
      sessionID: raw.sessionID ?? null,
      workdir: raw.workdir ?? null,
      warnings,
    });
  }

  const warnings = items.flatMap((it) => it.warnings.map((w) => ({ id: it.id, ...w })));
  return {
    now,
    thresholds: t,
    summary: {
      total: items.length,
      active: countByStatus.active || 0,
      pending: countByStatus.pending || 0,
      proposed: countByStatus.proposed || 0,
      waiting: countByStatus.waiting || 0,
      activeSlots,
      maxActive: t.maxActive,
      slotsFull: activeSlots >= t.maxActive,
      warnings: warnings.length,
      stuck: stuckCount,
    },
    items,
    warnings,
  };
}

/** Render the view as human-readable text lines (no trailing newline). */
export function renderQueueView(view, { file = null, exists = true } = {}) {
  const s = view.summary;
  const lines = [];
  if (!exists) {
    lines.push(`steroids queue — no queue state${file ? ` at ${file}` : ""}`);
    return lines.join("\n");
  }
  const counts = [
    s.active ? `${s.active} active` : null,
    s.pending ? `${s.pending} pending` : null,
    s.proposed ? `${s.proposed} proposed` : null,
    s.waiting ? `${s.waiting} waiting` : null,
  ].filter(Boolean).join(", ");
  lines.push(`steroids queue — ${s.total} item${s.total === 1 ? "" : "s"}${counts ? ` (${counts})` : ""} | slots ${s.activeSlots}/${s.maxActive}${s.slotsFull ? " full" : ""}${file ? ` | ${file}` : ""}`);
  if (s.total === 0) {
    lines.push("  (empty)");
    return lines.join("\n");
  }
  for (const it of view.items) {
    const goal = it.goal.length > 56 ? `${it.goal.slice(0, 55)}…` : it.goal;
    const warn = it.warnings.length ? `  ⚠ ${it.warnings.map((w) => w.message).join("; ")}` : "";
    const session = it.sessionID ? `  [${it.sessionID}]` : "";
    lines.push(`  ${it.id}  ${it.status.padEnd(8)} ${it.age.padStart(7)}  checks=${it.checks}  "${goal}"${session}${warn}`);
  }
  if (view.warnings.length) {
    lines.push(`warnings: ${view.warnings.length}${s.stuck ? ` (${s.stuck} stuck)` : ""}`);
  }
  return lines.join("\n");
}

/** JSON-safe shape with stable keys (stableStringify sorts them again anyway). */
export function queueViewJson(view, { file = null, exists = true } = {}) {
  return { schema: "steroids.queue-view.v1", file, exists, ...view };
}

export function parseQueueArgs(argv = []) {
  const out = { json: false, file: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--file" && argv[i + 1]) out.file = argv[++i];
    else if (a.startsWith("--file=")) out.file = a.slice(7);
  }
  return out;
}

/** CLI entrypoint for `steroids queue`. Read-only; exit 0 even when empty. */
export async function cmdQueueView(argv = [], ctx = {}) {
  const opts = parseQueueArgs(argv);
  if (opts.help) {
    console.log("usage: steroids queue [--json] [--file <queue.json>]\n  Render queue state with task ages and stuck-task warnings (read-only).");
    return 0;
  }
  const env = ctx.env || process.env;
  const file = opts.file || ctx.file || defaultQueueFile(env);
  const queue = readQueueFile(file);
  if (queue.error) {
    const writeError = ctx.writeError || ((s) => process.stderr.write(s));
    writeError(`steroids queue: ${file}: ${queue.error}\n`);
    return 1;
  }
  const view = computeQueueView(queue, { now: ctx.now ?? Date.now(), env });
  const out = opts.json
    ? `${stableStringify(queueViewJson(view, { file, exists: queue.exists }))}\n`
    : `${renderQueueView(view, { file, exists: queue.exists })}\n`;
  (ctx.write || ((s) => process.stdout.write(s)))(out);
  return 0;
}
