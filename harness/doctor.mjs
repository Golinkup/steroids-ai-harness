import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readGateCache, describeGate } from "./gate-cache.mjs";
import { probeLayaAb } from "./core/laya-ab.mjs";
import { clmAvailability } from "./core/after-gate.mjs";
import { getServerRegistry } from "./core/server-registry.mjs";
import { emitJson, stableStringify } from "./cli/json-output.mjs";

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

/**
 * B3: reachability of the local stand-in gateway (laya-local-gateway.mjs,
 * default :8767). Unlike the Vega probe, a reachable stand-in is a PASS — it
 * is the designed fallback backend; doctor reports which one is answering.
 */
export async function probeGateway(base = `http://127.0.0.1:${process.env.LAYA_GATEWAY_PORT || 8767}/`, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  try {
    const url = new URL("/health", String(base)).href;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(800) });
    let info = null;
    try { info = await res.json(); } catch { info = null; }
    return {
      probed: true,
      ok: res.ok,
      url,
      status: res.status,
      service: info && typeof info === "object" ? (info.service ?? null) : null,
      standin: info && typeof info === "object" ? info.standin === true : null,
      sdk: info && typeof info === "object" ? info.sdk ?? null : null,
      error: res.ok ? undefined : `HTTP ${res.status}`,
    };
  } catch (e) {
    return { probed: true, ok: false, url: String(base), error: String(e?.message ?? e).slice(0, 120) };
  }
}

/**
 * B3: laya-rate reachability — the auto-rater is a script, so "reachable"
 * means present and non-empty. File-only check: no spawn, no network, instant.
 */
export function probeLayaRate({ root = ROOT, file = path.join(root, "laya-rate.mjs") } = {}) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { probed: true, ok: false, file, reason: "not a file" };
    if (stat.size === 0) return { probed: true, ok: false, file, reason: "empty file" };
    return { probed: true, ok: true, file, size: stat.size };
  } catch (e) {
    return { probed: true, ok: false, file, reason: e?.code === "ENOENT" ? "missing" : String(e?.message ?? e).slice(0, 120) };
  }
}

/**
 * R8 fix detection: can python3 import Pillow? The vision chain's structural
 * fallback needs it (vision-core viaPillow). `spawnSync` is injectable for
 * hermetic tests; the default runs a real (bounded) import check.
 */
export function detectPillow({ spawnSync: spawnImpl = spawnSync, timeoutMs = 3000 } = {}) {
  try {
    const r = spawnImpl("python3", ["-c", "import PIL; print(PIL.__version__)"], {
      encoding: "utf8",
      timeout: timeoutMs,
    });
    if (r.error) return { available: false, reason: `python3 unavailable (${r.error.code || r.error.message})` };
    if (r.status !== 0) return { available: false, reason: "Pillow not importable" };
    return { available: true, version: String(r.stdout || "").trim() || null };
  } catch (e) {
    return { available: false, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

/**
 * R8 fix detection: is the OPTIONAL z-ai SDK resolvable? Mirrors vision-core's
 * dynamic resolution (never a hard dependency). `requireFn` is injectable.
 */
export function detectZaiSdk({ root = ROOT, requireFn } = {}) {
  const pkg = "z-ai-web-dev-sdk";
  try {
    const req = requireFn || createRequire(path.join(root, "doctor-probe.cjs"));
    req.resolve(pkg);
    return { available: true };
  } catch {
    return { available: false, reason: `${pkg} not installed (optional SDK)` };
  }
}

/**
 * R8: `doctor --fix` safe-fix hints. Doctor never installs anything — it
 * reports the exact remediation for what it can safely point at:
 *   * missing Pillow        -> pip hint (vision falls back to no structural analysis)
 *   * no z-ai SDK           -> gateway hint (run the local stand-in gateway instead)
 * Each hint is { id, issue, command?, hint }. Probes are injectable for tests.
 */
export function doctorFixHints({ pillow, zaiSdk, gateway } = {}) {
  const fixes = [];
  const p = pillow ?? detectPillow();
  if (!p.available) {
    fixes.push({
      id: "pillow",
      issue: `Pillow unavailable for vision fallback — ${p.reason ?? "unknown"}`,
      command: "python3 -m pip install Pillow",
      hint: "Install Pillow so vision-core's structural fallback works (pip install Pillow in the active env).",
    });
  }
  const sdk = zaiSdk ?? detectZaiSdk();
  if (!sdk.available) {
    const gwUp = gateway?.ok === true;
    fixes.push({
      id: "zai-sdk",
      issue: sdk.reason ?? "z-ai SDK not installed",
      command: gwUp ? undefined : "node laya-local-gateway.mjs",
      hint: gwUp
        ? "Optional z-ai SDK absent, but the local gateway is up — vision/choices route through it without the SDK."
        : "No z-ai SDK: start the local gateway (node laya-local-gateway.mjs) so vision and choice endpoints have a backend.",
    });
  }
  return fixes;
}

/**
 * B10: context-hygiene plugin metrics from the durable audit log. Reads one
 * JSONL file (no spawn, no network); a missing file is an honest zero, not an
 * error. Returns { probed, file, loads, injections, lastEventAt, lastSessionID }.
 */
export function contextHygieneMetrics({ auditFile = path.join(process.env.HOME || "/home/TWIG", ".opencode-audit.jsonl") } = {}) {
  const out = { probed: true, file: auditFile, loads: 0, injections: 0, lastEventAt: null, lastSessionID: null };
  let text;
  try { text = fs.readFileSync(auditFile, "utf8"); } catch { return out; }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try { row = JSON.parse(trimmed); } catch { continue; }
    if (!row || row.id !== "context-hygiene") continue;
    if (row.kind === "plugin-loaded") out.loads += 1;
    if (row.kind === "context-injected") {
      out.injections += 1;
      out.lastSessionID = row.sessionID ?? out.lastSessionID;
    }
    if (typeof row.ts === "string") out.lastEventAt = row.ts;
  }
  return out;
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
  servers = [], // S1: per-server state from ServerRegistry.describeServers()
  gateway = { probed: false }, // B3: stand-in gateway reachability
  layaRate = { probed: false }, // B3: laya-rate reachability
  contextHygiene = { probed: false }, // B10: plugin metrics
  fixes = null, // R8: doctor --fix hints, or null when --fix not requested
} = {}) {
  const present = CORE_FILES.filter((f) => files[f]);
  const missing = CORE_FILES.filter((f) => !files[f]);
  const serverList = Array.isArray(servers) ? servers : [];
  const gatewayInfo = gateway && typeof gateway === "object" ? gateway : { probed: false };
  const layaRateInfo = layaRate && typeof layaRate === "object" ? layaRate : { probed: false };
  const hygieneInfo = contextHygiene && typeof contextHygiene === "object" ? contextHygiene : { probed: false };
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
      status: mode === "local"
        ? "pass"  // VM gate is opt-in; local-first mode doesn't use it
        : (gate.stale ? "warn" : "pass"),
      detail: mode === "local"
        ? "local-first (VM gate opt-in via VM_HOST)"
        : `${mode}: ${String(gate.text ?? "unknown").replace(/\s+/g, " ").trim()}`,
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
    // B3: stand-in gateway reachability (reported, never gated)
    ...(gatewayInfo.probed ? [{
      name: "gateway",
      status: gatewayInfo.ok ? "pass" : "warn",
      detail: gatewayInfo.ok
        ? `stand-in gateway reachable at ${gatewayInfo.url}${gatewayInfo.sdk === false ? " (sdk:false — 503s, harness falls back)" : ""}`
        : `stand-in gateway unreachable — ${gatewayInfo.error ?? "down"} (Vega-only or offline)`,
    }] : []),
    // B3: laya-rate reachability (the auto-rater script)
    ...(layaRateInfo.probed ? [{
      name: "laya_rate",
      status: layaRateInfo.ok ? "pass" : "warn",
      detail: layaRateInfo.ok
        ? `laya-rate present (${layaRateInfo.file}, ${layaRateInfo.size} bytes)`
        : `laya-rate unreachable — ${layaRateInfo.reason ?? "missing"} (auto-rate unavailable)`,
    }] : []),
    // S1: per-server MCP state, including reconnect backoff status
    {
      name: "mcp_servers",
      status: serverList.some((s) => s.status === "error") ? "warn" : "pass",
      detail: serverList.length === 0
        ? "no MCP servers registered"
        : serverList.map((s) => {
            const rc = s.reconnect ?? {};
            const backoff = rc.gaveUp ? ` gave-up after ${rc.attempts} attempts` : rc.attempts ? ` reconnect attempt ${rc.attempts}/${rc.maxAttempts ?? "?"}` : "";
            return `${s.name}=${s.status}(${s.tools}t)${s.status === "error" && s.lastError ? ` err:${String(s.lastError).slice(0, 60)}` : ""}${backoff}`;
          }).join(" "),
    },
    // B10: context-hygiene plugin metrics (only when actually probed)
    ...(hygieneInfo.probed ? [{
      name: "context_hygiene",
      status: hygieneInfo.loads > 0 ? "pass" : "warn",
      detail: hygieneInfo.loads > 0
        ? `context-hygiene loaded ${hygieneInfo.loads}x, injected ${hygieneInfo.injections}x (last ${hygieneInfo.lastEventAt ?? "?"})`
        : "context-hygiene plugin has no audit events yet (loads outside this CLI run)",
    }] : []),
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
    // B3: gateway + laya-rate reachability in the same JSON report.
    gateway: gatewayInfo.probed
      ? { probed: true, ok: gatewayInfo.ok === true, url: gatewayInfo.url ?? null, status: gatewayInfo.status ?? null, standin: gatewayInfo.standin ?? null, sdk: gatewayInfo.sdk ?? null, error: gatewayInfo.error ?? null }
      : { probed: false, note: "not probed" },
    laya_rate: layaRateInfo.probed
      ? { probed: true, ok: layaRateInfo.ok === true, file: layaRateInfo.file ?? null, size: layaRateInfo.size ?? null, reason: layaRateInfo.reason ?? null }
      : { probed: false, note: "not probed" },
    // S1: per-server MCP state (status, tools, reconnect backoff).
    servers: serverList.map((s) => ({
      name: s.name ?? null,
      status: s.status ?? null,
      tools: s.tools ?? 0,
      resources: s.resources ?? 0,
      prompts: s.prompts ?? 0,
      connectedAt: s.connectedAt ?? null,
      lastError: s.lastError ?? null,
      reconnect: s.reconnect ?? null,
    })),
    // B10: context-hygiene plugin metrics from the audit log.
    context_hygiene: hygieneInfo.probed
      ? {
          probed: true,
          file: hygieneInfo.file ?? null,
          loads: hygieneInfo.loads ?? 0,
          injections: hygieneInfo.injections ?? 0,
          lastEventAt: hygieneInfo.lastEventAt ?? null,
          lastSessionID: hygieneInfo.lastSessionID ?? null,
        }
      : { probed: false, note: "not probed" },
    // R8: doctor --fix safe-fix hints (null unless --fix was requested).
    fixes: Array.isArray(fixes) ? fixes : null,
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
  // R8: safe-fix hints (only present with --fix)
  for (const f of Array.isArray(report.fixes) ? report.fixes : []) {
    lines.push(`- fix(${f.id}): ${f.issue}${f.command ? ` — run: ${f.command}` : ""}${f.hint ? ` (${f.hint})` : ""}`);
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

export async function runDoctor({ json = false, fix = false, home = process.env.HOME || "/home/twig", mode, ...overrides } = {}) {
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
  // B3: gateway + laya-rate reachability, probed together with Vega so one
  // report answers "which decision backends can this machine reach?".
  const gateway = overrides.gateway ?? await probeGateway();
  const layaRate = overrides.layaRate ?? probeLayaRate();
  // S1: per-server MCP state from the global registry (empty unless something
  // registered servers in this process; run.mjs's CLI registry is separate).
  const servers = overrides.servers ?? getServerRegistry().describeServers();
  // B10: context-hygiene plugin metrics from the durable audit log.
  const contextHygiene = overrides.contextHygiene ?? contextHygieneMetrics({
    auditFile: overrides.auditFile ?? path.join(home, ".opencode-audit.jsonl"),
  });
  // R8: safe-fix hints — computed only when --fix was asked for (the default
  // doctor stays a pure diagnosis; nothing is ever installed or edited).
  const fixes = overrides.fixes ?? (fix
    ? doctorFixHints({
        gateway,
        pillow: overrides.pillow,
        zaiSdk: overrides.zaiSdk,
      })
    : null);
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
    servers,
    gateway,
    layaRate,
    contextHygiene,
    fixes,
  });
  if (json) emitJson(report);
  else console.log(formatDoctorText(report));
  return report;
}
