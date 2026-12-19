// steroids-bridge.mjs — read-only bridge between the harness engine and the
// Steroids runtime (~/Projects/steroids by default).
//
// Two directions, each with its own status (grill 3, Vega):
//   1. provider (Steroids -> harness): read the provider config Steroids
//      actually uses and derive the env map a brain subprocess needs
//      (ANTHROPIC_* / OPENAI_* plus BRAIN_MODEL / BRAIN_PROVIDER).
//   2. connect (harness -> Steroids): emit a machine-checkable plan that
//      registers steroids-mcp.mjs in the Steroids user config
//      (~/.steroids/cli/config.json -> mcp.servers.harness). PLAN ONLY: this
//      module never writes, moves or creates anything under ~/.steroids.
//
// Guarantees (Vega reject conditions):
//   - secrets are redacted unless the caller explicitly opts in;
//   - missing paths/config return structured `ok:false` + reasons, never a
//     fake success;
//   - no network calls and no subprocesses; node: builtins only.
//
// Config sources, in order (first usable wins):
//   personal provider config  ~/.steroids/v2/provider_config.json
//   legacy CLI config         ~/.steroids/cli/config.json  (provider/model)
//   OpenCode config           ~/.config/opencode/opencode.json
//   Claude settings           ~/.claude/settings.json (env.ANTHROPIC_*)
//   process env               ANTHROPIC_* / OPENAI_*
//
// Shapes are pinned to the read-only Steroids repo:
//   packages/provider/src/config/rule-data-schema.ts (provider rules)
//   apps/steroids-cli/packages/adapters/src/config/schema.ts (mcp.servers)
// Reimplemented here with node builtins only — evals/deps.test.mjs forbids
// bare specifiers in harness/**.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findLib } from "../paths.mjs";
import { toMcpServerEntry } from "./server-registry.mjs";

export const BRIDGE_SCHEMA = "steroids-bridge/v1";
export const DEFAULT_SERVER_NAME = "harness";
const SECRET_KEY = /(?:^|_)(?:API_?KEY|AUTH_?TOKEN|TOKEN|SECRET|PASSWORD)(?:$|_)/i;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function homeOf(env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function expandHome(value, home) {
  const text = String(value || "").trim();
  if (!text) return text;
  if (text === "~") return path.resolve(home);
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.resolve(path.join(home, text.slice(2)));
  return path.resolve(text);
}

/** Read JSON without throwing. `exists` and `ok` are independent on purpose. */
export function readJson(file) {
  if (!file) return { path: null, exists: false, ok: false, data: null, error: "no path" };
  try {
    if (!fs.existsSync(file)) return { path: file, exists: false, ok: false, data: null, error: "missing" };
    const text = fs.readFileSync(file, "utf8");
    return { path: file, exists: true, ok: true, data: JSON.parse(text), error: null };
  } catch (error) {
    return { path: file, exists: true, ok: false, data: null, error: String(error?.message ?? error) };
  }
}

/** Resolve the Steroids checkout: explicit root > STEROIDS_ROOT > ~/Projects/steroids. */
export function resolveSteroidsRoot({ root, env = process.env, home = homeOf(env) } = {}) {
  const explicit = typeof root === "string" && root.trim() ? root.trim() : null;
  const fromEnv = typeof env.STEROIDS_ROOT === "string" && env.STEROIDS_ROOT.trim() ? env.STEROIDS_ROOT.trim() : null;
  const chosen = explicit || fromEnv || path.join(home, "Projects", "steroids");
  const source = explicit ? "flag" : fromEnv ? "env" : "default";
  const abs = expandHome(chosen, home);
  return { root: abs, source, exists: fs.existsSync(abs) };
}

/** Every path the bridge inspects. Pure resolution; no reads. */
export function steroidsPaths({ root, env = process.env, home = homeOf(env), serverPath } = {}) {
  const resolved = resolveSteroidsRoot({ root, env, home });
  const personal = env.STEREOIDS_PERSONAL_PROVIDER_CONFIG_FILE
    ? expandHome(env.STEREOIDS_PERSONAL_PROVIDER_CONFIG_FILE, home)
    : path.join(home, ".steroids", "v2", "provider_config.json");
  return {
    root: resolved.root,
    rootSource: resolved.source,
    rootExists: resolved.exists,
    builtinProviderConfig: path.join(resolved.root, "config", "provider", "steroids-builtin.json"),
    personalProviderConfig: personal,
    userConfig: path.join(home, ".steroids", "cli", "config.json"),
    credentials: path.join(home, ".steroids", "v2", "credentials.json"),
    opencodeConfig: path.join(home, ".config", "opencode", "opencode.json"),
    claudeSettings: path.join(home, ".claude", "settings.json"),
    mcpServer: serverPath || findLib("steroids-mcp.mjs"),
  };
}

function check(id, ok, file, detail, required = false) {
  return { id, ok: Boolean(ok), required, path: file || null, detail: String(detail ?? "") };
}

/**
 * Probe what exists. `ok` means "a Steroids checkout with its builtin provider
 * config is readable"; per-source availability stays visible in `checks`.
 */
export function probeSteroids({ root, env = process.env, home = homeOf(env), serverPath } = {}) {
  const paths = steroidsPaths({ root, env, home, serverPath });
  const builtin = readJson(paths.builtinProviderConfig);
  const personal = readJson(paths.personalProviderConfig);
  const user = readJson(paths.userConfig);
  const featuresMcp = user.ok && isObject(user.data) ? user.data?.features?.mcp : undefined;
  const checks = [
    check("root", paths.rootExists, paths.root, paths.rootExists ? `Steroids checkout (${paths.rootSource})` : "Steroids checkout not found", true),
    check("builtin-provider-config", builtin.ok, paths.builtinProviderConfig, builtin.ok ? "builtin provider templates readable" : builtin.error, true),
    check("personal-provider-config", personal.ok, paths.personalProviderConfig, personal.ok ? "personal provider config readable" : personal.error),
    check("user-config", user.ok, paths.userConfig, user.ok ? "Steroids user config readable" : user.error),
    check("credentials", fs.existsSync(paths.credentials), paths.credentials, fs.existsSync(paths.credentials) ? "credentials file present (contents never read)" : "no credentials file"),
    check("mcp-server", Boolean(paths.mcpServer && fs.existsSync(paths.mcpServer)), paths.mcpServer || "(not found)", paths.mcpServer ? "harness MCP server present" : "steroids-mcp.mjs not found"),
    check("features.mcp", featuresMcp !== false, paths.userConfig, featuresMcp === false ? "MCP disabled in user config" : "MCP enabled (default true)"),
  ];
  const reasons = checks.filter((c) => c.required && !c.ok).map((c) => `${c.id}: ${c.detail}`);
  return { ok: paths.rootExists && builtin.ok, root: paths.root, rootSource: paths.rootSource, paths, checks, reasons };
}

function attemptPersonal(paths) {
  const read = readJson(paths.personalProviderConfig);
  if (!read.exists) return { reason: "provider_config.json missing" };
  if (!read.ok) return { reason: `invalid JSON: ${read.error}` };
  if (!isObject(read.data)) return { reason: "config is not an object" };
  const config = isObject(read.data.config) ? read.data.config : read.data;
  const rules = config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules) || !rules.length) return { reason: "no providerRules" };

  const selection = isObject(config.defaultModelSelection) ? config.defaultModelSelection : null;
  let rule = null;
  if (selection?.providerId) {
    rule = rules.find((item) => item?.providerId === selection.providerId && item?.enabled !== false) || null;
  }
  if (!rule) rule = rules.find((item) => item?.enabled !== false && isObject(item?.config?.api)) || rules.find((item) => item?.enabled !== false) || null;
  if (!rule) return { reason: "no enabled provider rule" };

  const builtin = readJson(paths.builtinProviderConfig);
  const templates = builtin.ok ? builtin.data?.config?.providerConfigRules?.templateRules : null;
  const template = rule.templateId && Array.isArray(templates)
    ? templates.find((item) => item?.templateId === rule.templateId) || null
    : null;
  const api = isObject(rule.config?.api) ? rule.config.api : isObject(template?.config?.api) ? template.config.api : null;
  const access = isObject(rule.config?.access) ? rule.config.access : isObject(template?.config?.access) ? template.config.access : null;
  const modelId = (selection?.providerId === rule.providerId && selection.modelId)
    || (Array.isArray(rule.config?.personalModelIds) ? rule.config.personalModelIds[0] : null)
    || (Array.isArray(rule.config?.modelOrder) ? rule.config.modelOrder[0] : null)
    || (Array.isArray(template?.config?.builtinModelIds) ? template.config.builtinModelIds[0] : null)
    || null;

  if (!api?.type) return { reason: `provider ${rule.providerId} has no api type` };
  if (!api?.baseUrl) return { reason: `provider ${rule.providerId} has no api baseUrl` };
  if (!modelId) return { reason: `provider ${rule.providerId} has no model id` };

  const warnings = [];
  if (!access?.apiKey) warnings.push(`provider ${rule.providerId} exposes no apiKey (access type: ${access?.type ?? "none"})`);
  if (isObject(api.headers) && Object.keys(api.headers).length) warnings.push("provider custom headers are not exported to env");
  return {
    value: {
      providerId: rule.providerId,
      modelId,
      apiType: api.type,
      baseUrl: api.baseUrl,
      apiKey: access?.apiKey ?? null,
      headers: isObject(api.headers) ? api.headers : null,
      warnings,
    },
  };
}

function attemptLegacyCli(paths) {
  const read = readJson(paths.userConfig);
  if (!read.exists) return { reason: "user config missing" };
  if (!read.ok) return { reason: `invalid JSON: ${read.error}` };
  if (!isObject(read.data)) return { reason: "config is not an object" };
  const rawModel = read.data.model;
  const target = typeof rawModel === "string" ? rawModel : isObject(rawModel) ? rawModel.main : null;
  if (typeof target !== "string" || !target.includes("/")) return { reason: "no legacy model selection" };
  const slash = target.indexOf("/");
  const providerId = target.slice(0, slash).trim();
  const modelId = target.slice(slash + 1).trim();
  const provider = read.data.provider?.[providerId];
  if (!isObject(provider)) return { reason: `legacy provider ${providerId} missing` };
  const apiType = provider.kind === "anthropic"
    ? "anthropic-messages"
    : provider.kind === "openai" || provider.kind === "openai-compatible"
      ? "openai-chat-completions"
      : null;
  const baseUrl = provider.options?.baseURL || provider.baseURL;
  if (!apiType) return { reason: `legacy provider ${providerId} has unknown kind` };
  if (!baseUrl) return { reason: `legacy provider ${providerId} has no baseURL` };
  return {
    value: {
      providerId,
      modelId,
      apiType,
      baseUrl,
      apiKey: provider.options?.apiKey ?? null,
      headers: provider.headers || provider.options?.headers || null,
      warnings: [],
    },
  };
}

function guessApiType(provider) {
  const hint = `${provider?.package ?? ""} ${provider?.name ?? ""}`;
  return /anthropic/i.test(hint) ? "anthropic-messages" : "openai-chat-completions";
}

function attemptOpencode(paths, env) {
  const read = readJson(paths.opencodeConfig);
  if (!read.exists) return { reason: "opencode.json missing" };
  if (!read.ok) return { reason: `invalid JSON: ${read.error}` };
  const providers = isObject(read.data?.providers) ? read.data.providers : null;
  if (!providers) return { reason: "no providers map" };
  const ids = Object.keys(providers).filter((id) => isObject(providers[id]?.settings) && providers[id].settings.baseURL);
  if (!ids.length) return { reason: "no provider with settings.baseURL" };
  const brainModel = String(env.BRAIN_MODEL || "").trim();
  const preferred = brainModel.includes("/") ? brainModel.slice(0, brainModel.indexOf("/")) : null;
  const providerId = (preferred && ids.includes(preferred) ? preferred : null)
    || (ids.includes("nvidia") ? "nvidia" : null)
    || (ids.includes("nim") ? "nim" : null)
    || ids[0];
  const provider = providers[providerId];
  const models = isObject(provider.models) ? Object.keys(provider.models) : [];
  const modelId = (brainModel.startsWith(`${providerId}/`) ? brainModel.slice(providerId.length + 1) : null)
    || (typeof read.data?.agents?.compaction?.model === "string" && read.data.agents.compaction.model.startsWith(`${providerId}/`)
      ? read.data.agents.compaction.model.slice(providerId.length + 1)
      : null)
    || models[0]
    || null;
  if (!modelId) return { reason: `provider ${providerId} has no model id` };
  return {
    value: {
      providerId,
      modelId,
      apiType: guessApiType(provider),
      baseUrl: provider.settings.baseURL,
      apiKey: provider.settings.apiKey ?? null,
      headers: null,
      warnings: [],
    },
  };
}

function attemptClaudeSettings(paths) {
  const read = readJson(paths.claudeSettings);
  if (!read.exists) return { reason: "settings.json missing" };
  if (!read.ok) return { reason: `invalid JSON: ${read.error}` };
  const envObj = isObject(read.data?.env) ? read.data.env : {};
  const baseUrl = envObj.ANTHROPIC_BASE_URL;
  const apiKey = envObj.ANTHROPIC_AUTH_TOKEN || envObj.ANTHROPIC_API_KEY;
  const modelId = envObj.ANTHROPIC_MODEL || (typeof read.data?.model === "string" ? read.data.model : null);
  if (!baseUrl) return { reason: "env.ANTHROPIC_BASE_URL missing" };
  if (!modelId) return { reason: "no model id" };
  return {
    value: {
      providerId: "anthropic",
      modelId,
      apiType: "anthropic-messages",
      baseUrl,
      apiKey: apiKey ?? null,
      headers: null,
      warnings: apiKey ? [] : ["Claude settings carry no ANTHROPIC_AUTH_TOKEN"],
    },
  };
}

function attemptProcessEnv(env) {
  if (env.ANTHROPIC_BASE_URL && (env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY)) {
    const modelId = env.ANTHROPIC_MODEL || null;
    if (!modelId) return { reason: "ANTHROPIC_MODEL missing" };
    return {
      value: {
        providerId: "anthropic",
        modelId,
        apiType: "anthropic-messages",
        baseUrl: env.ANTHROPIC_BASE_URL,
        apiKey: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY,
        headers: null,
        warnings: [],
      },
    };
  }
  if (env.OPENAI_BASE_URL && env.OPENAI_API_KEY) {
    const modelId = env.OPENAI_MODEL || null;
    if (!modelId) return { reason: "OPENAI_MODEL missing" };
    return {
      value: {
        providerId: "openai",
        modelId,
        apiType: "openai-chat-completions",
        baseUrl: env.OPENAI_BASE_URL,
        apiKey: env.OPENAI_API_KEY,
        headers: null,
        warnings: [],
      },
    };
  }
  return { reason: "no ANTHROPIC_* / OPENAI_* provider env" };
}

/** Mask credential-looking values. */
export function redactEnv(envMap = {}) {
  const out = {};
  for (const [key, value] of Object.entries(envMap)) {
    out[key] = SECRET_KEY.test(key) ? "***" : value;
  }
  return out;
}

function envFor({ apiType, baseUrl, apiKey, modelId, providerId }) {
  const envMap = {};
  const cleanBase = baseUrl ? String(baseUrl).replace(/\/+$/, "") : "";
  if (apiType === "anthropic-messages") {
    if (cleanBase) envMap.ANTHROPIC_BASE_URL = cleanBase;
    if (apiKey) envMap.ANTHROPIC_AUTH_TOKEN = String(apiKey);
    envMap.ANTHROPIC_MODEL = modelId;
    envMap.BRAIN_PROVIDER = "claude";
    envMap.BRAIN_MODEL = modelId;
  } else {
    if (cleanBase) envMap.OPENAI_BASE_URL = cleanBase;
    if (apiKey) envMap.OPENAI_API_KEY = String(apiKey);
    envMap.OPENAI_MODEL = modelId;
    envMap.BRAIN_PROVIDER = "opencode";
    envMap.BRAIN_MODEL = `${providerId}/${modelId}`;
  }
  return envMap;
}

/**
 * Derive the provider env map from the first usable source. Never throws;
 * `ok:false` lists why each source was rejected.
 */
export function deriveProviderEnv({ root, env = process.env, home = homeOf(env), serverPath } = {}) {
  const paths = steroidsPaths({ root, env, home, serverPath });
  const sources = [
    ["personal-provider-config", () => attemptPersonal(paths)],
    ["legacy-cli-config", () => attemptLegacyCli(paths)],
    ["opencode-config", () => attemptOpencode(paths, env)],
    ["claude-settings", () => attemptClaudeSettings(paths)],
    ["process-env", () => attemptProcessEnv(env)],
  ];
  const attempts = [];
  for (const [source, run] of sources) {
    let result;
    try {
      result = run();
    } catch (error) {
      result = { reason: String(error?.message ?? error) };
    }
    if (!result?.value) {
      attempts.push({ source, ok: false, reason: result?.reason ?? "not configured" });
      continue;
    }
    const value = result.value;
    attempts.push({ source, ok: true, reason: null });
    const warnings = [...(value.warnings || [])];
    if (!value.apiKey) warnings.push("no api key found; the env map has no credential");
    const envMap = envFor({ ...value, apiKey: value.apiKey });
    return {
      ok: true,
      source,
      providerId: value.providerId,
      modelId: value.modelId,
      apiType: value.apiType,
      baseUrl: value.baseUrl,
      env: envMap,
      redacted: redactEnv(envMap),
      warnings,
      attempts,
      reasons: [],
      paths,
    };
  }
  return {
    ok: false,
    source: null,
    providerId: null,
    modelId: null,
    apiType: null,
    baseUrl: null,
    env: {},
    redacted: {},
    warnings: [],
    attempts,
    reasons: attempts.map((attempt) => `${attempt.source}: ${attempt.reason}`),
    paths,
  };
}

/**
 * Machine-checkable registration plan for steroids-mcp.mjs. Reads the Steroids
 * user config only; `mutates:false` is a hard guarantee, not a default.
 */
export function buildConnectPlan({ root, env = process.env, home = homeOf(env), serverPath, serverName = DEFAULT_SERVER_NAME } = {}) {
  const paths = steroidsPaths({ root, env, home, serverPath });
  const target = paths.userConfig;
  const user = readJson(target);
  const existing = user.ok ? user.data?.mcp?.servers?.[serverName] : undefined;
  const serverExists = Boolean(paths.mcpServer && fs.existsSync(paths.mcpServer));
  const entry = toMcpServerEntry({
    command: process.execPath,
    args: paths.mcpServer ? [paths.mcpServer] : [],
    enabled: true,
    timeoutMs: 30000,
  });
  const patch = { mcp: { servers: { [serverName]: entry } } };
  const featuresMcp = user.ok ? user.data?.features?.mcp : undefined;
  const warnings = [];
  if (featuresMcp === false) warnings.push("features.mcp is false in the user config; the server will not load until it is enabled");

  let status = "missing";
  let reason = "user config does not exist yet";
  if (!serverExists) {
    status = "unavailable";
    reason = "steroids-mcp.mjs not found";
  } else if (user.exists && !user.ok) {
    status = "unavailable";
    reason = `user config is not valid JSON: ${user.error}`;
  } else if (existing) {
    const same = existing.type === "stdio"
      && existing.command === entry.command
      && Array.isArray(existing.args)
      && existing.args[0] === entry.args[0];
    status = same ? "registered" : "conflict";
    reason = same ? "server entry already present" : "same server name exists with a different command/args";
  } else if (user.ok) {
    reason = `no mcp.servers.${serverName} entry in the existing config`;
  }

  return {
    ok: serverExists && status !== "conflict" && status !== "unavailable",
    status,
    registered: status === "registered",
    serverName,
    serverPath: paths.mcpServer || null,
    serverExists,
    target,
    targetExists: user.exists,
    featuresMcp: featuresMcp !== false,
    mutates: false,
    entry,
    patch,
    warnings,
    reason,
    applyHint: `Merge the patch into ${target} yourself; this command never writes Steroids files.`,
  };
}

/**
 * Aggregate report. Secrets stay redacted unless `includeSecrets:true`.
 * `ok` means both directions are ready AND the MCP server is registered.
 */
export function bridgeStatus({ root, env = process.env, home = homeOf(env), includeSecrets = false, serverPath } = {}) {
  const probe = probeSteroids({ root, env, home, serverPath });
  const rawProvider = deriveProviderEnv({ root, env, home, serverPath });
  const connect = buildConnectPlan({ root, env, home, serverPath });
  const provider = {
    ...rawProvider,
    env: includeSecrets ? rawProvider.env : rawProvider.redacted,
    secretsIncluded: Boolean(includeSecrets),
  };
  const reasons = [];
  if (!probe.ok) reasons.push(...probe.reasons.map((line) => `probe: ${line}`));
  if (!provider.ok) reasons.push(...provider.reasons.map((line) => `provider: ${line}`));
  if (!connect.ok) reasons.push(`connect: ${connect.reason}`);
  if (connect.ok && !connect.registered) {
    reasons.push(`connect: server not registered in ${connect.target} (plan ready, nothing written)`);
  }
  return {
    schema: BRIDGE_SCHEMA,
    generatedAt: new Date().toISOString(),
    ok: probe.ok && provider.ok && connect.ok && connect.registered,
    probe,
    provider,
    connect,
    reasons,
  };
}

/** Human report. Re-redacts by default even if given a secrets-included report. */
export function formatHuman(report, { includeSecrets = false } = {}) {
  const lines = [];
  lines.push(`steroids bridge — ${report.probe.root} (${report.probe.rootSource})`);
  lines.push(`status: ${report.ok ? "connected" : "not connected"}`);
  lines.push("");
  lines.push("probe:");
  for (const item of report.probe.checks) {
    lines.push(`  ${item.ok ? "✓" : "✗"} ${item.id} — ${item.detail}${item.path ? ` (${item.path})` : ""}`);
  }
  lines.push("");
  const provider = report.provider;
  lines.push(`provider: ${provider.ok ? `ok (source: ${provider.source}, api: ${provider.apiType})` : "unavailable"}`);
  if (provider.ok) {
    lines.push(`  provider=${provider.providerId} model=${provider.modelId}`);
    const envMap = includeSecrets ? provider.env : redactEnv(provider.env);
    for (const [key, value] of Object.entries(envMap)) lines.push(`  ${key}=${value}`);
    if (!includeSecrets) lines.push("  (secret values redacted; pass --include-secrets to print them)");
    for (const warning of provider.warnings) lines.push(`  warning: ${warning}`);
  } else {
    for (const line of provider.reasons) lines.push(`  - ${line}`);
  }
  lines.push("");
  const connect = report.connect;
  lines.push(`connect: ${connect.registered ? "registered" : connect.status} (target: ${connect.target})`);
  lines.push(`  server: ${connect.serverName} -> ${connect.serverPath || "(missing)"}`);
  lines.push(`  entry: ${JSON.stringify(connect.entry)}`);
  lines.push(`  ${connect.applyHint}`);
  for (const warning of connect.warnings) lines.push(`  warning: ${warning}`);
  if (report.reasons.length) {
    lines.push("");
    lines.push("reasons:");
    for (const line of report.reasons) lines.push(`  - ${line}`);
  }
  return lines.join("\n");
}
