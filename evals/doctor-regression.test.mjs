import test from "node:test";
import assert from "node:assert/strict";
import { buildDoctorReport, formatDoctorText, CORE_FILES } from "../harness/doctor.mjs";

const allFiles = Object.fromEntries(CORE_FILES.map((f) => [f, true]));
const goodMcp = { ok: true, tools: ["steroids_memory_report", "steroids_memory_propose", "steroids_memory_record"] };
const freshGate = { stale: false, text: "VM GATE: OPEN score=100/90 complete=true", score: 100, threshold: 90, complete: true };
const staleGate = { stale: true, text: "VM GATE: refresh failed", score: 100, threshold: 90, complete: true };
const quietExtras = { queue: { missing: false, queue15: { status: "proposed", pinned: false }, activePinned: 0 }, laya: { ok: true, status: 200 }, rea: { ok: false } };

test("doctor: ready + fresh complete gate exits 0 (vm mode)", () => {
  const r = buildDoctorReport({ nodeVersion: "v22.0.0", files: allFiles, mcp: goodMcp, gate: freshGate, ...quietExtras, mode: "vm" });
  assert.equal(r.schema_version, "1.0");
  assert.equal(r.command, "doctor");
  assert.equal(r.ready, true);
  assert.equal(r.gate.closed, false);
  assert.equal(r.exitCode, 0);
});

test("doctor: stale vm gate is degraded + exit 1, never a pass", () => {
  const r = buildDoctorReport({ nodeVersion: "v22.0.0", files: allFiles, mcp: goodMcp, gate: staleGate, ...quietExtras, mode: "vm" });
  assert.equal(r.ready, true);
  assert.equal(r.status, "degraded");
  assert.equal(r.gate.closed, true);
  assert.equal(r.exitCode, 1);
});

test("doctor: local mode ignores stale vm cache for exit code", () => {
  const r = buildDoctorReport({ nodeVersion: "v22.0.0", files: allFiles, mcp: goodMcp, gate: staleGate, ...quietExtras, mode: "local" });
  assert.equal(r.ready, true);
  assert.equal(r.gate.closed, false);
  assert.equal(r.exitCode, 0);
});

test("doctor: missing core file fails readiness", () => {
  const files = { ...allFiles, "steroids-mcp.mjs": false };
  const r = buildDoctorReport({ nodeVersion: "v22.0.0", files, mcp: goodMcp, gate: freshGate, ...quietExtras, mode: "vm" });
  assert.equal(r.ready, false);
  assert.equal(r.status, "fail");
  assert.equal(r.exitCode, 1);
  assert.match(r.checks.find((c) => c.name === "core_files").detail, /steroids-mcp\.mjs/);
});

test("doctor: MCP without propose/record fails; old node fails", () => {
  const noTools = buildDoctorReport({ nodeVersion: "v22.0.0", files: allFiles, mcp: { ok: true, tools: ["other"] }, gate: freshGate, ...quietExtras, mode: "vm" });
  assert.equal(noTools.ready, false);
  const oldNode = buildDoctorReport({ nodeVersion: "v16.0.0", files: allFiles, mcp: goodMcp, gate: freshGate, ...quietExtras, mode: "vm" });
  assert.equal(oldNode.ready, false);
  assert.equal(oldNode.checks[0].name, "node");
});

test("doctor: text format names checks and gate verdict", () => {
  const r = buildDoctorReport({ nodeVersion: "v22.0.0", files: allFiles, mcp: goodMcp, gate: staleGate, ...quietExtras, mode: "vm" });
  const text = formatDoctorText(r);
  assert.match(text, /^doctor: degraded/);
  assert.match(text, /- mcp_tools: pass/);
  assert.match(text, /gate: CLOSED/);
});
