#!/usr/bin/env node
// laya-local-gateway.mjs — local backend for Laya's two wire contracts, where the
// real upstream model is not installed.
//
// NOT the real Laya. The real decision model is the upstream checkout in ~/laya
// (python -m laya.serve, started by laya-server.mjs). When ~/laya does not exist —
// e.g. on a machine without the 1.6 GB checkpoint — this gateway serves the SAME
// endpoints backed by the z-ai SDK (GLM), clearly labelled as a stand-in in every
// response (`routing.standin: true`), so nothing downstream can mistake it for
// the real model. The score still comes from executed checks; Laya stays advisory.
//
//   GET  /health                 → { ok, sdk, standin, port }
//   POST /v1/chat/completions    → OpenAI-compatible vision endpoint (z-ai createVision).
//                                  Point vision-core's LAYA_VISION_URL here to get real
//                                  image captions instead of the Pillow structural fallback.
//   POST /v1/systemone           → Jev-compatible choice endpoint (z-ai chat). Backs
//                                  laya-core askLaya/askChoice with real model decisions.
//                                  The model ranks EVERY option letter (A–D) and the
//                                  answer carries per-choice `scores` for all options
//                                  (`scores_source: "model-ranked-all-options"`), not
//                                  just the winner's self-report. `answer_confidence`
//                                  is the winning option's score, `confidence_source`
//                                  stays "model-self-report" (not calibrated logprobs).
//                                  Scores are advisory — executed checks and the gate
//                                  decide done; they are never a gate input.
//
// Zero runtime dependencies. The z-ai SDK is resolved dynamically and is OPTIONAL:
// without it, /health reports sdk:false and every POST returns a structured 503 so
// the harness falls back exactly as designed (Pillow captions, choice-B fallback).
//
// Stand-in must never shadow Vega :8766. Default port is 8767. Only set
// LAYA_GATEWAY_PORT=8766 explicitly if you intend to replace the real server.
//
//   node laya-local-gateway.mjs            # serve on 127.0.0.1:$LAYA_GATEWAY_PORT (8767)
//   npm run laya                           # same, via package.json

import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// Stand-in defaults to 8767, NOT the real Vega/Laya server on :8766
// (first-binder-wins would silently shadow it). Set LAYA_GATEWAY_PORT=8766
// explicitly only if you intend to replace the real server.
const PORT = Number(process.env.LAYA_GATEWAY_PORT || 8767);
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

/** Race a model call against the gateway timeout and always clear the timer. */
async function withTimeout(promise, ms = CALL_TIMEOUT_MS) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("gateway timeout")), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Extract the first balanced JSON object from a model reply (handles nested objects). */
function extractJsonObject(raw) {
  const s = String(raw ?? "");
  for (let start = s.indexOf("{"); start >= 0; start = s.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(s.slice(start, i + 1)); } catch { /* try the next { */ }
          break;
        }
      }
    }
  }
  return null;
}

function matchLetter(key, letters) {
  const k = String(key ?? "").trim();
  if (letters.includes(k)) return k;
  const upper = k.toUpperCase();
  return letters.find((l) => String(l).toUpperCase() === upper) ?? null;
}

function clampUnit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

/**
 * Parse a /v1/systemone model reply into the Jev-shaped answer.
 *
 * LA5 confidence honesty: the prompt asks the model to score EVERY option
 * letter, and the answer returns `scores` for all of them plus normalized
 * `probabilities` derived from those scores. Legacy replies that only carry
 * {choice, confidence} still parse (all other options get score 0) so the
 * wire contract stays backward compatible; their `scores_source` marks them
 * as single-option self-report. A reply with no valid choice is an error.
 */
export function parseSystemoneReply(raw, lettersInput = []) {
  const letters = Array.isArray(lettersInput) ? lettersInput.map(String) : [];
  if (!letters.length) return { error: "no options given" };
  const parsed = extractJsonObject(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: `unparseable model reply: ${String(raw ?? "").slice(0, 120)}` };
  }

  let scoreObj = null;
  for (const field of ["scores", "probabilities"]) {
    const candidate = parsed[field];
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      scoreObj = candidate;
      break;
    }
  }

  const rawScores = {};
  const values = [];
  if (scoreObj) {
    for (const [key, value] of Object.entries(scoreObj)) {
      const letter = matchLetter(key, letters);
      const n = Number(value);
      if (!letter || !Number.isFinite(n) || n < 0) continue;
      rawScores[letter] = n;
      values.push(n);
    }
  }
  // Tolerate a model that answers on the 0..100 scale instead of 0..1.
  const scale = values.length && values.some((v) => v > 1) && values.every((v) => v <= 100) ? 100 : 1;

  const scores = {};
  let provided = 0;
  for (const [letter, value] of Object.entries(rawScores)) {
    scores[letter] = clampUnit(value / scale);
    provided++;
  }

  const declaredChoice = matchLetter(parsed.choice, letters);
  const declaredConfidence = clampUnit(parsed.confidence ?? parsed.answer_confidence);
  let scoresSource;
  if (provided) {
    for (const letter of letters) {
      if (!(letter in scores)) scores[letter] = 0;
    }
    scoresSource = "model-ranked-all-options";
  } else if (declaredChoice) {
    // Backward-compatible fallback for an old-shape reply: rank only the
    // winner the model named and leave the other options explicitly unranked.
    for (const letter of letters) scores[letter] = 0;
    scores[declaredChoice] = declaredConfidence ?? 0.5;
    scoresSource = "model-self-report-single";
  } else {
    return { error: `unparseable model reply: ${String(raw ?? "").slice(0, 120)}` };
  }

  // The highest-scoring option wins; a declared choice breaks exact ties.
  let choice = null;
  let best = -Infinity;
  for (const letter of letters) {
    const value = scores[letter];
    if (value > best) {
      best = value;
      choice = letter;
    } else if (value === best && declaredChoice === letter) {
      choice = letter;
    }
  }
  const confidence = clampUnit(best) ?? 0;
  const total = letters.reduce((sum, l) => sum + scores[l], 0);
  const probabilities = {};
  for (const letter of letters) {
    probabilities[letter] = total > 0 ? scores[letter] / total : 0;
  }
  return {
    choice,
    probabilities,
    answer_confidence: confidence,
    confidence_source: "model-self-report",
    scores,
    scores_source: scoresSource,
  };
}

/** Build the strict decision-router prompt/criteria payload for one question. */
export function systemonePrompt({ instructions, criteria, letters, stateText }) {
  const mapping = `{${letters.map((l) => `"${l}":<0..1>`).join(",")}}`;
  return [
    String(instructions || "Choose the best option."),
    "",
    "Options:",
    ...letters.map((l) => `${l}. ${criteria[l]}`),
    "",
    "Context:",
    stateText || "(none)",
    "",
    `Score EVERY option letter (${letters.join(", ")}) independently from 0 to 1 by how well it fits the evidence.`,
    'Reply with ONLY minified JSON:',
    `{"scores":${mapping},"choice":"<one of ${letters.join("/")}>","confidence":<0..1>}`,
  ].join("\n");
}

/** POST /v1/chat/completions — OpenAI-shaped vision call, answered by z-ai createVision. */
async function handleChatCompletions(req, res, body, clientOverride = null) {
  // Validate the request shape BEFORE the backend check: a bad request is a 400
  // even when no model is installed; only a good request may learn about the 503.
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const text = messages.map((m) => textOf(m.content)).filter(Boolean).join("\n").slice(0, 8000);
  const images = messages.flatMap((m) => imagesOf(m.content)).slice(0, 4);
  if (!text && !images.length) return send(res, 400, { error: { message: "no text or image in messages", type: "bad_request" } });

  const client = clientOverride ?? await sdk();
  if (!client) return send(res, 503, { error: { message: "no z-ai SDK on this machine — install it or point LAYA_VISION_URL elsewhere; the harness will fall back", type: "sdk_missing" } });

  const content = [{ type: "text", text: text || "Describe the attached image in one short factual sentence." },
    ...images.map((url) => ({ type: "image_url", image_url: { url } }))];
  const out = await withTimeout(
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
async function handleSystemone(req, res, body, clientOverride = null) {
  // Shape first (400), backend second (503) — see handleChatCompletions.
  const stateText = String(body?.state?.new_message?.text ?? "").slice(0, 12000);
  const questions = body?.questions && typeof body.questions === "object" ? body.questions : {};
  if (!Object.keys(questions).length) return send(res, 400, { error: { message: "no questions in request", type: "bad_request" } });

  const client = clientOverride ?? await sdk();
  if (!client) return send(res, 503, { error: { message: "no z-ai SDK on this machine — run laya-server.mjs with ~/laya for the real model, or install the SDK; the harness will fall back", type: "sdk_missing" } });

  const answers = {};
  for (const [name, q] of Object.entries(questions)) {
    const criteria = q?.criteria && typeof q.criteria === "object" ? q.criteria : {};
    const letters = Object.keys(criteria);
    if (!letters.length) { answers[name] = { choice: null, probabilities: {}, answer_confidence: 0, error: "no options given" }; continue; }
    const prompt = systemonePrompt({ instructions: q.instructions, criteria, letters, stateText });
    try {
      const out = await withTimeout(
        client.chat.completions.create({
          messages: [
            { role: "assistant", content: 'You are a strict decision router. Rank EVERY option independently. Output ONLY minified JSON {"scores":{"A":<0..1>,...},"choice":"X","confidence":<0..1>} where "scores" contains every option letter — X must be exactly one of the given option letters, nothing else.' },
            { role: "user", content: prompt },
          ],
          thinking: { type: "disabled" },
        }),
      );
      const raw = String(out?.choices?.[0]?.message?.content ?? "");
      const parsed = parseSystemoneReply(raw, letters);
      answers[name] = parsed.error
        ? { choice: null, probabilities: {}, answer_confidence: 0, error: parsed.error }
        : parsed;
    } catch (e) {
      answers[name] = { choice: null, probabilities: {}, answer_confidence: 0, error: String(e.message || e) };
    }
  }
  return send(res, 200, {
    model: "glm-standin (laya-local-gateway; NOT the upstream Laya model)",
    routing: { provider: "z-ai", standin: true },
    answers,
  });
}

export function startGateway({ port = PORT, host = HOST, sdkClient = null } = {}) {
  // `sdkClient` is a test seam: an injected z-ai-shaped client exercises the
  // full wire contract hermetically (no real model, no network); production
  // callers leave it null and take the optional-SDK path below.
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
        sdk: sdkClient ? true : Boolean(await sdk()),
        standin: true,
        note: "stand-in backends for Laya's wire contracts; the real model is ~/laya via laya-server.mjs",
      });
    }
    let body = {};
    if (raw.trim()) { try { body = JSON.parse(raw); } catch { return send(res, 400, { error: { message: "invalid JSON body", type: "bad_request" } }); } }
    try {
      if (req.method === "POST" && req.url === "/v1/chat/completions") return await handleChatCompletions(req, res, body, sdkClient);
      if (req.method === "POST" && req.url === "/v1/systemone") return await handleSystemone(req, res, body, sdkClient);
      return send(res, 404, { error: { message: `no route ${req.method} ${req.url}`, type: "not_found" } });
    } catch (e) {
      return send(res, 500, { error: { message: String(e.message || e).slice(0, 200), type: "internal" } });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve({ server, port: server.address().port });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const hasSdk = Boolean(await resolveSdk());
    const { port } = await startGateway();
    console.log(`[laya-gateway] stand-in backends on http://${HOST}:${port} — NOT the upstream Laya model`);
    console.log(`[laya-gateway] z-ai SDK: ${hasSdk ? "found" : "MISSING — endpoints will 503 and the harness falls back"}`);
    console.log(`[laya-gateway] vision:  export LAYA_VISION_URL=http://127.0.0.1:${port}/v1/chat/completions`);
    console.log(`[laya-gateway] choices: laya-core finds it automatically on port ${port}`);
    console.log("[laya-gateway] the real model, when ~/laya is installed, is served by laya-server.mjs instead");
  } catch (e) {
    console.error(`[laya-gateway] could not bind: ${e.message} — if the real Laya (~/laya) owns the port, that one is in charge.`);
    process.exit(0);
  }
}
