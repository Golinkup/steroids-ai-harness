// vega-only.test.mjs — executes the Vega-only pins for decisions/rating/advice.
//
// Static pins: every in-scope request body names model:'vega'; health probes
// check loaded includes "vega"; the stand-in gateway stays on 8767 and refuses
// 8766. Executed pins: real laya-rate + real advisor plugin + real gateway +
// doctor probe against hermetic local HTTP fixtures (no real model called):
//   - classic-only / missing-loaded / stand-in health fails closed (exit 1,
//     clear error, ZERO decision POSTs, no router-fallback row);
//   - loaded:["vega"] health succeeds and the recorded request has model:'vega';
//   - stand-in refuses :8766, requires model:'vega', labels itself non-Vega;
//   - doctor probe never reports classic/stand-in as Vega;
//   - advisor plugin gates health before asking, then injects VEGA labels.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function startFixture({ health, healthStatus = 200 } = {}) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(healthStatus, { "content-type": typeof health === "string" ? "text/plain" : "application/json" });
        res.end(typeof health === "string" ? health : JSON.stringify(health));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/systemone") {
        let raw = "";
        req.on("data", (c) => { raw += c; });
        req.on("end", () => {
          let body = {};
          try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
          requests.push(body);
          const qname = Object.keys(body.questions || {})[0] || "next";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            model: "vega",
            answers: {
              [qname]: {
                choice: "A",
                probabilities: { A: 0.95, B: 0.05 },
                answer_confidence: 0.95,
                confidence: 0.95,
                route: "auto",
                abstain: false,
                unbound: false,
                prediction_set: ["A"],
              },
            },
          }));
        });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
    });
    server.listen(0, "127.0.0.1", () => resolve({
      server,
      port: server.address().port,
      requests,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

function runLayaRate(port, args = ["--task", "vega-only-test", "--passed", "1", "--total", "1", "--json"]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vega-only-rate-"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, "laya-rate.mjs"), ...args], {
      cwd: ROOT,
      env: { ...process.env, HOME: home, LOCAL_JEV_PORT: String(port) },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => {
      fs.rmSync(home, { recursive: true, force: true });
      resolve({ code, stdout, stderr });
    });
  });
}

// ── static pins: explicit model:'vega' on every decision request ──────────
test("static: every decision request names model:'vega' explicitly", () => {
  for (const file of ["laya-rate.mjs", "harness/plugins/laya-advisor.js", "plugins/opencode/laya-advisor.js"]) {
    const src = read(file);
    assert.match(src, /model:\s*['"]vega['"]/, `${file} must send model:'vega'`);
    assert.match(src, /\/v1\/systemone/, `${file} must target /v1/systemone`);
    // No stray systemone fetch body without an engine pin: every occurrence of
    // the endpoint request carries model within the same fetch block.
    const fetchBlocks = src.split(/fetch\s*\(/).slice(1);
    // Decision fetches target the systemone endpoint either inline or through
    // a URL/ENDPOINT constant (laya-rate uses `fetch(URL, …)`).
    const systemoneBlocks = fetchBlocks.filter((b) => b.includes("/v1/systemone") || b.includes("ENDPOINT") || /^\s*URL\b/.test(b));
    assert.ok(systemoneBlocks.length >= 1, `${file} has a decision fetch`);
    for (const block of systemoneBlocks) assert.match(block, /model:\s*['"]vega['"]/, `${file} systemone fetch must name model:'vega'`);
  }
});

test("static: health probes require loaded includes vega and reject stand-in", () => {
  for (const file of ["laya-rate.mjs", "harness/plugins/laya-advisor.js", "plugins/opencode/laya-advisor.js", "harness/doctor.mjs"]) {
    const src = read(file);
    assert.match(src, /loaded/, `${file} must inspect /health loaded`);
    assert.match(src, /vega/i, `${file} must require vega`);
    assert.match(src, /standin/, `${file} must reject stand-in health`);
    assert.match(src, /laya-local-gateway|stand-in/i, `${file} must name stand-in rejection`);
  }
  const rate = read("laya-rate.mjs");
  assert.match(rate, /e\?\.code === VEGA_GATE\) throw e/, "health-gate errors must not be swallowed into fallback");
  assert.doesNotMatch(rate, /\|\s*Laya\s+\$\{/, "CLI decision label must say Vega");
  assert.match(rate, /\|\s*Vega\s+\$\{/, "CLI decision label says Vega");
  for (const file of ["harness/plugins/laya-advisor.js", "plugins/opencode/laya-advisor.js"]) {
    const src = read(file);
    assert.doesNotMatch(src, /LAYA ADVISORY|LAYA SKILL ROUTE|'LAYA:/, `${file} user-facing labels must say Vega`);
    assert.match(src, /VEGA ADVISORY/);
    assert.match(src, /VEGA SKILL ROUTE/);
  }
  const gateway = read("laya-local-gateway.mjs");
  assert.match(gateway, /DEFAULT_PORT\s*=\s*8767/);
  assert.match(gateway, /VEGA_PORT\s*=\s*8766/);
  assert.match(gateway, /vega_required/);
  assert.match(gateway, /vega:\s*false/);
  const server = read("laya-server.mjs");
  assert.match(server, /LAYA_VEGA_DEFAULT: process\.env\.LAYA_VEGA_DEFAULT \|\| '1'/, "server defaults to Vega routing");
  assert.match(server, /loaded\?\.some\(/, "server health probe checks loaded models");
});

// ── executed pin: stand-in gateway never masquerades as Vega on :8766 ────
test("executed gateway: default 8767, refuses 8766, health says not Vega, requires model:'vega'", async () => {
  const GATEWAY = await import("../laya-local-gateway.mjs");
  assert.equal(GATEWAY.DEFAULT_PORT, 8767);
  assert.equal(GATEWAY.VEGA_PORT, 8766);
  await assert.rejects(() => GATEWAY.startGateway({ port: 8766 }), /8766.*Vega|reserved for the real Vega/);

  const prev = process.env.LAYA_GATEWAY_NO_SDK;
  process.env.LAYA_GATEWAY_NO_SDK = "1";
  const { server, port } = await GATEWAY.startGateway({ port: 0 });
  try {
    const h = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.standin, true);
    assert.equal(h.vega, false);
    assert.doesNotMatch(JSON.stringify(h), /loaded.*vega/i);

    const post = async (body) => {
      const r = await fetch(`http://127.0.0.1:${port}/v1/systemone`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };
    const noModel = await post({
      state: { new_message: { text: "x" } },
      questions: { next: { type: "choice", instructions: "pick", criteria: { A: "a", B: "b" } } },
    });
    assert.equal(noModel.status, 400);
    assert.equal(noModel.json.error.type, "vega_required");

    const withModel = await post({
      model: "vega",
      state: { new_message: { text: "x" } },
      questions: { next: { type: "choice", instructions: "pick", criteria: { A: "a", B: "b" } } },
    });
    assert.equal(withModel.status, 503);
    assert.equal(withModel.json.error.type, "sdk_missing");
  } finally {
    server.close();
    if (prev === undefined) delete process.env.LAYA_GATEWAY_NO_SDK;
    else process.env.LAYA_GATEWAY_NO_SDK = prev;
  }
});

// ── executed pin: laya-rate fails closed on non-Vega health ───────────────
test("executed laya-rate: classic-only / missing-loaded / stand-in health fails closed with clear error and zero POSTs", async () => {
  const cases = [
    { name: "classic-only", health: { status: "ok", loaded: ["english"] }, match: /without Vega|classic/i },
    { name: "missing-loaded", health: { status: "ok" }, match: /does not report loaded/i },
    { name: "stand-in", health: { ok: true, service: "laya-local-gateway", standin: true, vega: false, note: "NOT Vega" }, match: /stand-in.*not Vega/i },
  ];
  for (const c of cases) {
    const fx = await startFixture({ health: c.health });
    try {
      const r = await runLayaRate(fx.port);
      assert.equal(r.code, 1, `${c.name}: must exit 1, stderr=${r.stderr}`);
      assert.match(r.stderr, /Vega gate failed:/, `${c.name}: clear gate error`);
      assert.match(r.stderr, c.match, `${c.name}: names the reason`);
      assert.equal(r.stdout.trim(), "", `${c.name}: no decision output`);
      assert.equal(fx.requests.length, 0, `${c.name}: no decision POST may be sent`);
    } finally { await fx.close(); }
  }
});

test("executed laya-rate: loaded:['vega'] succeeds and sends model:'vega'", async () => {
  const fx = await startFixture({ health: { status: "ok", loaded: ["vega"] } });
  try {
    const r = await runLayaRate(fx.port);
    assert.ok([0, 2].includes(r.code), `expected rated exit 0/2, got ${r.code}: ${r.stderr}`);
    assert.equal(fx.requests.length, 1, "one decision request");
    assert.equal(fx.requests[0].model, "vega", "request must pin model:'vega'");
    assert.ok(fx.requests[0].questions?.next?.instructions, "request carries instructions");
    const out = JSON.parse(r.stdout.trim());
    assert.equal(out.layaChoice, "A");
    assert.equal(out.source, "vega-router+deterministic-evidence");
    assert.doesNotMatch(r.stderr, /Vega gate failed/);
  } finally { await fx.close(); }
});

// ── executed pin: doctor probe never calls classic/stand-in Vega ──────────
test("executed doctor probe: requires loaded vega, rejects classic and stand-in", async () => {
  const { probeLaya, buildDoctorReport, CORE_FILES } = await import("../harness/doctor.mjs");
  const vega = await startFixture({ health: { status: "ok", loaded: ["vega"] } });
  const classic = await startFixture({ health: { status: "ok", loaded: ["english"] } });
  const standin = await startFixture({ health: { ok: true, service: "laya-local-gateway", standin: true, vega: false } });
  try {
    const v = await probeLaya(`http://127.0.0.1:${vega.port}/`);
    assert.equal(v.ok, true);
    assert.equal(v.model, "vega");
    assert.deepEqual(v.loaded, ["vega"]);

    const c = await probeLaya(`http://127.0.0.1:${classic.port}/`);
    assert.equal(c.ok, false);
    assert.match(c.error, /classic encoders only.*Vega required/i);

    const s = await probeLaya(`http://127.0.0.1:${standin.port}/`);
    assert.equal(s.ok, false);
    assert.match(s.error, /stand-in.*not Vega/i);

    const files = Object.fromEntries(CORE_FILES.map((f) => [f, true]));
    const base = {
      nodeVersion: "v22.0.0", files,
      mcp: { ok: true, tools: ["steroids_memory_propose", "steroids_memory_record"] },
      gate: { stale: false, text: "ok", score: 100, threshold: 90, complete: true },
      queue: { missing: false, queue15: { status: "proposed", pinned: false }, activePinned: 0 },
      rea: { ok: false }, mode: "local",
    };
    const bad = buildDoctorReport({ ...base, laya: c });
    const layaCheck = bad.checks.find((ch) => ch.name === "laya");
    assert.equal(layaCheck.status, "warn");
    assert.match(layaCheck.detail, /not Vega/i);
    const good = buildDoctorReport({ ...base, laya: v });
    assert.equal(good.checks.find((ch) => ch.name === "laya").status, "pass");
    assert.match(good.checks.find((ch) => ch.name === "laya").detail, /Vega reachable/);
  } finally {
    await Promise.all([vega.close(), classic.close(), standin.close()]);
  }
});

// ── executed pin: advisor plugin health gate + labels + model:'vega' ─────
function mockCtx() {
  const hooks = {};
  return {
    hooks,
    ctx: {
      session: { hook: async (name, fn) => { hooks[name] = fn; } },
      event: { subscribe: async function* () { /* no idle events in test */ } },
    },
  };
}

test("executed advisor plugin: non-Vega health fails closed before asking, log + context say Vega", async () => {
  const fx = await startFixture({ health: { status: "ok", loaded: ["english"] } });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vega-only-plugin-"));
  const oldHome = process.env.HOME;
  const oldPort = process.env.LOCAL_JEV_PORT;
  process.env.HOME = home;
  process.env.LOCAL_JEV_PORT = String(fx.port);
  try {
    const plugin = (await import(`${pathToFileURL(path.join(ROOT, "harness/plugins/laya-advisor.js")).href}?case=classic`)).default;
    const { ctx, hooks } = mockCtx();
    const cleanup = await plugin.setup(ctx);
    try {
      await hooks.prompt({ prompt: { text: "rate the task" }, sessionID: "ses_vega_classic" });
      assert.equal(fx.requests.length, 0, "classic-only server must get zero decision POSTs");
      const lines = fs.readFileSync(path.join(home, ".laya-checkins.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const err = lines.find((l) => l.kind === "advisor-error");
      assert.ok(err, "advisor-error logged");
      assert.match(err.message, /Vega gate failed:.*without Vega/i);
      const row = lines.find((l) => l.kind === "auto-before");
      assert.match(row.picked, /Vega gate failed — step unchecked/);
      assert.equal(row.timedOut, true);
      const event = { sessionID: "ses_vega_classic", system: [] };
      await hooks.context(event);
      assert.equal(event.system.length, 1);
      assert.match(event.system[0].text, /^VEGA: unavailable this step — UNCHECKED/);
    } finally { cleanup(); }
  } finally {
    await fx.close();
    process.env.HOME = oldHome;
    if (oldPort === undefined) delete process.env.LOCAL_JEV_PORT; else process.env.LOCAL_JEV_PORT = oldPort;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("executed advisor plugin: loaded vega sends model:'vega' and injects VEGA ADVISORY", async () => {
  const fx = await startFixture({ health: { status: "ok", loaded: ["vega"] } });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vega-only-plugin-ok-"));
  const oldHome = process.env.HOME;
  const oldPort = process.env.LOCAL_JEV_PORT;
  process.env.HOME = home;
  process.env.LOCAL_JEV_PORT = String(fx.port);
  try {
    const plugin = (await import(`${pathToFileURL(path.join(ROOT, "harness/plugins/laya-advisor.js")).href}?case=vega`)).default;
    const { ctx, hooks } = mockCtx();
    const cleanup = await plugin.setup(ctx);
    try {
      await hooks.prompt({ prompt: { text: "rate the task" }, sessionID: "ses_vega_ok" });
      assert.ok(fx.requests.length >= 1, "asked Vega");
      for (const body of fx.requests) assert.equal(body.model, "vega", "every advisor request pins model:'vega'");
      const event = { sessionID: "ses_vega_ok", system: [] };
      await hooks.context(event);
      assert.equal(event.system.length, 1);
      assert.match(event.system[0].text, /^VEGA ADVISORY/);
      assert.doesNotMatch(event.system[0].text, /LAYA ADVISORY|LAYA SKILL ROUTE/);
    } finally { cleanup(); }
  } finally {
    await fx.close();
    process.env.HOME = oldHome;
    if (oldPort === undefined) delete process.env.LOCAL_JEV_PORT; else process.env.LOCAL_JEV_PORT = oldPort;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
