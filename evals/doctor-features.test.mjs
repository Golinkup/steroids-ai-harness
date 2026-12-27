// doctor-features.test.mjs — hermetic pins for the doctor extensions:
// S1 per-server state, R8 --fix hints, B3 gateway + laya-rate reachability,
// B10 context-hygiene metrics (audit reader + plugin metrics), plus LA4's
// doctor JSON field. No real network/spawns: probes are injected.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildDoctorReport,
  contextHygieneMetrics,
  detectPillow,
  detectZaiSdk,
  doctorFixHints,
  formatDoctorText,
  probeGateway,
  probeLayaRate,
  runDoctor,
  CORE_FILES,
} from "../harness/doctor.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const allFiles = Object.fromEntries(CORE_FILES.map((f) => [f, true]));
const goodMcp = { ok: true, tools: ["steroids_memory_propose", "steroids_memory_record"] };
const freshGate = { stale: false, text: "LOCAL GATE: open", score: 100, threshold: 90, complete: true };
const base = {
  nodeVersion: "v22.0.0",
  files: allFiles,
  mcp: goodMcp,
  gate: freshGate,
  queue: { missing: false, queue15: { status: "proposed", pinned: false }, activePinned: 0 },
  laya: { ok: false },
  rea: { ok: false },
  clm: { available: false, reason: "not probed" },
  mode: "vm",
};

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-doctor-"));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ─── B3: gateway + laya-rate reachability ───────────────────────────────────

test("B3: probeLayaRate reports present, empty, and missing files honestly", () => {
  withTempDir((dir) => {
    const missing = probeLayaRate({ file: path.join(dir, "laya-rate.mjs") });
    assert.equal(missing.probed, true);
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "missing");

    const empty = path.join(dir, "empty.mjs");
    fs.writeFileSync(empty, "");
    const emptyRes = probeLayaRate({ file: empty });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.reason, "empty file");

    const ok = path.join(dir, "ok.mjs");
    fs.writeFileSync(ok, "export const scoreBand = () => 'x';\n");
    const okRes = probeLayaRate({ file: ok });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.size, fs.statSync(ok).size);
  });
  // The repo's own laya-rate.mjs is really present.
  const repo = probeLayaRate({ root: ROOT });
  assert.equal(repo.ok, true);
});

test("B3: probeGateway parses health JSON and fails closed on errors", async () => {
  const ok = await probeGateway("http://127.0.0.1:1", {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ service: "laya-local-gateway", standin: true, sdk: false }),
    }),
  });
  assert.equal(ok.probed, true);
  assert.equal(ok.ok, true);
  assert.equal(ok.standin, true);
  assert.equal(ok.sdk, false);
  assert.equal(ok.url, "http://127.0.0.1:1/health");

  const down = await probeGateway("http://127.0.0.1:1", {
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  assert.equal(down.ok, false);
  assert.match(down.error, /ECONNREFUSED/);

  const httpErr = await probeGateway("http://127.0.0.1:1", {
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({ standin: true, sdk: false }) }),
  });
  assert.equal(httpErr.ok, false);
  assert.equal(httpErr.status, 503);
  assert.match(httpErr.error, /HTTP 503/);
});

test("B3: doctor JSON includes gateway and laya_rate in one report", () => {
  const report = buildDoctorReport({
    ...base,
    gateway: { probed: true, ok: true, url: "http://127.0.0.1:8767/health", status: 200, standin: true, sdk: false },
    layaRate: { probed: true, ok: true, file: "/repo/laya-rate.mjs", size: 1234 },
  });
  assert.equal(report.gateway.probed, true);
  assert.equal(report.gateway.ok, true);
  assert.equal(report.gateway.sdk, false);
  assert.equal(report.laya_rate.probed, true);
  assert.equal(report.laya_rate.ok, true);
  assert.equal(report.laya_rate.size, 1234);
  const gwCheck = report.checks.find((c) => c.name === "gateway");
  const rateCheck = report.checks.find((c) => c.name === "laya_rate");
  assert.equal(gwCheck.status, "pass");
  assert.equal(rateCheck.status, "pass");

  const down = buildDoctorReport({
    ...base,
    gateway: { probed: true, ok: false, error: "down" },
    layaRate: { probed: true, ok: false, reason: "missing" },
  });
  assert.equal(down.checks.find((c) => c.name === "gateway").status, "warn");
  assert.equal(down.checks.find((c) => c.name === "laya_rate").status, "warn");
  assert.equal(down.status, "degraded");
  assert.equal(down.exitCode, 0, "advisory reachability never closes the gate");
});

// ─── S1: per-server state in doctor ─────────────────────────────────────────

test("S1: doctor surfaces per-server MCP state and reconnect backoff", () => {
  const report = buildDoctorReport({
    ...base,
    servers: [
      {
        name: "local",
        transport: "stdio",
        status: "connected",
        tools: 3,
        resources: 1,
        prompts: 0,
        connectedAt: "2026-12-24T00:00:00.000Z",
        lastError: null,
        reconnect: { enabled: true, attempts: 0, maxAttempts: 5, lastAttemptAt: null, nextRetryAt: null, lastError: null, gaveUp: false },
        client: { secret: "never serialized" },
      },
      {
        name: "flaky",
        transport: "stdio",
        status: "error",
        tools: 0,
        resources: 0,
        prompts: 0,
        connectedAt: null,
        lastError: "socket closed",
        reconnect: { enabled: true, attempts: 2, maxAttempts: 5, lastAttemptAt: "2026-12-24T00:01:00.000Z", nextRetryAt: 123, lastError: "socket closed", gaveUp: false },
      },
    ],
  });
  assert.equal(report.servers.length, 2);
  assert.equal(report.servers[0].name, "local");
  assert.equal(report.servers[0].tools, 3);
  assert.equal(report.servers[0].client, undefined, "no client refs in JSON");
  assert.equal(report.servers[1].reconnect.attempts, 2);
  const check = report.checks.find((c) => c.name === "mcp_servers");
  assert.equal(check.status, "warn");
  assert.match(check.detail, /local=connected\(3t\)/);
  assert.match(check.detail, /flaky=error\(0t\)/);
  assert.match(check.detail, /reconnect attempt 2\/5/);
  assert.match(check.detail, /err:socket closed/);
});

test("S1: gave-up servers are surfaced honestly", () => {
  const report = buildDoctorReport({
    ...base,
    servers: [{
      name: "dead", status: "error", tools: 0, lastError: "boom",
      reconnect: { enabled: true, attempts: 5, maxAttempts: 5, gaveUp: true },
    }],
  });
  assert.match(report.checks.find((c) => c.name === "mcp_servers").detail, /gave-up after 5 attempts/);
});

// ─── B10: context-hygiene metrics ───────────────────────────────────────────

test("B10: contextHygieneMetrics counts only context-hygiene audit rows", () => {
  withTempDir((dir) => {
    const file = path.join(dir, ".opencode-audit.jsonl");
    const rows = [
      { ts: "2026-12-24T00:00:00.000Z", kind: "plugin-loaded", id: "context-hygiene" },
      { ts: "2026-12-24T00:00:01.000Z", kind: "plugin-loaded", id: "enforcement" },
      { ts: "2026-12-24T00:00:02.000Z", kind: "context-injected", id: "context-hygiene", sessionID: "ses_a" },
      { ts: "2026-12-24T00:00:03.000Z", kind: "tool", id: "enforcement" },
      "not json",
      "",
      { ts: "2026-12-24T00:00:04.000Z", kind: "context-injected", id: "context-hygiene", sessionID: "ses_b" },
    ];
    fs.writeFileSync(file, rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n");
    const m = contextHygieneMetrics({ auditFile: file });
    assert.equal(m.probed, true);
    assert.equal(m.loads, 1);
    assert.equal(m.injections, 2);
    assert.equal(m.lastEventAt, "2026-12-24T00:00:04.000Z");
    assert.equal(m.lastSessionID, "ses_b");

    const missing = contextHygieneMetrics({ auditFile: path.join(dir, "nope.jsonl") });
    assert.equal(missing.probed, true);
    assert.equal(missing.loads, 0);
    assert.equal(missing.injections, 0);
    assert.equal(missing.lastEventAt, null);
  });
});

test("B10: doctor report surfaces context-hygiene metrics and warns when unseen", () => {
  const seen = buildDoctorReport({
    ...base,
    contextHygiene: {
      probed: true, file: "/tmp/audit.jsonl", loads: 2, injections: 4,
      lastEventAt: "2026-12-24T00:00:00.000Z", lastSessionID: "ses_a",
    },
  });
  assert.equal(seen.context_hygiene.probed, true);
  assert.equal(seen.context_hygiene.loads, 2);
  assert.equal(seen.context_hygiene.injections, 4);
  assert.equal(seen.context_hygiene.lastSessionID, "ses_a");
  const check = seen.checks.find((c) => c.name === "context_hygiene");
  assert.equal(check.status, "pass");
  assert.match(check.detail, /loaded 2x, injected 4x/);

  const unseen = buildDoctorReport({
    ...base,
    contextHygiene: { probed: true, file: "/tmp/audit.jsonl", loads: 0, injections: 0, lastEventAt: null, lastSessionID: null },
  });
  assert.equal(unseen.checks.find((c) => c.name === "context_hygiene").status, "warn");
});

test("B10: context-hygiene plugin writes audit metrics that doctor reads", () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, "HARNESS-TASK.json"), JSON.stringify({ id: "t1", status: "active", goal: "g" }));
    const script = `
      import plugin, { getMetrics } from ${JSON.stringify(new URL("../harness/plugins/context-hygiene.js", import.meta.url).href)};
      let hook;
      await plugin.setup({ session: { hook: async (_name, fn) => { hook = fn; } } });
      const event = { sessionID: null, system: [] };
      await hook(event);
      console.log(JSON.stringify({ injected: event.system.length, metrics: getMetrics() }));
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, HOME: dir, STEROIDS_HOME: path.join(dir, ".steroids") },
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim().split("\n").pop());
    assert.equal(out.injected, 1);
    assert.equal(out.metrics.plugin, "context-hygiene");
    assert.equal(out.metrics.loaded, true);
    assert.equal(out.metrics.injections, 1);

    const m = contextHygieneMetrics({ auditFile: path.join(dir, ".opencode-audit.jsonl") });
    assert.equal(m.loads, 1);
    assert.equal(m.injections, 1);
    assert.equal(m.lastSessionID, "");
  });
});

// ─── R8: doctor --fix hints ─────────────────────────────────────────────────

test("R8: detectPillow and detectZaiSdk honor injected probe outcomes", () => {
  const missingPy = detectPillow({ spawnSync: () => ({ error: Object.assign(new Error("nope"), { code: "ENOENT" }) }) });
  assert.equal(missingPy.available, false);
  assert.match(missingPy.reason, /python3 unavailable/);

  const noPillow = detectPillow({ spawnSync: () => ({ status: 1, stdout: "", stderr: "ModuleNotFoundError" }) });
  assert.equal(noPillow.available, false);
  assert.match(noPillow.reason, /Pillow not importable/);

  const hasPillow = detectPillow({ spawnSync: () => ({ status: 0, stdout: "10.2.0\n" }) });
  assert.deepEqual(hasPillow, { available: true, version: "10.2.0" });

  const noSdk = detectZaiSdk({ requireFn: { resolve: () => { throw new Error("missing"); } } });
  assert.equal(noSdk.available, false);
  assert.match(noSdk.reason, /z-ai-web-dev-sdk/);

  const hasSdk = detectZaiSdk({ requireFn: { resolve: () => "/fake/sdk/index.js" } });
  assert.equal(hasSdk.available, true);
});

test("R8: doctorFixHints points at pip and the local gateway without installing", () => {
  const bothMissing = doctorFixHints({
    pillow: { available: false, reason: "Pillow not importable" },
    zaiSdk: { available: false, reason: "z-ai-web-dev-sdk not installed (optional SDK)" },
    gateway: { probed: true, ok: false },
  });
  const pillow = bothMissing.find((f) => f.id === "pillow");
  const sdk = bothMissing.find((f) => f.id === "zai-sdk");
  assert.match(pillow.command, /pip install Pillow/);
  assert.match(sdk.command, /laya-local-gateway\.mjs/);
  assert.match(sdk.hint, /local gateway/i);

  const gatewayUp = doctorFixHints({
    pillow: { available: true },
    zaiSdk: { available: false, reason: "missing sdk" },
    gateway: { probed: true, ok: true },
  });
  assert.equal(gatewayUp.length, 1);
  assert.equal(gatewayUp[0].id, "zai-sdk");
  assert.equal(gatewayUp[0].command, undefined, "gateway already up: no start command");
  assert.match(gatewayUp[0].hint, /gateway is up/i);

  assert.deepEqual(doctorFixHints({
    pillow: { available: true },
    zaiSdk: { available: true },
    gateway: { probed: true, ok: true },
  }), []);
});

test("R8: buildDoctorReport keeps fixes null unless requested, and text prints them", () => {
  const plain = buildDoctorReport(base);
  assert.equal(plain.fixes, null);
  assert.ok(!formatDoctorText(plain).includes("fix("));

  const fixes = doctorFixHints({
    pillow: { available: false, reason: "missing" },
    zaiSdk: { available: false, reason: "missing" },
    gateway: { probed: true, ok: false },
  });
  const fixed = buildDoctorReport({ ...base, fixes });
  assert.ok(Array.isArray(fixed.fixes));
  assert.equal(fixed.fixes.length, 2);
  const text = formatDoctorText(fixed);
  assert.match(text, /fix\(pillow\): .*pip install Pillow/);
  assert.match(text, /fix\(zai-sdk\): .*laya-local-gateway\.mjs/);
});

test("R8/B3/B10/S1: runDoctor wires --fix, json fields, and overrides end-to-end", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-doctor-run-"));
  const write = process.stdout.write.bind(process.stdout);
  let printed = "";
  try {
    const audit = path.join(dir, ".opencode-audit.jsonl");
    fs.writeFileSync(audit, `${JSON.stringify({ ts: "t0", kind: "plugin-loaded", id: "context-hygiene" })}\n`);
    process.stdout.write = (s) => { printed += String(s); };
    const report = await runDoctor({
      json: true,
      fix: true,
      home: dir,
      mcp: goodMcp,
      gateway: { probed: true, ok: false, error: "down" },
      layaRate: { probed: true, ok: true, file: path.join(ROOT, "laya-rate.mjs"), size: 1 },
      laya: { ok: false },
      layaAb: { probed: false, note: "test" },
      rea: { ok: false },
      clm: { available: false, reason: "test" },
      queue: { missing: true },
      servers: [{ name: "s", status: "connected", tools: 1, reconnect: { attempts: 0, maxAttempts: 5 } }],
      pillow: { available: false, reason: "Pillow not importable" },
      zaiSdk: { available: false, reason: "no sdk" },
    });
    const parsed = JSON.parse(printed);
    assert.equal(report.gateway.probed, true);
    assert.equal(report.gateway.ok, false);
    assert.equal(report.laya_rate.ok, true);
    assert.equal(report.context_hygiene.loads, 1);
    assert.equal(report.servers.length, 1);
    assert.equal(report.fixes.length, 2);
    assert.equal(parsed.command, "doctor");
    assert.equal(parsed.fixes.length, 2);
  } finally {
    process.stdout.write = write;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── LA4: A/B field still shapes doctor --json ──────────────────────────────

test("LA4: doctor JSON keeps laya_ab agreement and mismatch fields", () => {
  const r = buildDoctorReport({
    ...base,
    layaAb: {
      probed: true, questions: 4, compared: 2, agreed: 1, agreement: 0.5,
      mismatches: [{ question: "next" }], skipped: [{ question: "next", reason: "down" }],
      realAvailable: true, standinAvailable: true, note: null,
    },
  });
  assert.equal(r.laya_ab.probed, true);
  assert.equal(r.laya_ab.agreement, 0.5);
  assert.equal(r.laya_ab.mismatches.length, 1);
  assert.match(formatDoctorText(r), /laya_ab: agreement 50%/);
});
