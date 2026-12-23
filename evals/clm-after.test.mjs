// clm-after.test.mjs — CLM After-gate wiring: availability, honest
// unverifiable paths, --status / --after CLI modes, doctor reporting, and the
// hard rule that the advisory CLM ranking can never override the executed
// done-contract verdict.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clmAvailability, rankTrajectories, afterGate, CLM_GGUF_EXPECT } from "../harness/core/after-gate.mjs";
import { buildDoctorReport, formatDoctorText, CORE_FILES } from "../harness/doctor.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RATE = path.join(HERE, "..", "clm-rate.mjs");
const PYTHON = process.env.CLM_PYTHON || path.join(os.homedir(), "laya", ".venv", "bin", "python");
const CKPT = process.env.CLM_CKPT || path.join(os.homedir(), "clm", "CLM_v0.1-8B.pt");
const hasVenv = fs.existsSync(PYTHON);
const hasCkpt = fs.existsSync(CKPT);

function mkHome({ python = true, ckpt = true, ggufBytes = 0, encoderDir = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "clm-after-home-"));
  if (python) {
    const bin = path.join(home, "laya", ".venv", "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "python"), "#!/bin/sh\nexit 1\n");
  }
  if (ckpt) {
    const dir = path.join(home, "clm");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "CLM_v0.1-8B.pt"), "fake-checkpoint");
  }
  if (ggufBytes > 0) {
    const dir = path.join(home, "clm", "qwen3-8b-gguf");
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(path.join(dir, "Qwen3-8B-Q8_0.gguf"), "w");
    fs.ftruncateSync(fd, ggufBytes); // sparse: statSync().size is the expected byte count
    fs.closeSync(fd);
  }
  if (encoderDir) {
    const dir = path.join(home, "clm", "qwen3-8b");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "config.json"), "{}");
  }
  return home;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of ["CLM_PYTHON", "CLM_CKPT", "CLM_ENCODER_GGUF", "CLM_ENCODER_DIR"]) delete env[k];
  return { ...env, ...extra };
}

function runRate(args, env = {}) {
  const res = spawnSync(process.execPath, [RATE, ...args], {
    encoding: "utf8", timeout: 30000, env: cleanEnv(env),
  });
  const line = (res.stdout || "").trim().split("\n").filter(Boolean).pop() || "";
  let json = null;
  try { json = line ? JSON.parse(line) : null; } catch { json = null; }
  return { status: res.status, json, stdout: res.stdout, stderr: res.stderr };
}

// ───────────────────────────── availability ─────────────────────────────

test("clmAvailability: all pieces present (full-size GGUF) is available with backend clm", () => {
  const home = mkHome({ ggufBytes: CLM_GGUF_EXPECT });
  try {
    const a = clmAvailability({ env: {}, home });
    assert.equal(a.available, true);
    assert.equal(a.backend, "clm");
    assert.equal(a.reason, null);
    assert.equal(a.gguf, path.join(home, "clm", "qwen3-8b-gguf", "Qwen3-8B-Q8_0.gguf"));
    assert.equal(a.ckpt, path.join(home, "clm", "CLM_v0.1-8B.pt"));
    assert.equal(a.python, path.join(home, "laya", ".venv", "bin", "python"));
    assert.equal(a.encoder_kind, "gguf");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("clmAvailability: empty home is unavailable with an honest reason", () => {
  const home = mkHome({ python: false, ckpt: false });
  try {
    const a = clmAvailability({ env: {}, home });
    assert.equal(a.available, false);
    assert.equal(a.backend, "unavailable");
    assert.equal(typeof a.reason, "string");
    assert.match(a.reason, /python|venv/i);
    assert.match(a.reason, /checkpoint/i);
    assert.match(a.reason, /encoder/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("clmAvailability: partial/truncated GGUF counts as missing, not available", () => {
  const home = mkHome({ ggufBytes: 4096 });
  try {
    const a = clmAvailability({ env: {}, home });
    assert.equal(a.available, false);
    assert.match(a.reason, /partial|truncated|expected/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("clmAvailability: missing checkpoint or venv python is unavailable", () => {
  const noCkpt = mkHome({ ckpt: false, ggufBytes: CLM_GGUF_EXPECT });
  const noPython = mkHome({ python: false, ggufBytes: CLM_GGUF_EXPECT });
  try {
    const a = clmAvailability({ env: {}, home: noCkpt });
    assert.equal(a.available, false);
    assert.match(a.reason, /checkpoint/i);
    const b = clmAvailability({ env: {}, home: noPython });
    assert.equal(b.available, false);
    assert.match(b.reason, /python|venv/i);
  } finally {
    fs.rmSync(noCkpt, { recursive: true, force: true });
    fs.rmSync(noPython, { recursive: true, force: true });
  }
});

test("clmAvailability: bf16 encoder dir satisfies the encoder requirement; env overrides work", () => {
  const home = mkHome({ encoderDir: true });
  try {
    const a = clmAvailability({ env: {}, home });
    assert.equal(a.available, true);
    assert.equal(a.encoder_kind, "bf16-dir");
    assert.equal(a.reason, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const alt = mkHome({ ggufBytes: CLM_GGUF_EXPECT });
  const home2 = mkHome({ python: false, ckpt: false });
  try {
    const b = clmAvailability({
      env: {
        CLM_PYTHON: path.join(alt, "laya", ".venv", "bin", "python"),
        CLM_CKPT: path.join(alt, "clm", "CLM_v0.1-8B.pt"),
        CLM_ENCODER_GGUF: path.join(alt, "clm", "qwen3-8b-gguf", "Qwen3-8B-Q8_0.gguf"),
      },
      home: home2,
    });
    assert.equal(b.available, true);
    assert.equal(b.backend, "clm");
  } finally {
    fs.rmSync(alt, { recursive: true, force: true });
    fs.rmSync(home2, { recursive: true, force: true });
  }
});

// ─────────────────────── infeasible/missing ranking ───────────────────────

test("rankTrajectories: missing backend returns unverifiable, never a fabricated ranking", () => {
  const r = rankTrajectories({
    state: "fix the failing tests",
    candidates: ["fixed and reran tests", "claimed done"],
    backend: "clm",
    env: { CLM_PYTHON: "/nonexistent-clm-python-for-test" },
    timeoutMs: 30000,
  });
  assert.equal(r.error, "unverifiable");
  assert.equal(typeof r.reason, "string");
  assert.ok(r.reason.length > 0);
  assert.equal(r.ranked, undefined);
});

test("rankTrajectories: missing encoder exits 3 unverifiable (real CLI, no fake ranking)", () => {
  const { status, json } = runRate(
    ["--backend", "clm", "--state", "fix the failing tests", "--candidate", "fixed and reran tests"],
    {
      CLM_PYTHON: PYTHON,
      CLM_ENCODER_DIR: "/nonexistent-clm-after-encoder-dir",
      CLM_ENCODER_GGUF: "/nonexistent-clm-after-encoder.gguf",
    },
  );
  // With no venv the wrapper itself also exits 3 unverifiable.
  assert.equal(status, 3);
  assert.equal(json?.error, "unverifiable");
  assert.ok(!Array.isArray(json?.ranked));
});

test("--status: exit 0 + JSON availability when pieces exist, no model load needed", () => {
  const home = mkHome({ ggufBytes: CLM_GGUF_EXPECT });
  try {
    const r = runRate(["--status"], { HOME: home });
    assert.equal(r.status, 0, JSON.stringify(r.json));
    assert.equal(r.json.available, true);
    assert.equal(r.json.backend, "clm");
    assert.equal(r.json.reason, null);
    assert.equal(r.json.gguf, path.join(home, "clm", "qwen3-8b-gguf", "Qwen3-8B-Q8_0.gguf"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("--status: exit 3 + honest reason when pieces are missing", () => {
  const home = mkHome({ python: false, ckpt: false });
  try {
    const r = runRate(["--status"], { HOME: home });
    assert.equal(r.status, 3);
    assert.equal(r.json.available, false);
    assert.equal(r.json.backend, "unavailable");
    assert.match(r.json.reason, /missing|missing|encoder/i);
    assert.equal(r.json.ranked, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ──────────────────────────── afterGate rule ────────────────────────────

test("afterGate: advisory ranking can never override a DONE_FAIL contract verdict", () => {
  const contractResult = {
    verdict: "DONE_FAIL",
    results: [{ id: "tests", status: "fail" }],
  };
  const before = JSON.parse(JSON.stringify(contractResult));
  const out = afterGate({
    state: "fix the failing tests",
    candidates: ["claimed done", "actually fixed"],
    contractResult,
    ranker: () => ({
      model: "Contrastive-LM/CLM-v0.1-8B",
      embedder: "test",
      ranked: [
        { rank: 1, candidate: "claimed done", prob: 0.99 },
        { rank: 2, candidate: "actually fixed", prob: 0.01 },
      ],
    }),
  });
  assert.equal(out.advisory, true);
  assert.equal(out.contractVerdict, "DONE_FAIL");
  assert.equal(out.ranking.ranked[0].candidate, "claimed done");
  assert.equal(out.unverifiable, null);
  assert.match(out.note, /advisory/i);
  assert.match(out.note, /never overrides/i);
  assert.match(out.note, /source of truth/i);
  assert.equal(out.verdict, undefined, "no top-level verdict shadowing the contract");
  assert.deepEqual(contractResult, before, "contractResult is never mutated");
});

test("afterGate: unverifiable ranking leaves a DONE_PASS contract verdict untouched", () => {
  const contractResult = { verdict: "DONE_PASS", results: [] };
  const out = afterGate({
    state: "s",
    candidates: ["a", "b"],
    contractResult,
    ranker: () => ({ error: "unverifiable", reason: "no encoder" }),
  });
  assert.equal(out.advisory, true);
  assert.equal(out.contractVerdict, "DONE_PASS");
  assert.equal(out.ranking, null);
  assert.equal(out.unverifiable.error, "unverifiable");
  assert.equal(out.unverifiable.reason, "no encoder");
  assert.match(out.note, /advisory/i);
});

test("afterGate: throwing or async ranker is handled honestly", async () => {
  const thrown = afterGate({
    state: "s",
    candidates: ["a"],
    contractResult: "DONE_FAIL",
    ranker: () => { throw new Error("boom"); },
  });
  assert.equal(thrown.contractVerdict, "DONE_FAIL");
  assert.equal(thrown.ranking, null);
  assert.match(thrown.unverifiable.reason, /boom/);

  const asyncOut = await afterGate({
    state: "s",
    candidates: ["a"],
    contractResult: { verdict: "DONE_FAIL" },
    ranker: async () => {
      await Promise.resolve();
      return { model: "m", embedder: "e", ranked: [{ rank: 1, candidate: "a", prob: 1 }] };
    },
  });
  assert.equal(asyncOut.advisory, true);
  assert.equal(asyncOut.contractVerdict, "DONE_FAIL");
  assert.equal(asyncOut.ranking.ranked.length, 1);
});

test("afterGate: default ranker unverifiable when no backend is usable", () => {
  const out = afterGate({
    state: "fix tests",
    candidates: ["fixed"],
    contractResult: { verdict: "DONE_FAIL" },
    backend: "clm",
    env: { CLM_PYTHON: "/nonexistent-clm-python-for-test" },
    timeoutMs: 30000,
  });
  assert.equal(out.advisory, true);
  assert.equal(out.contractVerdict, "DONE_FAIL");
  assert.equal(out.ranking, null);
  assert.equal(out.unverifiable.error, "unverifiable");
});

test("--after: attaches advisory ranking to verify JSON without flipping DONE_FAIL", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clm-after-verdict-"));
  const verdictFile = path.join(dir, "verify.json");
  fs.writeFileSync(verdictFile, JSON.stringify({ verdict: "DONE_FAIL", results: [{ id: "t", status: "fail" }] }));
  try {
    // Missing encoder: still exits 3 unverifiable, advisory labelled, verdict preserved.
    const r = runRate([
      "--after", verdictFile,
      "--backend", "clm",
      "--state", "fix the failing tests",
      "--candidate", "actually fixed",
      "--candidate", "claimed done",
    ], {
      CLM_PYTHON: "/nonexistent-clm-python-for-test",
    });
    assert.equal(r.status, 3, JSON.stringify(r.json));
    assert.equal(r.json.advisory, true);
    assert.equal(r.json.contractVerdict, "DONE_FAIL");
    assert.equal(r.json.ranking, null);
    assert.equal(r.json.unverifiable.error, "unverifiable");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--after: fake-embedder produces advisory ranking and preserves DONE_FAIL", {
  skip: !(hasVenv && hasCkpt) && "CLM checkpoint or venv missing on this machine",
}, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clm-after-verdict-"));
  const verdictFile = path.join(dir, "verify.json");
  fs.writeFileSync(verdictFile, JSON.stringify({ verdict: "DONE_FAIL", results: [{ id: "t", status: "fail" }] }));
  try {
    const r = runRate([
      "--after", verdictFile,
      "--state", "Which planet is known as the Red Planet?",
      "--candidate", "Mars is known as the Red Planet",
      "--candidate", "Venus is Earth's twin planet",
      "--fake-embedder",
    ]);
    assert.equal(r.status, 0, JSON.stringify(r.json));
    assert.equal(r.json.advisory, true);
    assert.equal(r.json.contractVerdict, "DONE_FAIL");
    assert.equal(r.json.ranking.ranked.length, 2);
    assert.match(r.json.note, /advisory/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────────────────── doctor ───────────────────────────────

test("doctor: reports clm availability field + check and names it advisory only", () => {
  const allFiles = Object.fromEntries(CORE_FILES.map((f) => [f, true]));
  const base = {
    nodeVersion: "v22.0.0",
    files: allFiles,
    mcp: { ok: true, tools: ["steroids_memory_propose", "steroids_memory_record"] },
    gate: { stale: false, text: "VM GATE: OPEN", score: 100, threshold: 90, complete: true },
    queue: { missing: false },
    laya: { ok: true, status: 200 },
    rea: { ok: true },
    mode: "vm",
  };
  const avail = clmAvailability({ env: {}, home: "/nonexistent-home-for-clm-availability" });
  const r = buildDoctorReport({ ...base, clm: { ...avail, available: true, backend: "clm", reason: null } });
  assert.equal(r.clm.available, true);
  assert.equal(r.clm.backend, "clm");
  const passCheck = r.checks.find((c) => c.name === "clm");
  assert.equal(passCheck.status, "pass");
  assert.match(passCheck.detail, /advisory/i);
  const text = formatDoctorText(r);
  assert.match(text, /- clm: pass/);

  const unavailable = buildDoctorReport({ ...base, clm: avail });
  assert.equal(unavailable.clm.available, false);
  const warnCheck = unavailable.checks.find((c) => c.name === "clm");
  assert.equal(warnCheck.status, "warn");
  assert.match(warnCheck.detail, /unavailable/i);
  assert.match(formatDoctorText(unavailable), /- clm: warn/);
});
