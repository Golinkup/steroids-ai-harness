// laya-gateway.test.mjs — the local stand-in backends for Laya's wire contracts.
// Protocol tests always run (no SDK needed). Real-model tests are skipped, not
// faked, when the z-ai SDK is missing (e.g. CI) — matching the repo rule that an
// unverifiable thing is skipped, never pretended to pass.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const REAL_HOME = os.homedir(); // captured before we redirect HOME below
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "laya-gw-home-"));
process.env.HOME = HOME; // vision-core writes cache/log under HOME — keep it off the real home
// The gateway looks for the z-ai SDK under the (now redirected) home; point it at
// the real global install explicitly so the live-model tests can actually run here.
process.env.ZAI_SDK_PATH = path.join(REAL_HOME, ".bun/install/global/node_modules");
const GATEWAY = await import("../laya-local-gateway.mjs");
const hasSdk = Boolean(await GATEWAY.resolveSdk());

const { server, port } = await GATEWAY.startGateway({ port: 0 });
test.after(() => server.close());
const base = `http://127.0.0.1:${port}`;
const post = async (p, body) => {
  const r = await fetch(`${base}${p}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};

// A real 8x8 red PNG, built in-process (no fixtures, no image libraries).
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0);
  return Buffer.concat([len, t, data, crc]);
}
function solidPng(w, h, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  const raw = Buffer.concat(Array(h).fill(row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
const PNG = solidPng(8, 8, [220, 30, 30]);
const PNG_URL = `data:image/png;base64,${PNG.toString("base64")}`;

test("health: stand-in service, honest about whether the SDK is present", async () => {
  const r = await fetch(`${base}/health`);
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(j.ok, true);
  assert.equal(j.standin, true);
  assert.equal(j.vega, false);
  assert.equal(j.sdk, hasSdk);
  assert.match(j.note, /~/); // points at the real model location
});

test("protocol: bad JSON → 400, unknown route → 404, missing questions → 400", async () => {
  assert.equal((await post("/v1/systemone", "not json")).status, 400);
  assert.equal((await post("/v1/nope", {})).status, 404);
  assert.equal((await post("/v1/systemone", { state: { new_message: { text: "x" } } })).status, 400);
});

test("vega-only: systemone requires explicit model 'vega' (defaults/classic refused)", async () => {
  const r = await post("/v1/systemone", {
    state: { new_message: { text: "x" } },
    questions: { next: { type: "choice", instructions: "pick", criteria: { A: "a", B: "b" } } },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.type, "vega_required");
  assert.match(r.json.error.message, /vega/i);
});

test("stand-in refuses reserved Vega port 8766; default port stays 8767", async () => {
  assert.equal(GATEWAY.DEFAULT_PORT, 8767);
  assert.equal(GATEWAY.VEGA_PORT, 8766);
  await assert.rejects(() => GATEWAY.startGateway({ port: 8766 }), /8766.*Vega|reserved for the real Vega/);
});

test("no-SDK mode: both endpoints return a structured 503 so the harness falls back", async () => {
  process.env.LAYA_GATEWAY_NO_SDK = "1";
  try {
    const v = await post("/v1/chat/completions", { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
    assert.equal(v.status, 503);
    assert.equal(v.json.error.type, "sdk_missing");
    const s = await post("/v1/systemone", { model: "vega", state: { new_message: { text: "x" } }, questions: { next: { type: "choice", instructions: "pick", criteria: { A: "a", B: "b" } } } });
    assert.equal(s.status, 503);
    assert.match(s.json.error.message, /fall back/);
  } finally { delete process.env.LAYA_GATEWAY_NO_SDK; }
});

// ── real-model tests: skipped (not faked) when the z-ai SDK is absent ──
const skip = !hasSdk && "z-ai SDK not installed on this machine";

test("vision endpoint: a real image gets a real caption, labelled as a stand-in", { skip }, async () => {
  const r = await post("/v1/chat/completions", {
    messages: [{ role: "user", content: [
      { type: "text", text: "One short factual sentence: what is this image?" },
      { type: "image_url", image_url: { url: PNG_URL } },
    ] }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.choices[0].message.content.length > 0, "non-empty caption");
  assert.equal(r.json.routing.standin, true);
});

test("systemone endpoint: a valid choice from the option letters, self-reported confidence", { skip }, async () => {
  const r = await post("/v1/systemone", {
    model: "vega",
    state: { new_message: { text: "phase: after. The command `node test.js` exited 0 and wrote dist/report.html (2.1 KB)." } },
    questions: { next: { type: "choice", instructions: "Choose the best next action for this agent.", criteria: {
      A: "Task succeeded, proceed to next verification step",
      B: "Failure detected, read error first and form hypothesis",
    } } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const ans = r.json.answers.next;
  assert.ok(["A", "B"].includes(ans.choice), `choice was ${ans.choice}`);
  assert.ok(ans.answer_confidence >= 0 && ans.answer_confidence <= 1);
  assert.equal(ans.confidence_source, "model-self-report");
  assert.match(r.json.model, /standin/);
  // LA5: every option carries a score — the model ranks, or the gateway says
  // winner-only in scores_source. Either way the vector covers all options.
  assert.deepEqual(Object.keys(ans.probabilities).sort(), ["A", "B"]);
  assert.ok(["model-ranked", "winner-only"].includes(ans.scores_source), `scores_source was ${ans.scores_source}`);
});

test("vision-core integration: captionImage goes through the gateway (real provider, not Pillow)", { skip }, async () => {
  process.env.LAYA_VISION_URL = `${base}/v1/chat/completions`;
  const file = path.join(HOME, `pixel-${Date.now()}.png`);
  fs.writeFileSync(file, PNG);
  const { captionImage } = await import("../harness/core/vision-core.mjs");
  const cap = await captionImage(file, "Describe this image in one short factual sentence.");
  assert.ok(typeof cap === "string" && cap.length > 0, `caption: ${cap}`);
  // cache and the vision log land under the redirected HOME, not the user's real one
  assert.equal(fs.existsSync(path.join(HOME, ".steroids", "harness", "vision-cache")), true);
  assert.equal(fs.existsSync(path.join(HOME, ".laya-vision.jsonl")), true);
});

// ── LA4/LA5: decision-layer honesty ─────────────────────────────────────────
// The model side here is a deterministic fixture: a fake z-ai-web-dev-sdk
// (resolved through the gateway's own ZAI_SDK_PATH mechanism) plus a mock
// "real" backend speaking the same /v1/systemone wire contract. Nothing is
// faked as a real-model pass — the real arms above stay skipped without the
// SDK, and the live A/B below skips unless every backend is actually up.

const REAL_SDK_MODULES = process.env.ZAI_SDK_PATH; // value set at the top of this file

/** Write a fake z-ai-web-dev-sdk whose chat.completions.create always replies replyText. */
function fakeSdkDir(replyText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laya-fake-sdk-"));
  const pkg = path.join(dir, "node_modules", "z-ai-web-dev-sdk");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"),
    JSON.stringify({ name: "z-ai-web-dev-sdk", version: "0.0.0-test", main: "index.js" }));
  fs.writeFileSync(path.join(pkg, "index.js"),
    `module.exports = { create: async () => ({ chat: { completions: { create: async () => ({ choices: [{ message: { role: "assistant", content: ${JSON.stringify(replyText)} } }] }) } } }) };\n`);
  return dir;
}

/** Point the gateway at the fake SDK (resetting its cached client). */
function useFakeSdk(replyText) {
  GATEWAY.resetSdkCache();
  process.env.ZAI_SDK_PATH = fakeSdkDir(replyText);
}

function restoreRealSdk() {
  process.env.ZAI_SDK_PATH = REAL_SDK_MODULES;
  GATEWAY.resetSdkCache();
}

/** Mock "real" Laya backend: GET /health + canned /v1/systemone answers keyed by exact state text. */
function startMockReal(repliesByState) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const send = (code, body) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(`${JSON.stringify(body)}\n`);
      };
      if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, service: "mock-real-laya" });
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return send(400, { error: { message: "bad json" } }); }
      if (req.method === "POST" && req.url === "/v1/systemone") {
        if (body.model !== "vega") return send(400, { error: { message: "vega required" } });
        const qname = Object.keys(body.questions || {})[0] || "next";
        const state = String(body?.state?.new_message?.text ?? "");
        const hit = Object.entries(repliesByState).find(([s]) => state === s);
        const choice = hit ? hit[1] : null;
        return send(200, {
          model: "mock-real-laya",
          answers: { [qname]: choice
            ? { choice, answer_confidence: 0.8, probabilities: { [choice]: 0.8 } }
            : { choice: null, answer_confidence: 0, error: "no fixture for this state" } },
        });
      }
      return send(404, { error: { message: "not found" } });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

/** A port that is (very likely) free: bind it, read it, close it. */
async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

const FOUR_OPTS = { A: "proceed", B: "read first", C: "reuse", D: "escalate" };

test("LA5: systemone returns per-choice scores for ALL options when the model ranks them (mocked model)", async () => {
  useFakeSdk('{"choice":"B","confidence":0.8,"scores":{"A":0.1,"B":0.8,"C":0.05,"D":0.05}}');
  try {
    const r = await post("/v1/systemone", {
      model: "vega",
      state: { new_message: { text: "recorded: after npm test exited 0" } },
      questions: { next: { type: "choice", instructions: "pick", criteria: FOUR_OPTS } },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const ans = r.json.answers.next;
    assert.equal(ans.choice, "B");
    assert.deepEqual(ans.probabilities, { A: 0.1, B: 0.8, C: 0.05, D: 0.05 });
    assert.equal(ans.scores_source, "model-ranked");
    assert.equal(ans.confidence_source, "model-self-report");
    assert.deepEqual(ans.ranking, ["B", "A", "C", "D"]);
  } finally { restoreRealSdk(); }
});

test("LA5: model reply without per-option scores degrades to a winner-only vector, labelled honestly", async () => {
  useFakeSdk('{"choice":"A","confidence":0.7}');
  try {
    const r = await post("/v1/systemone", {
      model: "vega",
      state: { new_message: { text: "recorded: old-style reply, no scores" } },
      questions: { next: { type: "choice", instructions: "pick", criteria: FOUR_OPTS } },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const ans = r.json.answers.next;
    assert.equal(ans.choice, "A");
    // every option still gets an entry — but the source says these are NOT a model ranking
    assert.deepEqual(ans.probabilities, { A: 0.7, B: 0, C: 0, D: 0 });
    assert.equal(ans.scores_source, "winner-only");
    assert.equal(ans.ranking[0], "A");
  } finally { restoreRealSdk(); }
});

test("LA5: partial scores are not stretched into a ranking — winner-only fallback", async () => {
  useFakeSdk('{"choice":"C","confidence":0.6,"scores":{"A":0.4}}');
  try {
    const r = await post("/v1/systemone", {
      model: "vega",
      state: { new_message: { text: "recorded: partial scores" } },
      questions: { next: { type: "choice", instructions: "pick", criteria: FOUR_OPTS } },
    });
    const ans = r.json.answers.next;
    assert.equal(ans.choice, "C");
    assert.deepEqual(ans.probabilities, { A: 0, B: 0, C: 0.6, D: 0 });
    assert.equal(ans.scores_source, "winner-only");
  } finally { restoreRealSdk(); }
});

test("LA4: A/B agreement rate over the recorded session (mocked real backend, mocked stand-in model)", async () => {
  const { runAb, RECORDED_SESSION } = await import("../harness/core/laya-ab.mjs");
  // Mocked REAL backend: agrees with the always-A stand-in on q1/q2/q4, differs on q3.
  const real = await startMockReal({
    [RECORDED_SESSION[0].stateText]: "A",
    [RECORDED_SESSION[1].stateText]: "A",
    [RECORDED_SESSION[2].stateText]: "B", // ← the one mismatch
    [RECORDED_SESSION[3].stateText]: "A",
  });
  useFakeSdk('{"choice":"A","confidence":0.9,"scores":{"A":0.9,"B":0.05,"C":0.03,"D":0.02}}');
  try {
    const ab = await runAb({ realUrl: `http://127.0.0.1:${real.port}`, standinUrl: base, questions: RECORDED_SESSION, timeoutMs: 3000 });
    assert.equal(ab.probed, true);
    assert.equal(ab.questions, 4);
    assert.equal(ab.compared, 4);
    assert.equal(ab.agreed, 3);
    assert.equal(ab.agreement, 0.75);
    assert.equal(ab.realAvailable, true);
    assert.equal(ab.standinAvailable, true);
    assert.equal(ab.mismatches.length, 1);
    assert.equal(ab.mismatches[0].real.choice, "B");
    assert.equal(ab.mismatches[0].standin.choice, "A");
    assert.equal(ab.skipped.length, 0);
  } finally {
    restoreRealSdk();
    real.server.close();
  }
});

test("LA4: a SDK-less stand-in is honest absence (503), never a fake disagreement", async () => {
  const { runAb, RECORDED_SESSION } = await import("../harness/core/laya-ab.mjs");
  const real = await startMockReal({});
  process.env.LAYA_GATEWAY_NO_SDK = "1"; // the stand-in's own no-SDK path: structured 503
  try {
    const ab = await runAb({ realUrl: `http://127.0.0.1:${real.port}`, standinUrl: base, questions: RECORDED_SESSION.slice(0, 2), timeoutMs: 1500 });
    assert.equal(ab.compared, 0);
    assert.equal(ab.agreement, null); // nothing comparable → no rate, not 0%
    assert.equal(ab.realAvailable, true);
    assert.equal(ab.standinAvailable, false);
    assert.equal(ab.skipped.length, 2);
    assert.match(ab.skipped[0].reason, /stand-in unavailable/);
    assert.match(ab.note, /503|unavailable/);
  } finally {
    delete process.env.LAYA_GATEWAY_NO_SDK;
    real.server.close();
  }
});

test("LA4: a down backend yields no comparison and an honest note (dead port on the real side)", async () => {
  const { runAb, RECORDED_SESSION } = await import("../harness/core/laya-ab.mjs");
  const dead = await freePort();
  useFakeSdk('{"choice":"A","confidence":0.9,"scores":{"A":0.9,"B":0.05,"C":0.03,"D":0.02}}');
  try {
    const ab = await runAb({ realUrl: `http://127.0.0.1:${dead}`, standinUrl: base, questions: RECORDED_SESSION.slice(0, 1), timeoutMs: 1500 });
    assert.equal(ab.compared, 0);
    assert.equal(ab.agreement, null);
    assert.equal(ab.realAvailable, false);
    assert.equal(ab.standinAvailable, true);
    assert.match(ab.skipped[0].reason, /real backend unavailable/);
    assert.match(ab.note, /real backend unavailable/);
  } finally { restoreRealSdk(); }
});

test("LA4: doctor report carries the A/B result (buildDoctorReport, text, and runDoctor --json)", async () => {
  const { buildDoctorReport, formatDoctorText, runDoctor, CORE_FILES } = await import("../harness/doctor.mjs");
  const files = Object.fromEntries(CORE_FILES.map((f) => [f, true]));
  const quiet = {
    nodeVersion: "v22.0.0",
    files,
    mcp: { ok: true, tools: ["steroids_memory_propose", "steroids_memory_record"] },
    gate: { stale: false, text: "VM GATE: OPEN score=100/90 complete=true" },
    queue: { missing: false, queue15: { status: "proposed", pinned: false }, activePinned: 0 },
    laya: { ok: true, status: 200 },
    rea: { ok: false },
    mode: "local",
  };
  const ab = { probed: true, questions: 4, compared: 4, agreed: 3, agreement: 0.75, mismatches: [], skipped: [], realAvailable: true, standinAvailable: true, note: null };
  const withAb = buildDoctorReport({ ...quiet, layaAb: ab });
  assert.equal(withAb.laya_ab.agreement, 0.75);
  assert.equal(withAb.laya_ab.compared, 4);
  assert.match(formatDoctorText(withAb), /laya_ab: agreement 75% \(3\/4/);
  const without = buildDoctorReport(quiet);
  assert.equal(without.laya_ab.probed, false);

  // runDoctor's --json path surfaces it too. Everything that would probe is
  // overridden, so nothing spawns; gate cache reads land under the temp HOME.
  const lines = [];
  const origLog = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    const report = await runDoctor({ json: true, home: HOME, mcp: quiet.mcp, queue: quiet.queue, laya: quiet.laya, rea: quiet.rea, layaAb: ab, mode: "local" });
    const printed = JSON.parse(lines.join("\n"));
    assert.equal(printed.laya_ab.agreement, 0.75);
    assert.equal(report.laya_ab.agreement, 0.75);
    // Opt-out: with HARNESS_NO_LAYA_AB=1 and no override, doctor must not probe
    // the real model — it reports "disabled" instead of a faked agreement.
    delete process.env.HARNESS_NO_LAYA_AB;
    process.env.HARNESS_NO_LAYA_AB = "1";
    lines.length = 0;
    const disabled = await runDoctor({ json: true, home: HOME, mcp: quiet.mcp, queue: quiet.queue, laya: quiet.laya, rea: quiet.rea, mode: "local" });
    assert.equal(disabled.laya_ab.probed, false);
    assert.match(disabled.laya_ab.note, /disabled/);
    assert.equal(disabled.laya_ab.agreement, null);
  } finally {
    delete process.env.HARNESS_NO_LAYA_AB;
    console.log = origLog;
  }
});

test("LA4 live A/B: real-vs-stand-in on the recorded session — skipped unless the SDK is installed", {
  skip: !hasSdk && "z-ai SDK not installed — real-model arm cannot run",
}, async () => {
  const { runAb } = await import("../harness/core/laya-ab.mjs");
  // SDK present is necessary but not sufficient: the real server (:8766) and a
  // stand-in gateway (:8767) must actually be serving. When they are not, the
  // honest shape is compared=0 / agreement=null with a note — never a faked run.
  const up = async (port) => {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) }); return r.ok; } catch { return false; }
  };
  const bothUp = (await up(8766)) && (await up(8767));
  const ab = await runAb({ timeoutMs: bothUp ? 8000 : 1500, deadlineMs: bothUp ? 40000 : 5000 });
  if (!bothUp) {
    assert.equal(ab.compared, 0);
    assert.equal(ab.agreement, null);
    assert.ok(ab.note, "honest note about what is unavailable");
    return;
  }
  assert.ok(ab.agreement === null || (ab.agreement >= 0 && ab.agreement <= 1), `agreement: ${ab.agreement}`);
  assert.equal(ab.compared + ab.skipped.length, ab.questions);
});
