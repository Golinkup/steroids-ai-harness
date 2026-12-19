#!/usr/bin/env node
// laya-local-gateway.mjs — local backend for Laya's two wire contracts, where the
// real upstream Vega model is not installed.
//
// NOT Vega. The real decision model is the upstream checkout in ~/laya
// (python -m laya.serve, started by laya-server.mjs). When ~/laya does not exist —
// e.g. on a machine without the 1.6 GB checkpoint — this gateway serves the SAME
// endpoints backed by the z-ai SDK (GLM), clearly labelled as a stand-in in every
// response (`routing.standin: true`, /health `vega: false`), so nothing downstream
// can mistake it for Vega. The score still comes from executed checks; Vega stays
// advisory. Systemone requests must explicitly ask for `model: "vega"`; defaults
// and classic models are refused.
//
//   GET  /health                 → { ok, sdk, standin, port }
//   POST /v1/chat/completions    → OpenAI-compatible vision endpoint (z-ai createVision).
//                                  Point vision-core's LAYA_VISION_URL here to get real
//                                  image captions instead of the Pillow structural fallback.
//   POST /v1/systemone           → Jev-compatible choice endpoint (z-ai chat). Backs
//                                  laya-core askLaya/askChoice with real model decisions.
//                                  Confidence is the model's self-report, not calibrated
//                                  logprobs — it is returned as `confidence_source`.
//                                  Per LA5, the model is asked to score EVERY option
//                                  (a ranking, not just the winner): `probabilities`
//                                  then covers all letters and `scores_source` says
//                                  whether that came from the model ("model-ranked")
//                                  or was synthesized from the winner alone
//                                  ("winner-only" — winner gets its self-reported
//                                  confidence, the rest 0). Honest labels either way.
//
// Zero runtime dependencies. The z-ai SDK is resolved dynamically and is OPTIONAL:
// without it, /health reports sdk:false and every POST returns a structured 503 so
// the harness falls back exactly as designed (Pillow captions, choice-B fallback).
//
// Stand-in must never shadow or masquerade as Vega on :8766. Default port is
// 8767 and :8766 is refused outright — that port belongs to the real Vega server.
//
//   node laya-local-gateway.mjs            # serve on 127.0.0.1:$LAYA_GATEWAY_PORT (8767)
//   npm run laya                           # same, via package.json

import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// Stand-in defaults to 8767, NOT the real Vega server on :8766
// (first-binder-wins would silently shadow it). :8766 is reserved and refused.
export const DEFAULT_PORT = 8767;
export const VEGA_PORT = 8766;
const PORT = Number(process.env.LAYA_GATEWAY_PORT || DEFAULT_PORT);
const HOST = process.env.LAYA_GATEWAY_HOST || "127.0.0.1";
const MAX_BODY = 16 * 1024 * 1024; // images arrive as base64 data URLs
const CALL_TIMEOUT_MS = Number(process.env.LAYA_GATEWAY_TIMEOUT_MS || 45000);

async function tryResolveFrom(dir) {
  try {
    // A bare require from inside that node_modules resolves the package normally
    // (Node 22+ also require()s ESM entries).
    const req = createRequire(path.join(dir, "resolver.js"));
    const mod = req("z-ai-web-dev-sdk");
    return mod?.default ?? mod;
  } catch { /* CJS resolve failed — try a direct ESM import below */ }
  try {
    const pkgDir = path.join(dir, "z-ai-web-dev-sdk");
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    const entry = typeof pkg.exports === "string" ? pkg.exports : (pkg.main || "index.js");
    const mod = await import(pathToFileURL(path.join(pkgDir, entry)).href);
    return mod.default ?? mod;
  } catch { return null; }
}

/** Resolve the optional z-ai SDK (repo / global installs / ZAI_SDK_PATH). Null when absent. */
export async function resolveSdk() {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const zPath = process.env.ZAI_SDK_PATH;
  const candidates = [
    zPath && path.basename(zPath) === "z-ai-web-dev-sdk" ? path.dirname(zPath) : zPath, // direct package dir
    zPath && path.basename(zPath) !== "z-ai-web-dev-sdk" ? zPath : null, // a node_modules dir
    path.join(os.homedir(), ".bun/install/global/node_modules"), // bun -g install
    path.join(os.homedir(), ".npm-global/lib/node_modules"), // npm -g install
    here, // installed inside the repo itself
  ].filter(Boolean);
  for (const dir of candidates) {
    const mod = await tryResolveFrom(dir);
    if (mod) return mod;
  }
  return null;
}

let zai = null;
let sdkChecked = false;
async function sdk() {
  if (process.env.LAYA_GATEWAY_NO_SDK === "1") return null; // test hook: force the fallback path
  if (sdkChecked) return zai;
  sdkChecked = true;
  const mod = await resolveSdk();
  if (!mod) return null;
  try { zai = await mod.create(); } catch { zai = null; }
  return zai;
}

/** Test hook: drop the cached SDK client so a new ZAI_SDK_PATH takes effect. */
export function resetSdkCache() { zai = null; sdkChecked = false; }

const textOf = (content) =>
  Array.isArray(content)
    ? content.filter((p) => p?.type === "text").map((p) => String(p.text || "")).join("\n")
    : String(content ?? "");

const imagesOf = (content) =>
  Array.isArray(content)
    ? content.filter((p) => p?.type === "image_url").map((p) => p.image_url?.url).filter(Boolean).slice(0, 4)
    : [];

function send(res, code, body) {
  const json = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(`${json}\n`);
}

/**
 * Race a backend call against the gateway timeout. The timer is cleared when
 * the call settles — a bare Promise.race leaves a 45s setTimeout behind that
 * keeps the event loop (and any test runner) alive long after the answer.
 */
function withCallTimeout(promise) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error("gateway timeout")), CALL_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** POST /v1/chat/completions — OpenAI-shaped vision call, answered by z-ai createVision. */
async function handleChatCompletions(req, res, body) {
  // Validate the request shape BEFORE the backend check: a bad request is a 400
  // even when no model is installed; only a good request may learn about the 503.
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const text = messages.map((m) => textOf(m.content)).filter(Boolean).join("\n").slice(0, 8000);
  const images = messages.flatMap((m) => imagesOf(m.content)).slice(0, 4);
  if (!text && !images.length) return send(res, 400, { error: { message: "no text or image in messages", type: "bad_request" } });

  const client = await sdk();
  if (!client) return send(res, 503, { error: { message: "no z-ai SDK on this machine — install it or point LAYA_VISION_URL elsewhere; the harness will fall back", type: "sdk_missing" } });

  const content = [{ type: "text", text: text || "Describe the attached image in one short factual sentence." },
    ...images.map((url) => ({ type: "image_url", image_url: { url } }))];
  const out = await withCallTimeout(
    client.chat.completions.createVision({ messages: [{ role: "user", content }], thinking: { type: "disabled" } }),
  );
  const answer = String(out?.choices?.[0]?.message?.content ?? "").trim();
  if (!answer) return send(res, 502, { error: { message: "empty vision response", type: "upstream" } });
  return send(res, 200, {
    id: `gw-${Date.now()}`,
    model: "glm-vision (laya-local-gateway stand-in)",
    choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
    routing: { provider: "z-ai", standin: true },
  });
}

/** POST /v1/systemone — Jev-shaped choice questions, answered by z-ai chat. */
async function handleSystemone(req, res, body) {
  // Shape first (400), backend second (503) — see handleChatCompletions.
  const stateText = String(body?.state?.new_message?.text ?? "").slice(0, 12000);
  const questions = body?.questions && typeof body.questions === "object" ? body.questions : {};
  if (!Object.keys(questions).length) return send(res, 400, { error: { message: "no questions in request", type: "bad_request" } });
  // Vega-only: callers must explicitly name the engine. The stand-in never
  // accepts a missing/default/classic model.
  if (String(body?.model || "").toLowerCase() !== "vega") {
    return send(res, 400, { error: { message: "model must be 'vega' — stand-in refuses default/classic models", type: "vega_required" } });
  }

  const client = await sdk();
  if (!client) return send(res, 503, { error: { message: "no z-ai SDK on this machine — run laya-server.mjs with ~/laya for the real model, or install the SDK; the harness will fall back", type: "sdk_missing" } });

  const answers = {};
  for (const [name, q] of Object.entries(questions)) {
    const criteria = q?.criteria && typeof q.criteria === "object" ? q.criteria : {};
    const letters = Object.keys(criteria);
    if (!letters.length) { answers[name] = { choice: null, probabilities: {}, answer_confidence: 0, error: "no options given" }; continue; }
    const prompt = [
      String(q.instructions || "Choose the best option."),
      "",
      "Options:",
      ...letters.map((l) => `${l}. ${criteria[l]}`),
      "",
      "Context:",
      stateText || "(none)",
      "",
      // LA5: rank ALL options, not just the winner — the model scores every letter.
      `Reply with ONLY minified JSON: {"choice":"<one letter>","confidence":<0..1>,"scores":{"${letters.join('":<0..1>,"')}":<0..1>}} — scores must contain a 0..1 number for EVERY option letter.`,
    ].join("\n");
    try {
      const out = await withCallTimeout(client.chat.completions.create({
        messages: [
          { role: "assistant", content: `You are a strict decision router. Output ONLY minified JSON {"choice":"X","confidence":<0..1>,"scores":{"<letter>":<0..1> for every option}} — X must be exactly one of the given option letters, scores must cover every option letter, nothing else.` },
          { role: "user", content: prompt },
        ],
        thinking: { type: "disabled" },
      }));
      const raw = String(out?.choices?.[0]?.message?.content ?? "");
      // Greedy first→last brace span: the reply now nests a "scores" object,
      // so the old non-greedy \{[^{}]*\} would match the inner object only.
      const m = raw.match(/\{[\s\S]*\}/);
      let parsed = null;
      if (m) { try { parsed = JSON.parse(m[0]); } catch { parsed = null; } }
      const choice = parsed && letters.includes(String(parsed.choice).trim().toUpperCase()) ? String(parsed.choice).trim().toUpperCase() : null;
      const confidence = choice ? Math.min(1, Math.max(0, Number(parsed.confidence) || 0.5)) : 0;
      // LA5: per-choice scores for ALL options. Use the model's ranking when it
      // gave a finite number for every letter; otherwise degrade to the winner's
      // self-report (winner = confidence, rest = 0) and say so in scores_source —
      // never present synthesized scores as if the model ranked them.
      let probabilities = null;
      let scoresSource = "winner-only";
      const rawScores = parsed && typeof parsed.scores === "object" && parsed.scores !== null ? parsed.scores : null;
      if (rawScores) {
        const vals = letters.map((l) => Number(rawScores[l]));
        if (vals.every((v) => Number.isFinite(v))) {
          probabilities = Object.fromEntries(letters.map((l, i) => [l, Math.min(1, Math.max(0, vals[i]))]));
          scoresSource = "model-ranked";
        }
      }
      if (choice) {
        if (!probabilities) probabilities = Object.fromEntries(letters.map((l) => [l, l === choice ? confidence : 0]));
        answers[name] = {
          choice,
          probabilities,
          answer_confidence: confidence,
          confidence_source: "model-self-report",
          scores_source: scoresSource,
          ranking: Object.entries(probabilities).sort((a, b) => b[1] - a[1]).map(([l]) => l),
        };
      } else {
        answers[name] = { choice: null, probabilities: {}, answer_confidence: 0, error: `unparseable model reply: ${raw.slice(0, 120)}` };
      }
    } catch (e) {
      answers[name] = { choice: null, probabilities: {}, answer_confidence: 0, error: String(e.message || e) };
    }
  }
  return send(res, 200, {
    model: "glm-standin (laya-local-gateway; stand-in, NOT Vega)",
    routing: { provider: "z-ai", standin: true, vega: false, requested_model: body.model },
    answers,
  });
}

export function startGateway({ port = PORT, host = HOST } = {}) {
  if (Number(port) === VEGA_PORT) {
    return Promise.reject(new Error(`laya-local-gateway: refusing to bind :${VEGA_PORT} — reserved for the real Vega server; stand-in default is ${DEFAULT_PORT}`));
  }
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) return send(res, 413, { error: { message: "body too large", type: "bad_request" } });
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (req.method === "GET" && req.url === "/health") {
      return send(res, 200, {
        ok: true,
        service: "laya-local-gateway",
        sdk: Boolean(await sdk()),
        standin: true,
        vega: false,
        note: "stand-in backends for Laya's wire contracts — NOT Vega; the real model is ~/laya via laya-server.mjs",
      });
    }
    let body = {};
    if (raw.trim()) { try { body = JSON.parse(raw); } catch { return send(res, 400, { error: { message: "invalid JSON body", type: "bad_request" } }); } }
    try {
      if (req.method === "POST" && req.url === "/v1/chat/completions") return await handleChatCompletions(req, res, body);
      if (req.method === "POST" && req.url === "/v1/systemone") return await handleSystemone(req, res, body);
      return send(res, 404, { error: { message: `no route ${req.method} ${req.url}`, type: "not_found" } });
    } catch (e) {
      return send(res, 500, { error: { message: String(e.message || e).slice(0, 200), type: "internal" } });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const bound = server.address().port;
      if (bound === VEGA_PORT) {
        server.close();
        reject(new Error(`laya-local-gateway: refused to bind :${VEGA_PORT} — reserved for the real Vega server`));
        return;
      }
      resolve({ server, port: bound });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const hasSdk = Boolean(await resolveSdk());
    const { port } = await startGateway();
    console.log(`[laya-gateway] stand-in backends on http://${HOST}:${port} — NOT Vega`);
    console.log(`[laya-gateway] z-ai SDK: ${hasSdk ? "found" : "MISSING — endpoints will 503 and the harness falls back"}`);
    console.log(`[laya-gateway] vision:  export LAYA_VISION_URL=http://127.0.0.1:${port}/v1/chat/completions`);
    console.log(`[laya-gateway] choices: laya-core finds it automatically on port ${port} (model \"vega\" required)`);
    console.log("[laya-gateway] the real Vega model, when ~/laya is installed, is served by laya-server.mjs on :8766");
  } catch (e) {
    console.error(`[laya-gateway] ${e.message}`);
    process.exit(/reserved for the real Vega/.test(e.message) ? 1 : 0);
  }
}
