#!/usr/bin/env node
// replay.mjs — Z4: read-only session replay.
//
// Reconstructs an audit timeline from Steroids' own ledgers (completion rows,
// gate fails, checkpoints, pinned tasks, evidence records, observability rows)
// and annotates it with host transcript turns when a transcript is supplied.
// The ledger is the backbone; the transcript is annotation; gaps are reported,
// never filled. This module imports only read APIs: it can never write
// workspace, graph, task, evidence or ledger files.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stableStringify } from "./cli/json-output.mjs";

export const REPLAY_SCHEMA = "steroids.replay.v1";

const SOURCE_RANK = {
  task: 0,
  checkpoint: 1,
  completion: 2,
  "gate-fail": 3,
  evidence: 4,
  observability: 5,
  transcript: 6,
};

const defaultHome = () => process.env.HOME || "/home/TWIG";

const parseTs = (ts) => {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  const ms = Date.parse(String(ts ?? ""));
  return Number.isFinite(ms) ? ms : null;
};

const flat = (value, max = 160) => {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

function readJsonl(file) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch { return { exists: false, rows: [] }; }
  const rows = [];
  for (const [i, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push({ row, line: i + 1 });
    } catch { /* one corrupt line must not hide the rest of the ledger */ }
  }
  return { exists: true, rows };
}

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function baseEvent({
  source,
  kind,
  row,
  line,
  ledgerId,
  ts = null,
  sessionID = null,
  taskId = null,
  id = null,
  summary,
}) {
  return {
    seq: 0,
    source,
    kind: kind || source,
    ts: ts ?? null,
    tsMs: parseTs(ts),
    sessionID: sessionID != null && String(sessionID) ? String(sessionID) : null,
    taskId: taskId != null && String(taskId) ? String(taskId) : null,
    id: id != null && String(id) ? String(id) : null,
    ledgerId,
    summary,
    verbatim: row,
    transcriptTurns: [],
    order: line,
  };
}

function collectCheckpointEvents(paths, push, sources) {
  let entries = [];
  let info = { name: "checkpoints", path: paths.checkpointsDb, exists: false, rows: 0 };
  if (fs.existsSync(paths.checkpointsDb)) {
    const parsed = readJson(paths.checkpointsDb);
    if (parsed && Array.isArray(parsed.checkpoints)) {
      entries = parsed.checkpoints.filter((c) => c && typeof c === "object");
      info = { name: "checkpoints", path: paths.checkpointsDb, exists: true, rows: entries.length };
    }
  }
  if (!entries.length && fs.existsSync(paths.checkpointsJsonl)) {
    const { exists, rows } = readJsonl(paths.checkpointsJsonl);
    if (exists && rows.length) {
      entries = rows.map(({ row }) => row);
      info = { name: "checkpoints", path: paths.checkpointsJsonl, exists: true, rows: entries.length };
    }
  }
  sources.push(info);
  for (const cp of entries) {
    const id = cp.id ?? null;
    const step = cp.step ?? "?";
    const desc = cp.description ? ` ${JSON.stringify(flat(cp.description, 120))}` : "";
    push(baseEvent({
      source: "checkpoint",
      kind: "checkpoint",
      row: cp,
      line: 0,
      ledgerId: `checkpoint:${id ?? "unknown"}`,
      ts: cp.createdAt ?? cp.ts ?? null,
      sessionID: cp.sessionId ?? cp.sessionID ?? cp.session_id ?? null,
      taskId: cp.taskId ?? cp.task_id ?? null,
      id,
      summary: `checkpoint ${id ?? "unknown"} step=${step}${desc}`,
    }));
  }
}

function collectTaskEvents(home, files, push, sources) {
  const tasksDir = files.tasksDir || path.join(home, "HARNESS-TASKS");
  const tasksFile = files.tasksFile || path.join(home, "HARNESS-TASK.json");
  const candidates = [];
  if (fs.existsSync(tasksFile)) candidates.push(tasksFile);
  let dirNames = [];
  try { dirNames = fs.readdirSync(tasksDir).sort(); } catch { dirNames = []; }
  for (const name of dirNames) {
    if (!name.endsWith(".json")) continue;
    if (name.endsWith(".evidence.json") || name.endsWith(".compare.json")) continue;
    candidates.push(path.join(tasksDir, name));
  }
  let count = 0;
  for (const file of candidates) {
    const task = readJson(file);
    if (!task) continue;
    const stem = path.basename(file, ".json");
    const taskId = task.id ?? null;
    const sessionID = task.sessionID ?? task.sessionId ?? (stem !== "HARNESS-TASK" ? stem : null);
    count += 1;
    push(baseEvent({
      source: "task",
      kind: "task-pin",
      row: task,
      line: 0,
      ledgerId: `task:${taskId ?? stem}`,
      ts: task.pinnedAt ?? task.createdAt ?? null,
      sessionID,
      taskId,
      id: taskId,
      summary: `task-pin task=${taskId ?? "-"} goal=${JSON.stringify(flat(task.goal, 120))}${task.status ? ` status=${task.status}` : ""}`,
    }));
  }
  sources.push({ name: "tasks", path: tasksDir, exists: fs.existsSync(tasksDir) || fs.existsSync(tasksFile), rows: count });
}

function collectEvidenceEvents(home, files, push, sources) {
  const tasksDir = files.tasksDir || path.join(home, "HARNESS-TASKS");
  const globalEvidence = files.globalEvidence || path.join(home, "HARNESS-TASK.evidence.json");
  const candidates = [];
  if (fs.existsSync(globalEvidence)) candidates.push(globalEvidence);
  let dirNames = [];
  try { dirNames = fs.readdirSync(tasksDir).sort(); } catch { dirNames = []; }
  for (const name of dirNames) {
    if (name.endsWith(".evidence.json")) candidates.push(path.join(tasksDir, name));
  }
  let count = 0;
  for (const file of candidates) {
    const ev = readJson(file);
    if (!ev) continue;
    const stem = path.basename(file).replace(/\.evidence\.json$/, "");
    const sessionID = ev.sessionID ?? ev.sessionId ?? (stem !== "HARNESS-TASK" ? stem : null);
    const taskId = ev.taskId ?? ev.task_id ?? null;
    const bits = [`evidence task=${taskId ?? "-"}`];
    if (ev.verdict != null) bits.push(`verdict=${ev.verdict}`);
    if (ev.score != null) bits.push(`score=${ev.score}`);
    if (ev.pending) bits.push("pending=true");
    if (ev.source) bits.push(`source=${ev.source}`);
    count += 1;
    push(baseEvent({
      source: "evidence",
      kind: "evidence",
      row: ev,
      line: 0,
      ledgerId: `evidence:${stem}`,
      ts: ev.ts ?? ev.timestamp ?? null,
      sessionID,
      taskId,
      id: ev.id ?? null,
      summary: bits.join(" "),
    }));
  }
  sources.push({
    name: "evidence",
    path: tasksDir,
    exists: candidates.length > 0,
    rows: count,
  });
}

/** Collect every ledger + artifact event from a home directory (read-only). */
export function collectLedgerEvents({ home = defaultHome(), files = {}, graphDir } = {}) {
  const graphBase = graphDir || process.env.HARNESS_GRAPH_DIR || path.join(home, ".local/state/steroids-graph");
  const paths = {
    completion: files.completion || path.join(home, ".harness-completion.jsonl"),
    gateFails: files.gateFails || path.join(home, ".steroids/harness/state/gate-fails.jsonl"),
    observability: files.observability || path.join(home, ".opencode-observability.jsonl"),
    checkpointsDb: files.checkpointsDb || path.join(graphBase, "checkpoints.db"),
    checkpointsJsonl: files.checkpointsJsonl || path.join(graphBase, "checkpoints.jsonl"),
  };
  const sources = [];
  const events = [];

  const addJsonlSource = (name, file, mapRow) => {
    const { exists, rows } = readJsonl(file);
    sources.push({ name, path: file, exists, rows: rows.length });
    for (const { row, line } of rows) {
      const ev = mapRow(row, line);
      if (ev) events.push(ev);
    }
  };

  addJsonlSource("completion", paths.completion, (row, line) => {
    const taskId = row.taskId ?? row.task?.id ?? null;
    const sessionID = row.sessionID ?? row.sessionId ?? row.session_id ?? null;
    const bits = [`completion task=${taskId ?? "-"}`];
    if (row.score != null || row.threshold != null) bits.push(`score=${row.score ?? "?"}/${row.threshold ?? "?"}`);
    if (row.complete !== undefined) bits.push(`complete=${row.complete}`);
    if (row.decision !== undefined) bits.push(`decision=${row.decision}`);
    if (row.source) bits.push(`source=${row.source}`);
    return baseEvent({
      source: "completion",
      kind: row.source === "auto-rate" ? "completion" : (row.kind || "completion"),
      row,
      line,
      ledgerId: `completion:${line}`,
      ts: row.ts ?? row.timestamp ?? row.createdAt ?? null,
      sessionID,
      taskId,
      id: row.id ?? null,
      summary: bits.join(" "),
    });
  });

  addJsonlSource("gate-fail", paths.gateFails, (row, line) => baseEvent({
    source: "gate-fail",
    kind: row.kind || "gate",
    row,
    line,
    ledgerId: `gate-fail:${line}`,
    ts: row.ts ?? row.timestamp ?? null,
    sessionID: row.sessionID ?? row.sessionId ?? null,
    taskId: row.taskId ?? null,
    id: row.id ?? null,
    summary: `gate ${row.label ?? "LOCAL_FAIL"} task=${row.taskId ?? "-"} reason=${JSON.stringify(flat(row.reason, 160))}`,
  }));

  addJsonlSource("observability", paths.observability, (row, line) => {
    const bits = [`observability ${row.kind ?? row.type ?? "event"}`];
    if (row.tool) bits.push(`tool=${row.tool}`);
    if (row.status) bits.push(`status=${row.status}`);
    if (row.message) bits.push(flat(row.message, 120));
    return baseEvent({
      source: "observability",
      kind: row.kind || row.type || "event",
      row,
      line,
      ledgerId: `observability:${line}`,
      ts: row.ts ?? row.timestamp ?? null,
      sessionID: row.sessionID ?? row.sessionId ?? null,
      taskId: row.taskId ?? null,
      id: row.id ?? null,
      summary: bits.join(" "),
    });
  });

  collectCheckpointEvents(paths, (ev) => events.push(ev), sources);
  collectTaskEvents(home, files, (ev) => events.push(ev), sources);
  collectEvidenceEvents(home, files, (ev) => events.push(ev), sources);

  // Deterministic per-source ordering for events without a timestamp.
  let order = 0;
  for (const ev of events) {
    if (ev.order === 0) ev.order = order;
    order += 1;
  }
  return { events, sources, paths };
}

const matchesSelector = (ev, selector) => {
  const sel = String(selector);
  return ev.id === sel || ev.taskId === sel || ev.sessionID === sel || ev.ledgerId === sel;
};

/** Select events by task id, session id, checkpoint id, or ledger id and expand linked rows. */
export function selectEvents(events, selector) {
  if (!selector) {
    return {
      matched: true,
      selected: [...events],
      sessionIDs: new Set(events.map((e) => e.sessionID).filter(Boolean)),
      taskIDs: new Set(events.map((e) => e.taskId).filter(Boolean)),
    };
  }
  const seeds = events.filter((e) => matchesSelector(e, selector));
  if (!seeds.length) return { matched: false, selected: [], sessionIDs: new Set(), taskIDs: new Set() };
  const sessionIDs = new Set();
  const taskIDs = new Set();
  const checkpointIDs = new Set();
  for (const e of seeds) {
    if (e.sessionID) sessionIDs.add(e.sessionID);
    if (e.taskId) taskIDs.add(e.taskId);
    if (e.source === "checkpoint" && e.id) checkpointIDs.add(e.id);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of events) {
      const hit = (e.sessionID && sessionIDs.has(e.sessionID))
        || (e.taskId && taskIDs.has(e.taskId))
        || (e.source === "checkpoint" && e.id && checkpointIDs.has(e.id));
      if (!hit) continue;
      if (e.sessionID && !sessionIDs.has(e.sessionID)) { sessionIDs.add(e.sessionID); changed = true; }
      if (e.taskId && !taskIDs.has(e.taskId)) { taskIDs.add(e.taskId); changed = true; }
      if (e.source === "checkpoint" && e.id && !checkpointIDs.has(e.id)) { checkpointIDs.add(e.id); changed = true; }
    }
  }
  const selected = events.filter((e) => (e.sessionID && sessionIDs.has(e.sessionID))
    || (e.taskId && taskIDs.has(e.taskId))
    || (e.source === "checkpoint" && e.id && checkpointIDs.has(e.id))
    || matchesSelector(e, selector));
  return { matched: true, selected, sessionIDs, taskIDs };
}

function compareEvents(a, b) {
  const ta = a.tsMs;
  const tb = b.tsMs;
  if (ta != null && tb != null && ta !== tb) return ta - tb;
  if ((ta == null) !== (tb == null)) return ta == null ? 1 : -1;
  const ra = SOURCE_RANK[a.source] ?? 99;
  const rb = SOURCE_RANK[b.source] ?? 99;
  if (ra !== rb) return ra - rb;
  if (a.order !== b.order) return a.order - b.order;
  return 0;
}

const sortEvents = (events) => [...events].sort(compareEvents);

/** Normalize one host transcript row (OpenCode-like or generic JSONL). */
export function normalizeTranscriptRow(row, index = 0) {
  if (!row || typeof row !== "object") return null;
  const sessionRaw = row.sessionID ?? row.sessionId ?? row.session_id ?? row.session ?? null;
  const ts = row.ts ?? row.timestamp ?? row.createdAt ?? row.time ?? null;
  const role = row.role ?? row.info?.role ?? row.type ?? "unknown";
  let text = row.text ?? row.content ?? row.message ?? row.prompt?.text ?? "";
  if (Array.isArray(text)) {
    text = text.map((p) => (typeof p === "string" ? p : (p?.text ?? p?.content ?? ""))).join("");
  } else if (text && typeof text === "object") {
    text = text.text ?? text.content ?? JSON.stringify(text);
  }
  if (!text && Array.isArray(row.parts)) {
    text = row.parts
      .filter((p) => p && typeof p.text === "string" && (p.type == null || p.type === "text"))
      .map((p) => p.text ?? "")
      .join("");
  }
  return {
    index,
    sessionID: sessionRaw != null && String(sessionRaw).trim() ? String(sessionRaw) : null,
    ts,
    tsMs: parseTs(ts),
    role: String(role ?? "unknown"),
    text: String(text ?? ""),
    raw: row,
  };
}

function parseTranscriptText(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { rows: [], skipped: 0 };
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) return { rows: arr, skipped: 0 };
    } catch { /* fall through to JSONL */ }
  }
  try {
    const obj = JSON.parse(trimmed);
    if (obj && Array.isArray(obj.turns)) return { rows: obj.turns, skipped: 0 };
  } catch { /* fall through to JSONL */ }
  const rows = [];
  let skipped = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row);
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { rows, skipped };
}

function loadTranscript({ home, selector, transcript, transcriptFile, transcriptCandidates }) {
  if (Array.isArray(transcript)) {
    const turns = transcript.map((row, i) => normalizeTranscriptRow(row, i)).filter(Boolean);
    return { provided: true, file: null, exists: true, turns, skipped: 0 };
  }
  const candidates = [];
  if (transcriptFile) candidates.push(transcriptFile);
  else {
    if (process.env.STEROIDS_TRANSCRIPT) candidates.push(process.env.STEROIDS_TRANSCRIPT);
    if (selector) {
      const safe = String(selector).replace(/[^A-Za-z0-9_.-]/g, "_");
      candidates.push(path.join(home, ".steroids/transcripts", `${safe}.jsonl`));
    }
    if (Array.isArray(transcriptCandidates)) candidates.push(...transcriptCandidates);
  }
  const file = candidates.find((p) => p && fs.existsSync(p)) || (transcriptFile || process.env.STEROIDS_TRANSCRIPT || null);
  if (!file) return { provided: false, file: null, exists: false, turns: [], skipped: 0 };
  if (!fs.existsSync(file)) return { provided: true, file, exists: false, turns: [], skipped: 0 };
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch { return { provided: true, file, exists: true, turns: [], skipped: 0 }; }
  const parsed = parseTranscriptText(raw);
  const turns = [];
  let skipped = parsed.skipped;
  for (const [i, row] of parsed.rows.entries()) {
    const norm = normalizeTranscriptRow(row, i);
    if (norm) turns.push(norm);
    else skipped += 1;
  }
  return { provided: true, file, exists: true, turns, skipped };
}

/**
 * Attach transcript turns to same-session ledger events at/before the turn's
 * timestamp. Turns with no session/timestamp are unattributed; turns in a
 * selected session with no preceding ledger event become standalone findings.
 */
export function attachTranscript(events, turns, { sessionIDs = new Set() } = {}) {
  const ordered = sortEvents(events);
  const attributed = [];
  const unattributed = [];
  const otherSession = [];
  const transcriptEvents = [];
  const gaps = [];

  for (const turn of turns) {
    if (turn.sessionID && !sessionIDs.has(turn.sessionID)) {
      otherSession.push(turn);
      continue;
    }
    if (!turn.sessionID || turn.tsMs == null) {
      unattributed.push(turn);
      continue;
    }
    let match = null;
    for (const ev of ordered) {
      if (ev.sessionID !== turn.sessionID || ev.tsMs == null) continue;
      if (ev.tsMs <= turn.tsMs) match = ev;
      else break;
    }
    if (match) {
      match.transcriptTurns.push(turn);
      attributed.push({ ...turn, attachedTo: match.ledgerId });
      continue;
    }
    transcriptEvents.push({
      seq: 0,
      source: "transcript",
      kind: "transcript",
      ts: turn.ts,
      tsMs: turn.tsMs,
      sessionID: turn.sessionID,
      taskId: null,
      id: null,
      ledgerId: `transcript:${turn.index}`,
      summary: `transcript ${turn.role}: ${flat(turn.text, 120)}`,
      verbatim: turn.raw,
      transcriptTurns: [],
      order: 100000 + turn.index,
      unattributed: false,
    });
    attributed.push({ ...turn, attachedTo: null });
    gaps.push(`transcript turn #${turn.index} (${turn.sessionID} at ${turn.ts}) has no matching ledger entry`);
  }

  return { transcriptEvents, attributed, unattributed, otherSession, gaps };
}

/**
 * Build a read-only replay for `selector` (taskId, sessionID, checkpoint id or
 * ledger id such as `completion:3`). Pass `transcript` (array) or
 * `transcriptFile` (JSONL/JSON) to annotate the ledger timeline.
 */
export function replay({
  selector = null,
  home = defaultHome(),
  files = {},
  graphDir,
  transcript = null,
  transcriptFile = null,
  transcriptCandidates = null,
} = {}) {
  const collected = collectLedgerEvents({ home, files, graphDir });
  const sources = collected.sources;
  const selection = selectEvents(collected.events, selector);

  if (!collected.events.length || (selector && !selection.matched)) {
    const tinfo = loadTranscript({ home, selector, transcript, transcriptFile, transcriptCandidates });
    const gap = !collected.events.length
      ? `no ledger entries found (looked in ${sources.map((s) => s.path).join(", ")})`
      : `no ledger entries match ${JSON.stringify(selector)}`;
    return {
      schema: REPLAY_SCHEMA,
      selector,
      found: false,
      readOnly: true,
      sources,
      transcript: {
        provided: tinfo.provided,
        file: tinfo.file,
        exists: tinfo.exists,
        turns: tinfo.turns.length,
        attributed: 0,
        unattributed: 0,
        otherSession: 0,
        skipped: tinfo.skipped,
      },
      events: [],
      unattributedTurns: [],
      gaps: [gap],
      counts: { events: 0, ledgerEvents: 0, transcriptEvents: 0, unattributedTurns: 0, transcriptTurns: tinfo.turns.length, gaps: 1 },
    };
  }

  const baseEvents = selection.selected.map((ev) => ({ ...ev, transcriptTurns: [] }));
  const tinfo = loadTranscript({ home, selector, transcript, transcriptFile, transcriptCandidates });
  const attach = attachTranscript(baseEvents, tinfo.turns, { sessionIDs: selection.sessionIDs });
  const gaps = [...attach.gaps];

  for (const turn of attach.unattributed) {
    gaps.push(`unattributed transcript turn #${turn.index} (${turn.sessionID ? "missing timestamp" : "missing session id"}) — shown as unattributed`);
  }
  if (!tinfo.provided) gaps.push("transcript unavailable: no transcript supplied (ledger-only replay)");
  else if (!tinfo.exists) gaps.push(`transcript file not found: ${tinfo.file}`);
  else if (tinfo.skipped > 0) gaps.push(`${tinfo.skipped} unreadable transcript row(s) skipped`);

  const transcriptSessions = new Set(attach.attributed.map((t) => t.sessionID).filter(Boolean));
  for (const ev of baseEvents) {
    if (ev.source !== "checkpoint") continue;
    if (!ev.sessionID || !transcriptSessions.has(ev.sessionID)) {
      gaps.push(`checkpoint ${ev.id ?? ev.ledgerId} (session ${ev.sessionID ?? "none"}) has no matching transcript segment`);
    }
  }

  const timeline = sortEvents([...baseEvents, ...attach.transcriptEvents]);
  timeline.forEach((ev, i) => { ev.seq = i + 1; });

  const counts = {
    events: timeline.length,
    ledgerEvents: baseEvents.length,
    transcriptEvents: attach.transcriptEvents.length,
    unattributedTurns: attach.unattributed.length,
    transcriptTurns: tinfo.turns.length,
    gaps: gaps.length,
  };

  return {
    schema: REPLAY_SCHEMA,
    selector,
    found: timeline.length > 0,
    readOnly: true,
    sources,
    transcript: {
      provided: tinfo.provided,
      file: tinfo.file,
      exists: tinfo.exists,
      turns: tinfo.turns.length,
      attributed: attach.attributed.length,
      unattributed: attach.unattributed.length,
      otherSession: attach.otherSession.length,
      skipped: tinfo.skipped,
    },
    events: timeline,
    unattributedTurns: attach.unattributed.map((t) => ({
      index: t.index,
      sessionID: t.sessionID,
      ts: t.ts,
      role: t.role,
      text: t.text,
    })),
    gaps,
    counts,
  };
}

/** Render a replay result as an audit timeline (evidence rows stay verbatim JSON). */
export function formatReplayText(result) {
  const lines = [];
  lines.push(`REPLAY ${result.selector ?? "(all)"} — read-only audit (${result.schema})`);
  for (const s of result.sources ?? []) {
    lines.push(`  source ${s.name}: ${s.exists ? `${s.rows} row(s)` : "missing"} — ${s.path}`);
  }
  const t = result.transcript;
  if (t) {
    const state = t.provided ? (t.exists ? `${t.turns} turn(s)` : "file missing") : "not supplied";
    lines.push(`  transcript: ${state}${t.file ? ` — ${t.file}` : ""} (attributed ${t.attributed ?? 0}, unattributed ${t.unattributed ?? 0})`);
  }
  if (!result.found) {
    lines.push("", "NO MATCHING LEDGER ENTRIES");
  } else {
    lines.push("", "TIMELINE");
    for (const ev of result.events ?? []) {
      const parts = [`#${ev.seq}`, ev.ts ?? "undated", `[${ev.source}/${ev.kind}]`, ev.summary];
      if (ev.unattributed) parts.push("UNATTRIBUTED");
      lines.push(parts.join(" "));
      if (ev.verbatim !== undefined) lines.push(`    evidence: ${JSON.stringify(ev.verbatim)}`);
      for (const turn of ev.transcriptTurns ?? []) {
        lines.push(`    transcript #${turn.index} [${turn.ts ?? "undated"}] ${turn.role}: ${turn.text}`);
      }
    }
  }
  if (Array.isArray(result.unattributedTurns) && result.unattributedTurns.length) {
    lines.push("", "UNATTRIBUTED TRANSCRIPT TURNS");
    for (const turn of result.unattributedTurns) {
      lines.push(`  #${turn.index} [${turn.ts ?? "undated"}] ${turn.sessionID ? `session=${turn.sessionID}` : "no-session"} ${turn.role}: ${turn.text}`);
    }
  }
  if (Array.isArray(result.gaps) && result.gaps.length) {
    lines.push("", `GAPS (${result.gaps.length})`);
    for (const gap of result.gaps) lines.push(`  - ${gap}`);
  } else {
    lines.push("", "GAPS: none");
  }
  lines.push("", "Replay is read-only: no workspace, graph, task, ledger, or evidence files were written.");
  return lines.join("\n");
}

/** CLI: `node harness/replay.mjs <ledger-id> [--transcript f] [--home d] [--json]`. */
export function replayCli(argv = process.argv.slice(2)) {
  const flags = { json: false, transcript: null, home: null, graphDir: null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") flags.json = true;
    else if (a === "--transcript" || a === "--home" || a === "--graph-dir") {
      const key = a === "--transcript" ? "transcript" : a === "--home" ? "home" : "graphDir";
      const value = argv[++i];
      if (!value) {
        console.error("usage: replay.mjs <ledger-id> [--transcript <file>] [--home <dir>] [--graph-dir <dir>] [--json]");
        return 64;
      }
      flags[key] = value;
    } else if (a.startsWith("--")) {
      console.error(`unknown flag: ${a}`);
      return 64;
    } else {
      positional.push(a);
    }
  }
  const selector = positional[0] ?? null;
  if (!selector) {
    console.error("usage: replay.mjs <ledger-id> [--transcript <file>] [--home <dir>] [--graph-dir <dir>] [--json]");
    return 64;
  }
  const result = replay({
    selector,
    home: flags.home || defaultHome(),
    graphDir: flags.graphDir || undefined,
    transcriptFile: flags.transcript || undefined,
  });
  console.log(flags.json ? stableStringify(result) : formatReplayText(result));
  return result.found ? 0 : 1;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exit(replayCli());
