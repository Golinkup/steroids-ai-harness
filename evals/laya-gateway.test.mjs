// laya-gateway.test.mjs — the local stand-in backends for Laya's wire contracts.
// Protocol tests always run (no SDK needed). Real-model tests are skipped, not
// faked, when the z-ai SDK is missing (e.g. CI) — matching the repo rule that an
// unverifiable thing is skipped, never pretended to pass.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
const { normalizeVegaAnswer } = await import("../harness/core/laya-core.mjs");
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
  assert.equal(j.sdk, hasSdk);
  assert.match(j.note, /~/); // points at the real model location
});

test("protocol: bad JSON → 400, unknown route → 404, missing questions → 400", async () => {
  assert.equal((await post("/v1/systemone", "not json")).status, 400);
  assert.equal((await post("/v1/nope", {})).status, 404);
  assert.equal((await post("/v1/systemone", { state: { new_message: { text: "x" } } })).status, 400);
});

test("no-SDK mode: both endpoints return a structured 503 so the harness falls back", async () => {
  process.env.LAYA_GATEWAY_NO_SDK = "1";
  try {
    const v = await post("/v1/chat/completions", { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
    assert.equal(v.status, 503);
    assert.equal(v.json.error.type, "sdk_missing");
    const s = await post("/v1/systemone", { state: { new_message: { text: "x" } }, questions: { next: { type: "choice", instructions: "pick", criteria: { A: "a", B: "b" } } } });
    assert.equal(s.status, 503);
    assert.match(s.json.error.message, /fall back/);
  } finally { delete process.env.LAYA_GATEWAY_NO_SDK; }
});

// ── LA5 confidence honesty: per-choice scores for ALL options (hermetic) ──

test("systemone parse: model ranks EVERY option; winner is argmax, all scores kept", () => {
  const letters = ["A", "B", "C", "D"];
  const ans = GATEWAY.parseSystemoneReply(
    '{"scores":{"A":0.15,"B":0.55,"C":0.25,"D":0.05},"choice":"B","confidence":0.55}',
    letters,
  );
  assert.equal(ans.error, undefined);
  assert.deepEqual(Object.keys(ans.scores).sort(), letters);
  assert.equal(ans.scores.A, 0.15);
  assert.equal(ans.scores.B, 0.55);
  assert.equal(ans.scores.C, 0.25);
  assert.equal(ans.scores.D, 0.05);
  assert.equal(ans.choice, "B");
  assert.equal(ans.answer_confidence, 0.55);
  assert.equal(ans.confidence_source, "model-self-report");
  assert.equal(ans.scores_source, "model-ranked-all-options");
  assert.ok(Math.abs(ans.probabilities.A - 0.15) < 1e-9, "probabilities derived from all scores");
  assert.ok(Math.abs(ans.probabilities.B - 0.55) < 1e-9);
});

test("systemone parse: missing option scores are filled (0), ties use declared choice, 0-100 scale tolerated", () => {
  const partial = GATEWAY.parseSystemoneReply('{"scores":{"A":0.8},"choice":"A"}', ["A", "B", "C", "D"]);
  assert.equal(partial.choice, "A");
  assert.deepEqual(partial.scores, { A: 0.8, B: 0, C: 0, D: 0 });
  assert.equal(partial.answer_confidence, 0.8);

  const tie = GATEWAY.parseSystemoneReply(
    '{"scores":{"A":0.5,"B":0.5,"C":0.1,"D":0.1},"choice":"B"}',
    ["A", "B", "C", "D"],
  );
  assert.equal(tie.choice, "B", "declared choice breaks an exact score tie");

  const percent = GATEWAY.parseSystemoneReply(
    '{"scores":{"A":20,"B":70,"C":5,"D":5},"choice":"B"}',
    ["A", "B", "C", "D"],
  );
  assert.equal(percent.choice, "B");
  assert.equal(percent.scores.B, 0.7);
  assert.equal(percent.answer_confidence, 0.7);
});

test("systemone parse: legacy winner-only reply stays backward compatible; garbage is an error", () => {
  const legacy = GATEWAY.parseSystemoneReply('{"choice":"B","confidence":0.65}', ["A", "B", "C", "D"]);
  assert.equal(legacy.choice, "B");
  assert.equal(legacy.answer_confidence, 0.65);
  assert.equal(legacy.scores_source, "model-self-report-single");
  assert.deepEqual(legacy.scores, { A: 0, B: 0.65, C: 0, D: 0 });
  assert.equal(legacy.confidence_source, "model-self-report");

  assert.match(GATEWAY.parseSystemoneReply("not json", ["A", "B"]).error, /unparseable/);
  assert.match(GATEWAY.parseSystemoneReply('{"choice":"Z","confidence":0.9}', ["A", "B"]).error, /unparseable/);
  assert.match(GATEWAY.parseSystemoneReply('{"scores":{}}', ["A", "B"]).error, /unparseable/);
});

test("systemone wire (injected client): returns scores + probabilities for all options, preserves old fields", async () => {
  const seen = [];
  const stub = {
    chat: {
      completions: {
        create: async (req) => {
          seen.push(req);
          return { choices: [{ message: { content: '{"scores":{"A":0.1,"B":0.2,"C":0.8,"D":0.3},"choice":"C","confidence":0.8}' } }] };
        },
      },
    },
  };
  const { server: gw, port: gwPort } = await GATEWAY.startGateway({ port: 0, sdkClient: stub });
  try {
    const r = await fetch(`http://127.0.0.1:${gwPort}/v1/systemone`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        state: { new_message: { text: "evidence shows command C succeeded" } },
        questions: {
          next: {
            type: "choice",
            instructions: "Choose the best next action for this agent.",
            criteria: { A: "a", B: "b", C: "c", D: "d" },
          },
        },
      }),
    });
    assert.equal(r.status, 200);
    const data = await r.json();
    const ans = data.answers.next;
    assert.equal(ans.choice, "C");
    assert.deepEqual(Object.keys(ans.scores).sort(), ["A", "B", "C", "D"]);
    assert.equal(ans.scores.C, 0.8);
    assert.equal(ans.answer_confidence, 0.8);
    assert.equal(ans.confidence_source, "model-self-report");
    assert.equal(ans.scores_source, "model-ranked-all-options");
    assert.ok(ans.probabilities.C > ans.probabilities.B);
    assert.ok(ans.probabilities.B > ans.probabilities.A);
    // laya-core's normalizer keeps the new scores fields for callers/AB.
    const verdict = normalizeVegaAnswer(ans, data);
    assert.equal(verdict.choice, "C");
    assert.equal(verdict.scores.C, 0.8);
    assert.equal(verdict.scoresSource, "model-ranked-all-options");
    // Prompt asks the model to rank all options, not only the winner.
    const prompt = seen[0].messages[1].content;
    assert.match(prompt, /"scores"/);
    for (const l of ["A", "B", "C", "D"]) assert.match(prompt, new RegExp(`"${l}":`));
  } finally {
    await new Promise((resolve, reject) => gw.close((err) => (err ? reject(err) : resolve())));
  }
});

test("systemone wire (injected client): legacy {choice,confidence} model reply still returns all scores", async () => {
  const stub = {
    chat: {
      completions: {
        create: async () => ({ choices: [{ message: { content: '{"choice":"A","confidence":0.7}' } }] }),
      },
    },
  };
  const { server: gw, port: gwPort } = await GATEWAY.startGateway({ port: 0, sdkClient: stub });
  try {
    const r = await fetch(`http://127.0.0.1:${gwPort}/v1/systemone`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        state: { new_message: { text: "x" } },
        questions: { next: { type: "choice", instructions: "pick", criteria: { A: "a", B: "b" } } },
      }),
    });
    const data = await r.json();
    const ans = data.answers.next;
    assert.equal(ans.choice, "A");
    assert.equal(ans.answer_confidence, 0.7);
    assert.deepEqual(Object.keys(ans.scores).sort(), ["A", "B"]);
    assert.equal(ans.scores.A, 0.7);
    assert.equal(ans.scores.B, 0);
    assert.equal(ans.scores_source, "model-self-report-single");
  } finally {
    await new Promise((resolve, reject) => gw.close((err) => (err ? reject(err) : resolve())));
  }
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

test("systemone endpoint: a valid choice from the option letters, self-reported confidence, all-option scores", { skip }, async () => {
  const r = await post("/v1/systemone", {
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
  assert.ok(ans.scores && typeof ans.scores === "object", "per-choice scores present");
  for (const l of ["A", "B"]) assert.ok(typeof ans.scores[l] === "number", `score ${l} present`);
  assert.equal(ans.scores_source, "model-ranked-all-options");
  assert.match(r.json.model, /standin/);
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
