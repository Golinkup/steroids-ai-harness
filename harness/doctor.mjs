import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readGateCache, describeGate } from "./gate-cache.mjs";
import { probeLayaAb } from "./core/laya-ab.mjs";
import { clmAvailability } from "./core/after-gate.mjs";

// doctor.mjs — one diagnosis command for the loop: can this machine run the
// harness at all (node/files/MCP), and what is blocking a claim (gate cache,
// queue pin, Vega, REA)? It reports; it never approves, edits state, or fakes
// a pass. Exit codes: 0 ready (and, in vm mode, gate not closed), 1 fail or
// gate closed, 2 is reserved for usage errors in run.mjs.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

export const CORE_FILES = [
  "harness/run.mjs",
  "harness/gate-cache.mjs",
  "steroids-mcp.mjs",
  "evals/harness-score.mjs",
];

export function majorOf(version) {
  const m = String(version ?? "").match(/v?(\d+)/);
  return m ? Number(m[1]) : 0;
}

function gateClosed(gate, mode) {
  if (!gate) return true;
  if (mode === "local") return false; // local verdict decides elsewhere; cache ignored here
  if (gate.stale) return true;
  const { score, threshold, complete } = gate;
  if (score === undefined || threshold === undefined) return true;
  return !(complete === true || Number(score) >= Number(threshold));
}

export function buildDoctorReport({
  nodeVersion = process.version,
  files = {},
  mcp = { ok: false, tools: [], error: "not probed" },
  gate = { stale: true, text: "unknown gate" },
  queue = { missing: true },
  laya = { ok: false },
  layaAb = null, // LA4: real-vs-stand-in A/B result from probeLayaAb(), or null
  rea = { ok: false },
  clm = { available: false, backend: "unavailable", reason: "not probed" },
  mode = "vm",
} = {}) {
  const present = CORE_FILES.filter((f) => files[f]);
  const missing = CORE_FILES.filter((f) => !files[f]);
  const clmInfo = clm && typeof clm === "object"
    ? clm
    : { available: false, backend: "unavailable", reason: "not probed" };
  const clmField = {
    available: clmInfo.available === true,
    backend: clmInfo.backend ?? "unavailable",
    reason: clmInfo.reason ?? null,
    gguf: clmInfo.gguf ?? null,
    ckpt: clmInfo.ckpt ?? null,
    python: clmInfo.python ?? null,
  };
  const toolNames = Array.isArray(mcp.tools) ? mcp.tools : [];
  const mcpOk = mcp.ok === true
    && toolNames.includes("steroids_memory_propose")
    && toolNames.includes("steroids_memory_record");
  const checks = [
    {
      name: "node",
      status: majorOf(nodeVersion) >= 18 ? "pass" : "fail",
      detail: `${nodeVersion} (need >=18)`,
    },
    {
      name: "core_files",
      status: missing.length === 0 ? "pass" : "fail",
      detail: missing.length === 0 ? `${present.length}/${CORE_FILES.length} present` : `missing: ${missing.join(", ")}`,
    },
    {
      name: "mcp_tools",
      status: mcpOk ? "pass" : "fail",
      detail: mcpOk ? `${toolNames.length} tools incl. propose/record` : (mcp.error || `tools: ${toolNames.join(", ") || "none"}`),
    },
    {
      name: "gate",
      status: gate.stale ? "warn" : "pass",
      detail: `${mode}: ${String(gate.text ?? "unknown").replace(/\s+/g, " ").trim()}`,
    },
    {
      name: "queue",
      status: queue.missing ? "warn" : "pass",
      detail: queue.missing
        ? `no queue file at ${queue.file ?? "unknown"}`
        : `queue-15=${queue.queue15 ? `${queue.queue15.status}/pinned=${queue.queue15.pinned}` : "absent"} activePinned=${queue.activePinned ?? 0}`,
    },
    {
      name: "laya",
      status: laya.ok ? "pass" : "warn",
      detail: laya.ok
        ? `Vega reachable (${laya.loaded ? `${laya.loaded.join(",")} loaded, ` : ""}${laya.status ?? "ok"})`
        : `not Vega / unreachable — advisory only (${laya.error ?? "down"})`,
    },
    {
      name: "rea",
      status: rea.ok ? "pass" : "warn",
      detail: rea.ok ? "present (craft only, not a gate)" : "missing — craft only, not a gate",
    },
    {
      name: "clm",
      status: clmField.available ? "pass" : "warn",
      detail: clmField.available
        ? `CLM available (${clmField.backend}; advisory After-gate only — never the done gate)`
        : `CLM unavailable — ${clmField.reason || "files missing"} (advisory only; done-contract is the gate)`,
    },
  ];
  const ready = checks.slice(0, 3).every((c) => c.status === "pass");
  const closed = gateClosed(gate, mode);
  const degraded = checks.some((c) => c.status === "warn");
  const status = !ready ? "fail" : (degraded || closed ? "degraded" : "ok");
  const exitCode = !ready || closed ? 1 : 0;
  return {
    schema_version: "1.0",
    command: "doctor",
    status,
    ready,
    mode,
    exitCode,
    gate: {
      mode,
      stale: gate.stale === true,
      closed,
      text: gate.text ?? "unknown",
      file: gate.file ?? null,
      score: gate.score ?? null,
      threshold: gate.threshold ?? null,
      complete: gate.complete ?? null,
    },
    // LA4: how close the stand-in gateway runs to the real Vega model on the
    // recorded session. Advisory measurement — never gates or approves.
    laya_ab: layaAb
      ? {
          probed: layaAb.probed === true,
          questions: layaAb.questions ?? null,
          compared: layaAb.compared ?? 0,
          agreed: layaAb.agreed ?? 0,
          agreement: layaAb.agreement ?? null,
          mismatches: layaAb.mismatches ?? [],
          skipped: layaAb.skipped ?? [],
          realAvailable: layaAb.realAvailable ?? null,
          standinAvailable: layaAb.standinAvailable ?? null,
          note: layaAb.note ?? null,
        }
      : { probed: false, note: "not probed — pass layaAb or run probeLayaAb()" },
    // CLM After-gate verifier availability: pure file/venv checks, never
    // loads the model. Advisory only — never gates or approves.
    clm: clmField,
    checks,
  };
}

export function formatDoctorText(report) {
  const lines = [`doctor: ${report.status} (ready=${report.ready}, mode=${report.mode}, exit=${report.exitCode})`];
  for (const c of report.checks) lines.push(`- ${c.name}: ${c.status} — ${c.detail}`);
  const ab = report.laya_ab;
  if (ab?.probed) {
    lines.push(ab.agreement === null
      ? `- laya_ab: no comparison — ${ab.note ?? "backends unavailable"}`
      : `- laya_ab: agreement ${(ab.agreement * 100).toFixed(0)}% (${ab.agreed}/${ab.compared} on the recorded session)`);
  }
  lines.push(`gate: ${report.gate.closed ? "CLOSED" : "open"} — ${String(report.gate.text).replace(/\s+/g, " ").trim()}`);
  return lines.join("\n");
}

/** Real MCP probe: boot the stdio server, ask tools/list, kill it. Never hangs past timeoutMs. */
export function probeMcpTools(serverPath = path.join(ROOT, "steroids-mcp.mjs"), { node = process.execPath, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, tools: [], error: `mcp probe timeout after ${timeoutMs}ms` }), timeoutMs);
    const child = spawn(node, [serverPath], { stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    child.on("error", (e) => finish({ ok: false, tools: [], error: String(e.message ?? e) }));
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const line = buffer.split(/\r?\n/).find((l) => l.trim());
      if (!line) return;
      try {
        const msg = JSON.parse(line);
        const tools = (msg.result?.tools ?? []).map((t) => t.name).filter(Boolean);
        finish({ ok: tools.length > 0, tools, error: tools.length ? undefined : "empty tools/list" });
      } catch { /* keep buffering until timeout */ }
    });
    child.stderr.on("data", () => {});
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}\n`);
  });
}

/**
 * Probe the real decision server's /health. ok requires structured health to
 * report loaded includes "vega" (and never the stand-in gateway). Classic-only
 * or missing-loaded servers are reported as not ok with a clear reason, so
 * doctor can never say "pass" for a silent classic fallback.
 */
export async function probeLaya(base = "http://127.0.0.1:8766/") {
  try {
    const url = new URL("/health", String(base)).href;
    const res = await fetch(url, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const text = await res.text();
    let info = null;
    try { info = JSON.parse(text); } catch { info = null; }
    if (!info || typeof info !== "object") {
      if (String(text).trim().toLowerCase() === "ok") return { ok: true, status: res.status, legacy: true };
      return { ok: false, status: res.status, error: "unexpected /health body" };
    }
    if (info.standin === true || /laya-local-gateway/i.test(String(info.service || ""))) {
      return { ok: false, status: res.status, standin: true, error: "stand-in gateway on :8766 — not Vega" };
    }
    const loaded = Array.isArray(info.loaded) ? info.loaded.map(String) : null;
    if (!loaded) return { ok: false, status: res.status, error: "/health does not report loaded models; cannot verify Vega" };
    if (!loaded.some((m) => m.toLowerCase().includes("vega"))) {
      return { ok: false, status: res.status, loaded, error: `classic encoders only (loaded: ${loaded.join(", ") || "none"}) — Vega required` };
    }
    return { ok: true, status: res.status, model: "vega", loaded };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 120) };
  }
}

function readQueueDoctor(home) {
  const file = path.join(home, ".local/state/steroids-247/queue.json");
  try {
    const q = JSON.parse(fs.readFileSync(file, "utf8"));
    const items = Array.isArray(q.items) ? q.items : [];
    const q15 = items.find((i) => i.id === "queue-15");
    return {
      file,
      missing: false,
      queue15: q15 ? { status: q15.status, pinned: q15.pinned === true || Boolean(q15.fingerprint) } : null,
      activePinned: items.filter((i) => i.status === "active" && (i.pinned === true || Boolean(i.fingerprint))).length,
    };
  } catch {
    return { file, missing: true };
  }
}

export async function runDoctor({ json = false, home = process.env.HOME || "/home/twig", mode, ...overrides } = {}) {
  const files = Object.fromEntries(CORE_FILES.map((f) => [f, fs.existsSync(path.join(ROOT, f))]));
  const mcp = overrides.mcp ?? await probeMcpTools();
  const cache = readGateCache();
  const described = describeGate(cache);
  const gate = {
    ...described,
    file: cache.file,
    score: cache.state?.score,
    threshold: cache.state?.threshold,
    complete: cache.state?.complete,
  };
  const report = buildDoctorReport({
    nodeVersion: overrides.nodeVersion,
    files,
    mcp,
    gate,
    queue: overrides.queue ?? readQueueDoctor(home),
    laya: overrides.laya ?? await probeLaya(),
    // LA4: real-vs-stand-in A/B on the recorded session. Bounded so doctor
    // stays a diagnosis, not a wait: 3s per call, 12s overall; down backends
    // fail fast (connection refused) and the report says so honestly. The
    // probe queries the real Vega model, so loop-adjacent callers can opt out
    // with HARNESS_NO_LAYA_AB=1 — the report then says "disabled", never fakes 100%.
    layaAb: overrides.layaAb ?? (process.env.HARNESS_NO_LAYA_AB === "1"
      ? { probed: false, note: "A/B probe disabled (HARNESS_NO_LAYA_AB=1)" }
      : await probeLayaAb({ timeoutMs: 3000, deadlineMs: 12000 })),
    rea: overrides.rea ?? { ok: fs.existsSync(path.join(home, ".local/bin/rea")) },
    clm: overrides.clm ?? clmAvailability({ env: overrides.env ?? process.env, home }),
    mode: mode ?? (process.env.HARNESS_LOCAL_GATE === "1" ? "local" : "vm"),
  });
  console.log(json ? JSON.stringify(report, null, 2) : formatDoctorText(report));
  return report;
}
