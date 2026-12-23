// toolkit-cli.test.mjs — the 13 zero-dependency toolkit modules are reachable
// from the CLI (rag / model / executors / tripwires / protocol / eval metrics)
// and from the MCP server's command list. Fixtures are synthetic and hermetic.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN = path.join(ROOT, "harness", "run.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "toolkit-cli-"));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ } });

const run = (args, env = {}) => spawnSync(process.execPath, [RUN, ...args], {
  encoding: "utf8",
  timeout: 30000,
  env: { ...process.env, ...env },
});
const json = (r) => JSON.parse(r.stdout);

function writeExecutable(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

// --- tiny synthetic model files -------------------------------------------

function ggufFile() {
  const key = Buffer.from("general.name", "utf8");
  const val = Buffer.from("tiny-model", "utf8");
  const klen = Buffer.alloc(8); klen.writeBigUInt64LE(BigInt(key.length));
  const vlen = Buffer.alloc(8); vlen.writeBigUInt64LE(BigInt(val.length));
  const header = Buffer.alloc(8);
  header.writeUInt32LE(0x46554747, 0);
  header.writeUInt32LE(3, 4);
  const counts = Buffer.alloc(16); // tensorCount=0, kvCount=1
  counts.writeBigUInt64LE(0n, 0);
  counts.writeBigUInt64LE(1n, 8);
  const file = path.join(TMP, "tiny.gguf");
  fs.writeFileSync(file, Buffer.concat([header, counts, klen, key, Buffer.from([8]), vlen, val]));
  return file;
}

function safetensorsFile() {
  const headerObj = { weight: { dtype: "<F32", shape: [2, 2], data_offsets: [0, 16] } };
  const header = Buffer.from(JSON.stringify(headerObj), "utf8");
  const pad = Buffer.alloc((8 - (header.length % 8)) % 8);
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(header.length));
  const file = path.join(TMP, "tiny.safetensors");
  fs.writeFileSync(file, Buffer.concat([len, header, pad, Buffer.alloc(16, 1)]));
  return file;
}

function tokenizerFile() {
  const file = path.join(TMP, "tokenizer.json");
  fs.writeFileSync(file, JSON.stringify({
    model: { type: "bpe", vocab: { a: 0, b: 1 } },
    merges: ["a b"],
    added_tokens: [{ content: "<pad>", special: true, id: 2 }],
    normalizer: { type: "NFC" },
  }));
  return file;
}

// --- tests ----------------------------------------------------------------

test("help lists the toolkit commands and docs/toolkit.md exists", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0, r.stderr);
  for (const cmd of ["rag", "model", "executors", "tripwires", "protocol"]) {
    assert.match(r.stderr, new RegExp(`\\b${cmd}\\b`), `--help missing ${cmd}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, "docs", "toolkit.md")));
});

test("MCP server exposes the toolkit commands as tools", async () => {
  const { tools } = await import("../harness/mcp-server.mjs");
  const names = new Set(tools.map((t) => t.name));
  for (const cmd of ["rag", "model", "executors", "tripwires", "protocol"]) {
    assert.ok(names.has(cmd), `MCP tool missing: ${cmd}`);
  }
});

test("rag: tokenize, bm25, rrf, chunk, rank, maxsim, embed", () => {
  const tok = run(["rag", "tokenize", "--text", "The quick brown foxes"]);
  assert.equal(tok.status, 0, tok.stderr);
  assert.deepEqual(json(tok), ["quick", "brown", "foxes"]);

  const tokNoStop = run(["rag", "tokenize", "--text", "the fox", "--no-stopwords"]);
  assert.equal(tokNoStop.status, 0, tokNoStop.stderr);
  assert.deepEqual(json(tokNoStop), ["the", "fox"]);

  const bm25 = run(["rag", "bm25", "--query", "quick fox",
    "--docs", JSON.stringify([{ id: "a", text: "quick brown fox" }, { id: "b", text: "slow turtle" }])]);
  assert.equal(bm25.status, 0, bm25.stderr);
  const ranked = json(bm25);
  assert.equal(ranked.results[0].id, "a");
  assert.ok(ranked.results[0].score > 0);
  assert.equal(ranked.stats.N, 2);

  const rrf = run(["rag", "rrf", "--rankings", JSON.stringify([["a", "b"], ["b", "c"]])]);
  assert.equal(rrf.status, 0, rrf.stderr);
  assert.equal(json(rrf)[0].id, "b");

  const chunk = run(["rag", "chunk", "--text", "hello world this is a test", "--size", "10", "--overlap", "2"]);
  assert.equal(chunk.status, 0, chunk.stderr);
  assert.ok(json(chunk).count >= 2);

  const rank = run(["rag", "rank", "--items", JSON.stringify([
    { id: "a", score: 1 }, { id: "b", score: 10 }, { id: "c", score: 5 },
  ])]);
  assert.equal(rank.status, 0, rank.stderr);
  assert.deepEqual(json(rank).map((i) => i.id), ["b", "a", "c"]);

  const maxsim = run(["rag", "maxsim", "--query", "[[1,0]]", "--doc", "[[1,0],[0,1]]"]);
  assert.equal(maxsim.status, 0, maxsim.stderr);
  assert.equal(json(maxsim).score, 1);

  const unconfigured = run(["rag", "embed", "status"], { STEROIDS_EMBED_CMD: "" });
  assert.equal(unconfigured.status, 3);
  assert.equal(json(unconfigured).available, false);

  const embedder = writeExecutable(path.join(TMP, "bin"), "fake-embed",
    "#!/bin/sh\ncat >/dev/null\nprintf '{\"vectors\":[[0.1,0.2]]}'\n");
  const embed = run(["rag", "embed", "--text", "hello"], { STEROIDS_EMBED_CMD: embedder });
  assert.equal(embed.status, 0, embed.stderr);
  assert.deepEqual(json(embed).vectors, [[0.1, 0.2]]);
  const embedStatus = run(["rag", "embed", "status"], { STEROIDS_EMBED_CMD: embedder });
  assert.equal(embedStatus.status, 0);
  assert.equal(json(embedStatus).available, true);
});

test("model: gguf, safetensors and tokenizer inspect real files and fail honestly", () => {
  const gguf = run(["model", "gguf", ggufFile()]);
  assert.equal(gguf.status, 0, gguf.stderr);
  const g = json(gguf);
  assert.equal(g.general.name, "tiny-model");
  assert.equal(g.counts.parsedTensors, 0);

  const full = run(["model", "gguf", ggufFile(), "--full"]);
  assert.equal(full.status, 0, full.stderr);
  assert.equal(json(full).magic, "GGUF");

  const safe = run(["model", "safetensors", safetensorsFile()]);
  assert.equal(safe.status, 0, safe.stderr);
  const s = json(safe);
  assert.equal(s.tensorCount, 1);
  assert.equal(s.dtypeHistogram["<F32"], 1);
  assert.equal(s.totalElements, 4);

  const tok = run(["model", "tokenizer", tokenizerFile(), "--tokens", "2"]);
  assert.equal(tok.status, 0, tok.stderr);
  const t = json(tok);
  assert.equal(t.modelType, "bpe");
  assert.equal(t.vocabSize, 2);
  assert.equal(t.mergesCount, 1);
  assert.equal(t.vocabTokens.length, 2);

  const bad = run(["model", "gguf", tokenizerFile()]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /model gguf:/);
});

test("executors: list, names, check and build", () => {
  const names = run(["executors", "names"]);
  assert.equal(names.status, 0, names.stderr);
  assert.ok(json(names).includes("opencode"));

  const list = run(["executors", "list"]);
  assert.equal(list.status, 0, list.stderr);
  assert.ok(json(list).every((e) => typeof e.available === "boolean"));

  const rejected = run(["executors", "check", "claude"]);
  assert.equal(rejected.status, 1);
  assert.equal(json(rejected).kind, "REJECTED");

  const unknown = run(["executors", "check", "not-a-real-executor"]);
  assert.equal(unknown.status, 64);

  const fakeBin = path.join(TMP, "exec-bin");
  writeExecutable(fakeBin, "opencode", "#!/bin/sh\nexit 0\n");
  const env = { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` };
  const check = run(["executors", "check", "opencode"], env);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(json(check).command, path.join(fakeBin, "opencode"));

  const built = run(["executors", "build", "opencode", "--prompt", "fix bug", "--model", "m1"], env);
  assert.equal(built.status, 0, built.stderr);
  const inv = json(built);
  assert.equal(inv.name, "opencode");
  assert.deepEqual(inv.args.slice(0, 4), ["run", "--model", "m1", "fix bug"]);

  const rejectedBuild = run(["executors", "build", "claude", "--prompt", "x"], env);
  assert.equal(rejectedBuild.status, 1);
  assert.match(rejectedBuild.stderr, /REJECTED/);
});

test("tripwires: list, safe pass, destructive block, action json", () => {
  const list = run(["tripwires", "list"]);
  assert.equal(list.status, 0, list.stderr);
  assert.ok(json(list).some((r) => r.id === "git-destroy"));

  const safe = run(["tripwires", "check", "--command", "git status"]);
  assert.equal(safe.status, 0, safe.stderr);
  assert.match(safe.stdout, /passed/);

  const blocked = run(["tripwires", "check", "--command", "git reset --hard HEAD~1", "--json"]);
  assert.equal(blocked.status, 1);
  assert.equal(json(blocked).blocked, true);
  assert.equal(json(blocked).tripped[0].id, "git-destroy");

  const tamper = run(["tripwires", "check", "--action", JSON.stringify({ kind: "edit", path: "steroids.contract.json" }), "--json"]);
  assert.equal(tamper.status, 1);
  assert.equal(json(tamper).tripped[0].id, "contract-tamper");
});

test("protocol: OpenAI and Anthropic request builders and SSE parsers", () => {
  const aiReq = run(["protocol", "openai", "request", "--model", "gpt-test",
    "--messages", JSON.stringify([{ role: "user", content: "hi" }]),
    "--max-tokens", "16", "--tools", JSON.stringify([{ name: "echo" }])]);
  assert.equal(aiReq.status, 0, aiReq.stderr);
  assert.equal(json(aiReq).max_tokens, 16);
  assert.equal(json(aiReq).tools[0].type, "function");

  const aiTool = run(["protocol", "openai", "tool", "--tool", JSON.stringify({ name: "t", description: "d" })]);
  assert.equal(aiTool.status, 0, aiTool.stderr);
  assert.equal(json(aiTool).function.name, "t");

  const aiSseText = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n';
  const aiSse = run(["protocol", "openai", "sse", "--text", aiSseText]);
  assert.equal(aiSse.status, 0, aiSse.stderr);
  assert.equal(json(aiSse).length, 2);

  const aiCollect = run(["protocol", "openai", "collect", "--text", aiSseText]);
  assert.equal(aiCollect.status, 0, aiCollect.stderr);
  assert.equal(json(aiCollect).content, "hello");

  const retry = run(["protocol", "openai", "retry", "--headers", '{"retry-after":"2"}', "--attempt", "0"]);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(json(retry).delayMs, 2000);

  const anReq = run(["protocol", "anthropic", "request", "--model", "claude-test",
    "--messages", JSON.stringify([{ role: "user", content: "hi" }]),
    "--system", "be brief", "--max-tokens", "32"]);
  assert.equal(anReq.status, 0, anReq.stderr);
  assert.equal(json(anReq).max_tokens, 32);
  assert.equal(json(anReq).system, "be brief");

  const anTool = run(["protocol", "anthropic", "tool", "--tool", JSON.stringify({ name: "t", input_schema: { type: "object" } })]);
  assert.equal(anTool.status, 0, anTool.stderr);
  assert.equal(json(anTool).name, "t");

  const anSseText = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"c","usage":{"input_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
  ].join("");
  const anSse = run(["protocol", "anthropic", "sse", "--text", anSseText]);
  assert.equal(anSse.status, 0, anSse.stderr);
  assert.equal(json(anSse).id, "m1");
  const anCollect = run(["protocol", "anthropic", "collect", "--text", anSseText]);
  assert.equal(anCollect.status, 0, anCollect.stderr);
  assert.equal(json(anCollect).blocks[0].text, "hi");
  assert.equal(json(anCollect).stopReason, "end_turn");

  const missing = run(["protocol", "openai", "request", "--messages", "[]"]);
  assert.equal(missing.status, 64);
});

test("eval metrics: pass-at-k, bootstrap-ci, text metrics, rubric, faithfulness", () => {
  const p = run(["eval", "metrics", "pass-at-k", "--n", "5", "--c", "2", "--k", "2"]);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(json(p).passAtK, 0.7);

  const ci = run(["eval", "metrics", "bootstrap-ci", "--values", "[1,2,3,4]", "--iterations", "50", "--seed", "1"]);
  assert.equal(ci.status, 0, ci.stderr);
  assert.equal(json(ci).mean, 2.5);

  const norm = run(["eval", "metrics", "normalize", "--text", "Hello,  WORLD!"]);
  assert.equal(norm.status, 0, norm.stderr);
  assert.equal(json(norm).normalized, "hello world");

  const em = run(["eval", "metrics", "exact-match", "--pred", "Hello, world!", "--ref", "hello world"]);
  assert.equal(em.status, 0, em.stderr);
  assert.equal(json(em).exactMatch, true);

  const f1 = run(["eval", "metrics", "token-f1", "--pred", "the cat sat", "--ref", "the cat"]);
  assert.equal(f1.status, 0, f1.stderr);
  assert.equal(json(f1).f1, 0.8);

  const correct = run(["eval", "metrics", "answer-correctness", "--pred", "a b", "--ref", "a b"]);
  assert.equal(correct.status, 0, correct.stderr);
  assert.equal(json(correct).exact, true);

  const rubric = run(["eval", "metrics", "rubric", "--items", JSON.stringify([
    { criterion: "a", score: 0.5, weight: 1 },
    { criterion: "b", score: 1, weight: 3 },
  ])]);
  assert.equal(rubric.status, 0, rubric.stderr);
  assert.equal(json(rubric).score, 0.875);

  const faith = run(["eval", "metrics", "faithfulness", "--answer", "The sky is blue.", "--context", "The sky is blue today."]);
  assert.equal(faith.status, 0, faith.stderr);
  assert.equal(json(faith).score, 1);

  const unknown = run(["eval", "metrics", "nope"]);
  assert.equal(unknown.status, 64);
});
