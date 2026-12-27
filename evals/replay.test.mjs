// replay.test.mjs — Z4: read-only session replay (ledger backbone, transcript annotation).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  REPLAY_SCHEMA,
  collectLedgerEvents,
  selectEvents,
  normalizeTranscriptRow,
  attachTranscript,
  replay,
  formatReplayText,
  replayCli,
} from "../harness/replay.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const replayBin = path.join(repoRoot, "harness/replay.mjs");

const tmpHome = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-replay-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const write = (file, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};

const jsonl = (rows) => `${rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n")}\n`;

function fixture(t) {
  const home = tmpHome(t);
  const graphDir = path.join(home, "graph");
  write(path.join(home, ".harness-completion.jsonl"), jsonl([
    { ts: "2026-01-01T00:00:01.000Z", taskId: "t1", sessionID: "s1", score: 20, threshold: 90, complete: false, source: "auto-rate" },
    { ts: "2026-01-01T00:00:05.000Z", taskId: "t1", sessionID: "s1", score: 95, threshold: 90, complete: true, source: "auto-rate" },
    { ts: "2026-01-01T00:00:09.000Z", taskId: "t2", sessionID: "s2", score: 100, threshold: 90, complete: true, source: "auto-rate" },
  ]));
  write(path.join(home, ".steroids/harness/state/gate-fails.jsonl"), jsonl([
    { ts: "2026-01-01T00:00:02.000Z", taskId: "t1", sessionID: "s1", label: "LOCAL_FAIL", reason: "npm test exit 1" },
    { ts: "2026-01-01T00:00:03.000Z", taskId: "t1", sessionID: "s1", label: "REMOTE_FAIL", reason: "remote check exit 2" },
  ]));
  write(path.join(home, ".opencode-observability.jsonl"), jsonl([
    { ts: "2026-01-01T00:00:04.000Z", taskId: "t1", sessionID: "s1", kind: "tool", tool: "bash", status: "ok", message: "ran tests" },
  ]));
  write(path.join(home, "HARNESS-TASKS/t1.json"), JSON.stringify({
    id: "t1", goal: "make tests pass", status: "completed", pinnedAt: "2026-01-01T00:00:00.500Z",
  }));
  write(path.join(home, "HARNESS-TASKS/t1.evidence.json"), JSON.stringify({
    taskId: "t1", verdict: "pass", score: 95, ts: "2026-01-01T00:00:05.500Z",
  }));
  write(path.join(graphDir, "checkpoints.db"), JSON.stringify({
    checkpoints: [
      { id: "cp-0001", sessionId: "s1", taskId: "t1", step: 3, description: "after failing check", createdAt: "2026-01-01T00:00:02.500Z" },
    ],
  }));
  return { home, graphDir };
}

function snapshotTree(root) {
  const out = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else out[path.relative(root, p)] = { size: st.size, mtimeMs: st.mtimeMs, body: fs.readFileSync(p, "utf8") };
    }
  };
  walk(root);
  return out;
}

test("replay collects ledger events read-only and orders the timeline", (t) => {
  const { home, graphDir } = fixture(t);
  const before = snapshotTree(home);
  const result = replay({ selector: "t1", home, graphDir });
  const after = snapshotTree(home);

  assert.deepEqual(after, before, "replay must not create, delete, or modify any file");
  assert.equal(result.readOnly, true);
  assert.equal(result.schema, REPLAY_SCHEMA);
  assert.equal(result.found, true);
  assert.equal(result.selector, "t1");

  const ledgerEvents = result.events.filter((e) => e.source !== "transcript");
  assert.equal(result.counts.ledgerEvents, ledgerEvents.length);
  const bySource = Object.groupBy(ledgerEvents, (e) => e.source);
  assert.equal(bySource.task.length, 1);
  assert.equal(bySource.checkpoint.length, 1);
  assert.equal(bySource.completion.length, 2);
  assert.equal(bySource["gate-fail"].length, 2);
  assert.equal(bySource.evidence.length, 1);
  assert.equal(bySource.observability.length, 1);

  // Events with timestamps are strictly ordered; t2 (other session/task) is excluded.
  const linked = result.events.map((e) => `${e.source}:${e.ts}`);
  assert.deepEqual(linked, [
    "task:2026-01-01T00:00:00.500Z",
    "completion:2026-01-01T00:00:01.000Z",
    "gate-fail:2026-01-01T00:00:02.000Z",
    "checkpoint:2026-01-01T00:00:02.500Z",
    "gate-fail:2026-01-01T00:00:03.000Z",
    "observability:2026-01-01T00:00:04.000Z",
    "completion:2026-01-01T00:00:05.000Z",
    "evidence:2026-01-01T00:00:05.500Z",
  ]);
  assert.deepEqual(result.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(result.events.every((e) => e.sessionID === "s1" || e.taskId === "t1"));
  assert.ok(result.events.every((e) => typeof e.verbatim === "object" && e.verbatim !== null));
  assert.ok(result.events.every((e) => Array.isArray(e.transcriptTurns)));
  const first = result.events[0];
  assert.equal(first.summary, 'task-pin task=t1 goal="make tests pass" status=completed');

  // No transcript supplied → ledger-only replay, explicitly marked as a gap.
  assert.equal(result.transcript.provided, false);
  assert.equal(result.transcript.turns, 0);
  assert.ok(result.gaps.some((g) => /transcript unavailable/.test(g)));
  // Checkpoint with no transcript segment is reported as a gap, not silently filled.
  assert.ok(result.gaps.some((g) => /checkpoint cp-0001/.test(g) && /no matching transcript segment/.test(g)));
});

test("replay selects by ledger id, task id, session id and checkpoint id", (t) => {
  const { home, graphDir } = fixture(t);
  const collected = collectLedgerEvents({ home, graphDir });
  const byTask = selectEvents(collected.events, "t1");
  assert.equal(byTask.matched, true);
  assert.equal(byTask.selected.length, 8);

  const bySession = selectEvents(collected.events, "s2");
  assert.equal(bySession.matched, true);
  assert.equal(bySession.selected.length, 1);
  assert.equal(bySession.selected[0].taskId, "t2");

  const byCheckpoint = selectEvents(collected.events, "cp-0001");
  assert.equal(byCheckpoint.matched, true);
  // cp-0001 links session s1 + task t1, so the whole linked timeline is included.
  assert.equal(byCheckpoint.selected.length, 8);

  const byLedgerId = selectEvents(collected.events, "completion:1");
  assert.equal(byLedgerId.matched, true);
  assert.equal(byLedgerId.selected.length, 8);

  const byEventId = replay({ selector: "cp-0001", home, graphDir });
  assert.equal(byEventId.found, true);
  assert.equal(byEventId.counts.ledgerEvents, 8);

  const none = replay({ selector: "does-not-exist", home, graphDir });
  assert.equal(none.found, false);
  assert.equal(none.counts.events, 0);
  assert.match(none.gaps.join("\n"), /no ledger entries match "does-not-exist"/);
  assert.match(formatReplayText(none), /NO MATCHING LEDGER ENTRIES/);
});

test("replay annotates timeline with transcript turns and never invents data", (t) => {
  const { home, graphDir } = fixture(t);
  const transcriptFile = write(path.join(home, "transcript.jsonl"), [
    JSON.stringify({ sessionID: "s1", ts: "2026-01-01T00:00:01.500Z", role: "assistant", text: "tests failed, fixing" }),
    JSON.stringify({ sessionID: "s1", ts: "2026-01-01T00:00:04.500Z", role: "assistant", text: "all tests pass now" }),
    JSON.stringify({ sessionID: "s1", ts: "2026-01-01T00:00:00.100Z", role: "user", text: "make tests pass" }),
    JSON.stringify({ role: "assistant", text: "missing session and timestamp" }),
    JSON.stringify({ sessionID: "s-other", ts: "2026-01-01T00:00:03.000Z", role: "user", text: "other session" }),
    "not json at all",
  ].join("\n"));

  const before = snapshotTree(home);
  const result = replay({ selector: "t1", home, graphDir, transcriptFile });
  assert.deepEqual(snapshotTree(home), before, "annotating with a transcript stays read-only");

  assert.equal(result.transcript.provided, true);
  assert.equal(result.transcript.exists, true);
  assert.equal(result.transcript.file, transcriptFile);
  assert.equal(result.transcript.turns, 5);
  assert.equal(result.transcript.skipped, 1);
  assert.equal(result.transcript.unattributed, 1);
  assert.equal(result.transcript.otherSession, 1);
  assert.equal(result.transcript.attributed, 3, "2 attached + 1 standalone transcript event");

  // Turn at 00:00:00.100 precedes every ledger event → standalone transcript event + gap.
  const standalone = result.events.filter((e) => e.source === "transcript");
  assert.equal(standalone.length, 1);
  assert.equal(standalone[0].sessionID, "s1");
  assert.equal(standalone[0].summary, "transcript user: make tests pass");
  assert.ok(result.gaps.some((g) => /transcript turn #2 .* has no matching ledger entry/.test(g)));

  // Annotation attaches to the latest preceding same-session ledger event.
  const atCompletion1 = result.events.find((e) => e.source === "completion" && e.ts === "2026-01-01T00:00:01.000Z");
  assert.deepEqual(atCompletion1.transcriptTurns.map((x) => x.index), [0]);
  assert.equal(atCompletion1.transcriptTurns[0].text, "tests failed, fixing");
  const atObservability = result.events.find((e) => e.source === "observability");
  assert.deepEqual(atObservability.transcriptTurns.map((x) => x.index), [1]);

  // Unattributed turn is surfaced verbatim, not attached or dropped.
  assert.equal(result.unattributedTurns.length, 1);
  assert.match(result.unattributedTurns[0].text, /missing session and timestamp/);
  assert.ok(result.gaps.some((g) => /unattributed transcript turn #3/.test(g)));
  assert.ok(result.gaps.some((g) => /1 unreadable transcript row\(s\) skipped/.test(g)));
  // cp-0001 has a transcript turn in s1 → no checkpoint gap anymore.
  assert.ok(!result.gaps.some((g) => /checkpoint cp-0001/.test(g)));

  const text = formatReplayText(result);
  assert.match(text, /REPLAY t1 — read-only audit/);
  assert.match(text, /TIMELINE/);
  assert.match(text, /evidence: \{/);
  assert.match(text, /transcript #0 \[2026-01-01T00:00:01\.500Z\] assistant: tests failed, fixing/);
  assert.match(text, /UNATTRIBUTED TRANSCRIPT TURNS/);
  assert.match(text, /GAPS \(\d+\)/);
  assert.match(text, /Replay is read-only/);
});

test("transcript handling: arrays, JSON documents, missing files, and odd row shapes", (t) => {
  const { home, graphDir } = fixture(t);

  // Missing transcript file is reported as an explicit gap.
  const missing = replay({
    selector: "t1",
    home,
    graphDir,
    transcriptFile: path.join(home, "nope.jsonl"),
  });
  assert.equal(missing.transcript.provided, true);
  assert.equal(missing.transcript.exists, false);
  assert.equal(missing.transcript.turns, 0);
  assert.ok(missing.gaps.some((g) => /transcript file not found/.test(g)));

  // In-memory array of turns (no filesystem read beyond ledgers).
  const inMemory = replay({
    selector: "t1",
    home,
    graphDir,
    transcript: [
      { sessionId: "s1", timestamp: "2026-01-01T00:00:02.200Z", role: "assistant", content: [{ type: "text", text: "gate failed" }] },
    ],
  });
  assert.equal(inMemory.transcript.provided, true);
  assert.equal(inMemory.transcript.file, null);
  assert.equal(inMemory.transcript.attributed, 1);
  const gate = inMemory.events.find((e) => e.source === "gate-fail" && e.ts === "2026-01-01T00:00:02.000Z");
  assert.equal(gate.transcriptTurns[0].text, "gate failed");

  // JSON document with { turns: [...] } and opencode-style parts.
  const docFile = write(path.join(home, "doc.json"), JSON.stringify({
    turns: [
      { info: { role: "assistant" }, sessionID: "s1", time: "2026-01-01T00:00:05.200Z", parts: [{ type: "text", text: "done " }, { type: "tool", text: "ignored" }, { type: "text", text: "now" }] },
    ],
  }));
  const fromDoc = replay({ selector: "t1", home, graphDir, transcriptFile: docFile });
  assert.equal(fromDoc.transcript.turns, 1);
  const doneEv = fromDoc.events.find((e) => e.source === "completion" && e.verbatim.complete === true);
  assert.equal(doneEv.transcriptTurns[0].text, "done now");
  assert.equal(doneEv.transcriptTurns[0].role, "assistant");

  // normalizeTranscriptRow defensive shapes.
  assert.equal(normalizeTranscriptRow(null), null);
  assert.equal(normalizeTranscriptRow("string"), null);
  const weird = normalizeTranscriptRow({ content: { text: "object text" } }, 7);
  assert.equal(weird.text, "object text");
  assert.equal(weird.index, 7);
  assert.equal(weird.sessionID, null);
  assert.equal(weird.role, "unknown");

  // attachTranscript returns other-session turns separately.
  const attached = attachTranscript([], [
    { index: 0, sessionID: "s1", ts: "2026-01-01T00:00:00Z", tsMs: 1, role: "user", text: "x", raw: {} },
  ], { sessionIDs: new Set(["s2"]) });
  assert.equal(attached.otherSession.length, 1);
  assert.equal(attached.attributed.length, 0);
});

test("empty home and checkpoint jsonl fallback are gap-honest", (t) => {
  const empty = tmpHome(t);
  const none = replay({ home: empty, graphDir: path.join(empty, "graph") });
  assert.equal(none.found, false);
  assert.equal(none.events.length, 0);
  assert.equal(none.counts.events, 0);
  assert.ok(none.gaps.some((g) => /no ledger entries found/.test(g)));
  assert.ok(none.sources.every((s) => s.exists === false));

  // checkpoints.jsonl is used only when checkpoints.db is absent.
  const home = tmpHome(t);
  const graphDir = path.join(home, "graph");
  write(path.join(home, ".harness-completion.jsonl"), jsonl([
    { ts: "2026-01-01T00:00:05.000Z", taskId: "tj", sessionID: "sj", score: 100, threshold: 90, complete: true },
  ]));
  write(path.join(graphDir, "checkpoints.jsonl"), jsonl([
    { id: "cp-0002", sessionId: "sj", taskId: "tj", step: 1, description: "jsonl fallback", createdAt: "2026-01-01T00:00:01.000Z" },
  ]));
  const fallback = replay({ selector: "tj", home, graphDir });
  const cps = fallback.events.filter((e) => e.source === "checkpoint");
  assert.equal(cps.length, 1);
  assert.equal(cps[0].id, "cp-0002");
  assert.equal(cps[0].summary, 'checkpoint cp-0002 step=1 "jsonl fallback"');

  // Corrupt jsonl lines are skipped, valid lines still replay.
  write(path.join(home, ".steroids/harness/state/gate-fails.jsonl"), "{bad json\n" + jsonl([
    { ts: "2026-01-01T00:00:02.000Z", taskId: "tj", sessionID: "sj", label: "LOCAL_FAIL", reason: "boom" },
  ]));
  const tolerant = replay({ selector: "tj", home, graphDir });
  assert.equal(tolerant.events.filter((e) => e.source === "gate-fail").length, 1);
});

test("replay CLI renders text/json, supports flags, and exits 0 only on a match", (t) => {
  const { home, graphDir } = fixture(t);
  const run = (args) => spawnSync(process.execPath, [replayBin, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, STEROIDS_TRANSCRIPT: "" },
  });

  const json = run(["t1", "--home", home, "--graph-dir", graphDir, "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.schema, REPLAY_SCHEMA);
  assert.equal(parsed.found, true);
  assert.equal(parsed.counts.ledgerEvents, 8);
  assert.equal(parsed.readOnly, true);

  const text = run(["t1", "--home", home, "--graph-dir", graphDir]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /TIMELINE/);
  assert.match(text.stdout, /Replay is read-only/);

  const missing = run(["nope", "--home", home, "--graph-dir", graphDir]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /NO MATCHING LEDGER ENTRIES/);

  const noArgs = run([]);
  assert.equal(noArgs.status, 64);
  assert.match(noArgs.stderr, /usage: replay\.mjs/);

  const badFlag = run(["t1", "--bogus"]);
  assert.equal(badFlag.status, 64);
  assert.match(badFlag.stderr, /unknown flag: --bogus/);

  const missingValue = run(["t1", "--transcript"]);
  assert.equal(missingValue.status, 64);

  // Direct in-process CLI call delegates to the same result builder.
  const logs = [];
  const origin = console.log;
  console.log = (line) => logs.push(line);
  try {
    assert.equal(replayCli(["t1", "--home", home, "--graph-dir", graphDir, "--json"]), 0);
    assert.equal(replayCli(["missing", "--home", home, "--graph-dir", graphDir]), 1);
  } finally {
    console.log = origin;
  }
  assert.equal(JSON.parse(logs[0]).found, true);
});
