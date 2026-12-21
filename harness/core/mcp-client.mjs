// mcp-client.mjs — join external MCP servers over the wire, never copy their
// code. Basic Memory is AGPL-3.0; the harness speaks MCP stdio to it and ships
// no basic-memory source. Everything here is node: stdlib and fails closed:
// an absent binary is reported as unavailable, not simulated.
//
// Resolution order for Basic Memory (first hit wins):
//   1. opts.command
//   2. STEROIDS_BASIC_MEMORY_COMMAND / BASIC_MEMORY_COMMAND
//   3. basic-memory / bm on PATH
//   4. <project>/.venv/bin/basic-memory (default ~/Projects/basic-memory)
//   5. uv run --offline --project <project> basic-memory (no network sync)
//
// `env` is merged into the child environment by ServerRegistry.createStdioClient;
// values passed here win over process.env, which is the documented override.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID as uuidv4 } from "node:crypto";

export const BASIC_MEMORY_NAME = "basic-memory";
export const BASIC_MEMORY_DEFAULT_ARGS = ["mcp"];
export const BASIC_MEMORY_UNAVAILABLE = "BASIC_MEMORY_UNAVAILABLE";

const isWindows = process.platform === "win32";

function pathValue(env) {
  return env.PATH || env.Path || env.path || "";
}

function executableName(name) {
  if (!isWindows) return name;
  return /\.(exe|cmd|bat)$/i.test(name) ? name : `${name}.exe`;
}

/** Absolute path for a command on PATH, or null. Pure lookup, no spawn. */
export function findOnPath(command, env = process.env) {
  if (typeof command !== "string" || !command.trim()) return null;
  if (command.includes("/") || command.includes("\\")) {
    return fs.existsSync(command) ? path.resolve(command) : null;
  }
  for (const dir of pathValue(env).split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, executableName(command));
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function homeOf(opts, env) {
  return opts.home || env.HOME || os.homedir();
}

function isBasicMemoryProject(dir) {
  try {
    return fs.statSync(path.join(dir, "pyproject.toml")).isFile();
  } catch {
    return false;
  }
}

function defaultProjectDir(opts, env) {
  if (opts.projectDir) return path.resolve(opts.projectDir);
  const fromEnv =
    env.STEROIDS_BASIC_MEMORY_PROJECT_DIR || env.BASIC_MEMORY_PROJECT_DIR;
  if (fromEnv) return path.resolve(fromEnv);
  const home = homeOf(opts, env);
  for (const candidate of [
    path.join(home, "Projects", "basic-memory"),
    path.join(home, "basic-memory"),
  ]) {
    if (isBasicMemoryProject(candidate)) return candidate;
  }
  return null;
}

function unavailable(reason, searched = []) {
  const error = new Error(`basic-memory unavailable: ${reason}`);
  error.code = BASIC_MEMORY_UNAVAILABLE;
  error.searched = searched;
  return error;
}

/**
 * Resolve how to launch Basic Memory. Pure: no spawn, no file writes.
 * @returns {{available: boolean, command?: string, prefixArgs?: string[], source?: string, reason?: string, searched: string[], projectDir?: string|null}}
 */
export function resolveBasicMemoryCommand(opts = {}) {
  // lookupEnv isolates resolution in tests; otherwise process.env + env
  // overrides, matching the child environment the server will actually see.
  const env = opts.lookupEnv || { ...process.env, ...opts.env };
  const searched = [];
  const add = (label) => searched.push(label);

  const explicit =
    typeof opts.command === "string" && opts.command.trim()
      ? opts.command.trim()
      : null;
  if (explicit) {
    add(`opts.command=${explicit}`);
    const resolved = findOnPath(explicit, env);
    if (!resolved) {
      return {
        available: false,
        reason: `command not found: ${explicit}`,
        searched,
      };
    }
    return { available: true, command: resolved, source: "opts.command", searched };
  }

  const envCommand =
    env.STEROIDS_BASIC_MEMORY_COMMAND || env.BASIC_MEMORY_COMMAND;
  if (envCommand) {
    add(`env=${envCommand}`);
    const resolved = findOnPath(envCommand, env);
    if (!resolved) {
      return {
        available: false,
        reason: `env command not found: ${envCommand}`,
        searched,
      };
    }
    return { available: true, command: resolved, source: "env", searched };
  }

  for (const name of ["basic-memory", "bm"]) {
    add(`PATH:${name}`);
    const resolved = findOnPath(name, env);
    if (resolved) return { available: true, command: resolved, source: "PATH", searched };
  }

  const home = homeOf(opts, env);
  const venvNames = isWindows ? ["basic-memory.exe", "bm.exe"] : ["basic-memory", "bm"];
  for (const root of [
    opts.projectDir && path.resolve(opts.projectDir),
    env.STEROIDS_BASIC_MEMORY_PROJECT_DIR,
    env.BASIC_MEMORY_PROJECT_DIR,
    path.join(home, "Projects", "basic-memory"),
    path.join(home, "basic-memory"),
    path.join(home, ".local"),
  ].filter(Boolean)) {
    for (const name of venvNames) {
      for (const candidate of [
        path.join(root, ".venv", "bin", name),
        path.join(root, "bin", name),
      ]) {
        add(candidate);
        try {
          if (fs.statSync(candidate).isFile()) {
            return { available: true, command: candidate, source: "venv", searched };
          }
        } catch {
          /* next candidate */
        }
      }
    }
  }

  // uv is a launcher, not the server. --offline keeps the join honest: if the
  // project env is not already synced, uv fails instead of reaching the network.
  if (opts.useUv !== false) {
    add("PATH:uv");
    const uv = findOnPath("uv", env);
    const projectDir = defaultProjectDir(opts, env);
    if (uv && projectDir) {
      return {
        available: true,
        command: uv,
        prefixArgs: ["run", "--offline", "--project", projectDir, "basic-memory"],
        source: "uv-offline",
        projectDir,
        searched,
      };
    }
  }

  return {
    available: false,
    reason:
      "no basic-memory executable found (set STEROIDS_BASIC_MEMORY_COMMAND or install the local project)",
    searched,
  };
}

function normalizeArgs(value) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.some((a) => typeof a !== "string")) {
    throw new Error("basicMemoryConfig: args must be an array of strings");
  }
  return [...value];
}

function normalizeEnv(value) {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("basicMemoryConfig: env must be an object");
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, val]) => [String(key), String(val)]),
  );
}

/**
 * Build a ServerRegistry stdio config for Basic Memory.
 * Throws an Error with code BASIC_MEMORY_UNAVAILABLE when the binary is absent.
 *
 * @param {object} [opts]
 * @param {string} [opts.command] explicit executable
 * @param {string[]} [opts.args] full argv after the command (default: ["mcp"])
 * @param {Record<string,string>} [opts.env] child env overrides (wins over process.env)
 * @param {string} [opts.cwd]
 * @param {string} [opts.project] value for `mcp --project <name>`
 * @param {boolean} [opts.strictProject] add --strict-project (requires project)
 * @param {number} [opts.timeoutMs] per-request timeout (default 60000)
 * @param {string} [opts.name] registry name (default basic-memory)
 * @param {string} [opts.projectDir] basic-memory checkout for venv/uv lookup
 * @param {boolean} [opts.useUv] allow the uv --offline fallback (default true)
 * @param {Record<string,string>} [opts.lookupEnv] environment used for lookup only
 * @returns {Record<string, unknown>}
 */
export function basicMemoryConfig(opts = {}) {
  if (opts.transport && opts.transport !== "stdio") {
    throw new Error(
      `basicMemoryConfig: only stdio is supported for the join (got ${opts.transport})`,
    );
  }
  const resolved = resolveBasicMemoryCommand(opts);
  if (!resolved.available) {
    throw unavailable(resolved.reason, resolved.searched);
  }
  if (opts.strictProject && !opts.project) {
    throw new Error("basicMemoryConfig: strictProject requires project");
  }

  const explicitArgs = normalizeArgs(opts.args);
  const serverArgs = explicitArgs ?? [...BASIC_MEMORY_DEFAULT_ARGS];
  if (opts.project) serverArgs.push("--project", String(opts.project));
  if (opts.strictProject) serverArgs.push("--strict-project");
  const args = [...(resolved.prefixArgs || []), ...serverArgs];

  const env = normalizeEnv(opts.env);
  // Basic Memory's stdio command starts a background self-update thread. Pin it
  // off by default so a join never reaches the network; callers can override.
  if (env.BASIC_MEMORY_AUTO_UPDATE === undefined) {
    env.BASIC_MEMORY_AUTO_UPDATE = "false";
  }

  const name =
    typeof opts.name === "string" && opts.name.trim()
      ? opts.name.trim()
      : BASIC_MEMORY_NAME;
  const timeoutMs =
    Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : 60000;

  const config = {
    name,
    description:
      "Basic Memory joined over MCP stdio (AGPL-3.0; protocol only, no code copied)",
    transport: "stdio",
    command: resolved.command,
    args,
    env,
    capabilities: { tools: true, resources: true, prompts: true },
    requestTimeout: timeoutMs,
    source: resolved.source,
  };
  if (opts.cwd) config.cwd = path.resolve(opts.cwd);
  if (resolved.projectDir) config.projectDir = resolved.projectDir;
  return config;
}

/** Availability report for a status call. Never spawns. */
export function basicMemoryStatus(opts = {}) {
  try {
    const config = basicMemoryConfig(opts);
    return {
      ok: true,
      available: true,
      name: config.name,
      command: config.command,
      args: config.args,
      source: config.source,
      projectDir: config.projectDir ?? null,
      reason: null,
    };
  } catch (error) {
    return {
      ok: false,
      available: false,
      name: BASIC_MEMORY_NAME,
      command: null,
      args: null,
      source: null,
      projectDir: null,
      reason: error?.message ?? String(error),
      code: error?.code ?? null,
      searched: error?.searched ?? [],
    };
  }
}

/**
 * Register Basic Memory in a ServerRegistry without connecting.
 * Returns {ok:false, reason} instead of throwing when unavailable.
 */
export function registerBasicMemory(registry, opts = {}) {
  if (!registry || typeof registry.register !== "function") {
    return { ok: false, available: false, reason: "registry.register is required" };
  }
  let config;
  try {
    config = basicMemoryConfig(opts);
  } catch (error) {
    return {
      ok: false,
      available: false,
      name: BASIC_MEMORY_NAME,
      reason: error?.message ?? String(error),
      code: error?.code ?? null,
      searched: error?.searched ?? [],
    };
  }
  const connection = registry.register(config);
  return { ok: true, available: true, name: config.name, config, connection };
}

/**
 * Register and connect. A failed handshake is reported, not retried or faked.
 * The caller owns the registry and should `shutdown()` it when done.
 */
export async function connectBasicMemory(registry, opts = {}) {
  const registered = registerBasicMemory(registry, opts);
  if (!registered.ok) return registered;
  try {
    await registry.connect(registered.name);
  } catch (error) {
    return {
      ...registered,
      ok: false,
      connected: false,
      reason: `connect failed: ${error?.message ?? error}`,
    };
  }
  return {
    ...registered,
    ok: true,
    connected: true,
    server: registry.get(registered.name),
  };
}

/** One JSON-RPC request with a fresh id; throws the server's error object. */
export async function mcpRequest(client, method, params = {}) {
  if (!client || typeof client.send !== "function") {
    throw new Error("mcpRequest: client.send is required");
  }
  const response = await client.send({
    jsonrpc: "2.0",
    id: uuidv4(),
    method,
    ...(params && Object.keys(params).length ? { params } : {}),
  });
  if (response?.error) {
    const error = new Error(
      response.error.message || JSON.stringify(response.error),
    );
    if (response.error.code !== undefined) error.code = response.error.code;
    error.data = response.error.data;
    throw error;
  }
  return response?.result ?? {};
}

/**
 * List a paginated MCP collection (`resources/list`, `prompts/list`, ...).
 * A method-not-found (-32601) is reported as unsupported rather than an error,
 * so servers without that capability still snapshot honestly.
 */
export async function listMcpItems(client, method, key, opts = {}) {
  const maxItems = Math.min(
    Math.max(Number.isFinite(Number(opts.maxItems)) ? Number(opts.maxItems) : 500, 1),
    5000,
  );
  const items = [];
  let cursor;
  let truncated = false;
  let pages = 0;
  while (true) {
    if (pages++ > 100) {
      truncated = true;
      break;
    }
    let result;
    try {
      result = await mcpRequest(client, method, cursor ? { cursor } : {});
    } catch (error) {
      if (error?.code === -32601) {
        return { supported: false, items: [], truncated: false };
      }
      throw error;
    }
    const page = Array.isArray(result?.[key]) ? result[key] : [];
    for (const item of page) {
      if (items.length >= maxItems) {
        truncated = true;
        break;
      }
      items.push(item);
    }
    if (truncated) break;
    cursor = result?.nextCursor;
    if (!cursor) break;
  }
  return { supported: true, items, truncated };
}

/** Read one MCP resource; returns the spec `contents` array. */
export async function readMcpResource(client, uri) {
  if (typeof uri !== "string" || !uri) {
    throw new Error("readMcpResource: uri is required");
  }
  const result = await mcpRequest(client, "resources/read", { uri });
  return Array.isArray(result?.contents) ? result.contents : [];
}

/** Call one MCP tool; returns the raw result object. */
export async function callMcpTool(client, name, args = {}) {
  if (typeof name !== "string" || !name) {
    throw new Error("callMcpTool: tool name is required");
  }
  return mcpRequest(client, "tools/call", { name, arguments: args });
}

/** Join a config, run `fn`, always disconnect. */
export async function withMcpServer(config, fn, opts = {}) {
  const { ServerRegistry } = await import("./server-registry.mjs");
  const registry = opts.registry || new ServerRegistry();
  registry.register(config);
  try {
    await registry.connect(config.name);
    return await fn(registry.get(config.name), registry);
  } finally {
    try {
      await registry.shutdown();
    } catch {
      /* best-effort cleanup */
    }
  }
}
