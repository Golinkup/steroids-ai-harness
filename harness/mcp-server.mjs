#!/usr/bin/env node
// harness/mcp-server.mjs — MCP stdio server exposing the harness over the
// Model Context Protocol (zero dependencies, JSON-RPC 2.0 over newline-delimited
// stdio). Every harness command registered in run.mjs's built-in server is
// callable with CLI args, plus native skill discovery tools backed by
// harness/core/skills.mjs.
//
// Wire shape follows the MCP 2025-06-18 spec and the patterns in the official
// modelcontextprotocol/servers reference implementations; skill frontmatter
// follows OpenCode/Claude Code SKILL.md layout. Importing this module has no
// side effects (the stdio loop only starts when run directly), so tests can
// import `tools` / `callTool` / `handleRequest`.

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { NODE } from "../node-bin.mjs";
import { discoverSkills, findSkill, recordSkillLoad } from "./core/skills.mjs";
import { ServerRegistry } from "./core/server-registry.mjs";
import {
  basicMemoryConfig,
  basicMemoryStatus,
  callMcpTool,
  listMcpItems,
  readMcpResource,
} from "./core/mcp-client.mjs";

const RUN = fileURLToPath(new URL("./run.mjs", import.meta.url));
const VERSION = (() => {
  try {
    return readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim();
  } catch {
    return "0.0.0";
  }
})();

const defaultHome = () => process.env.HOME || os.homedir();

// One tool per top-level harness command. `args` is passed straight to
// `run.mjs <command>` as an argv array (never through a shell).
const HARNESS_COMMANDS = [
  ["status", "One-line health check, always exit 0", true],
  [
    "context",
    "Print rules + lessons + gate text for injection into an agent context",
    true,
  ],
  ["check", "Enforcement check: exit 2 if blocked (secrets, paths)", true],
  ["lessons", "Mine ledgers into at most 3 evidence-cited rules", true],
  ["gate", "Score gate: exit 1 if below threshold", true],
  [
    "probe",
    "Contrastive probe: run two commands, keep the better TAP/score",
    false,
  ],
  ["compare", "Visual parity score; gate enforces with --require-parity", true],
  ["craft", "REA -> parity -> CRSI SIM handoff", false],
  ["doctor", "Full diagnosis (exit 1 = fail or gate closed)", true],
  [
    "graph",
    "Graph orchestration: init/plan/step/run/checkpoint/resume with 4-layer memory state",
    false,
  ],
  [
    "tools",
    "Progressive tool discovery: search catalog, inspect schema, call tools on demand",
    false,
  ],
  ["memory", "4-layer memory: stats, record, retrieve, consolidate", false],
  [
    "eval",
    "Evaluation harness: code evals, LLM/agent judges, ABC checklist",
    false,
  ],
  ["server", "MCP server registry: list, connect, disconnect, health", false],
  ["rag", "Retrieval toolkit: tokenize, bm25, rrf, chunk, rank, maxsim, embed", false],
  ["model", "Local model-file inspection: gguf, safetensors, tokenizer", true],
  ["executors", "Coding-agent executor registry: list, names, check, build", false],
  ["tripwires", "Safety tripwires: list, check shell/edit actions", true],
  ["protocol", "OpenAI/Anthropic request builders and SSE stream parsers", true],
  ["resume", "Resume an interrupted graph run from its last checkpoint", false],
  [
    "done",
    "Done contract: init/verify/lock/install/hook/loop/status enforcement",
    false,
  ],
  ["evidence", "Real screenshot + Laya check-in -> evidence record", false],
];

const commandTools = HARNESS_COMMANDS.map(
  ([name, description, readOnlyHint]) => ({
    name,
    description: `${description} (runs \`steroids ${name} ...\`; pass CLI arguments in args)`,
    inputSchema: {
      type: "object",
      properties: {
        args: {
          type: "array",
          items: { type: "string" },
          description: `CLI arguments passed to \`steroids ${name}\``,
        },
        cwd: {
          type: "string",
          description: "Working directory (default: the server process cwd)",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint },
  }),
);

const skillTools = [
  {
    name: "skills_list",
    description:
      "List skills discovered from project (.steroids/skills, .agents/skills) and/or deployed global roots. Returns slug, name, description, scope and file path.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["project", "global", "all"],
          description: "Which roots to scan (default: project)",
        },
        query: {
          type: "string",
          description:
            "Case-insensitive filter over slug, name and description",
        },
        limit: {
          type: "number",
          description: "Maximum number of skills to return (default: 50)",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "skill_show",
    description:
      "Show one skill's metadata and SKILL.md body (project roots first, then global roots).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill slug (directory name)" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "skill_load",
    description:
      "Load a skill: returns its SKILL.md body and appends the load to the skill trace so laya-rate can attribute it honestly.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill slug (directory name)" },
        session: {
          type: "string",
          description: "Optional session id to attribute the load to",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
];

const joinTools = [
  {
    name: "basic_memory",
    description:
      "Join Basic Memory over MCP stdio (protocol only; no AGPL code copied). Actions: status (is it installed?), capabilities (tools/resources/prompts), tools/resources/prompts (list), call (invoke a tool), read (read a resource), snapshot (write an evidence JSON with sha256 manifest). Fails closed when the binary is absent or the handshake fails.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "capabilities",
            "tools",
            "resources",
            "prompts",
            "call",
            "read",
            "snapshot",
          ],
          description: "Operation to perform",
        },
        tool: { type: "string", description: "Tool name for action=call" },
        arguments: {
          type: "object",
          description: "Arguments object for action=call",
        },
        uri: { type: "string", description: "Resource URI for action=read" },
        outFile: {
          type: "string",
          description: "Explicit snapshot path for action=snapshot",
        },
        evidenceDir: {
          type: "string",
          description: "Snapshot directory for action=snapshot",
        },
        command: {
          type: "string",
          description:
            "Override basic-memory command (default: env/PATH/venv/uv lookup)",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description:
            "Full argv after the command (default [mcp]; use [fixture.mjs] for a test server)",
        },
        env: {
          type: "object",
          description: "Extra child environment variables (override process.env)",
        },
        project: {
          type: "string",
          description: "Pass --project <name> to `basic-memory mcp`",
        },
        strictProject: {
          type: "boolean",
          description: "Pass --strict-project (requires project)",
        },
        projectDir: {
          type: "string",
          description: "Local basic-memory checkout for venv/uv lookup",
        },
        cwd: { type: "string", description: "Working directory for the server" },
        timeoutMs: { type: "number", description: "Request timeout in ms" },
        maxItems: { type: "number", description: "List/snapshot item cap" },
        maxResourceBytes: {
          type: "number",
          description: "Snapshot resource content cap in bytes",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
];

export const tools = [...commandTools, ...skillTools, ...joinTools];

function harnessCommandNames() {
  return new Set(HARNESS_COMMANDS.map(([name]) => name));
}

function runHarnessCommand(command, args = {}, ctx = {}) {
  const argv = [RUN, command];
  if (args.args !== undefined) {
    if (
      !Array.isArray(args.args) ||
      args.args.some((a) => typeof a !== "string")
    ) {
      return { ok: false, text: "args must be an array of strings" };
    }
    argv.push(...args.args);
  }
  if (args.cwd !== undefined && typeof args.cwd !== "string") {
    return { ok: false, text: "cwd must be a string" };
  }
  const cwd = path.resolve(args.cwd || ctx.cwd || process.cwd());
  const timeout =
    Number(process.env.STEROIDS_MCP_TIMEOUT_MS) || ctx.timeoutMs || 60000;
  const res = spawnSync(ctx.node || NODE, argv, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: process.env,
  });
  if (res.error) {
    const timedOut = res.error.code === "ETIMEDOUT";
    return {
      ok: false,
      text: timedOut
        ? `steroids ${command} timed out after ${timeout}ms`
        : `steroids ${command} failed to start: ${res.error.message}`,
    };
  }
  const stdout = (res.stdout || "").trimEnd();
  const stderr = (res.stderr || "").trimEnd();
  let text = stdout;
  if (stderr) text = text ? `${text}\n${stderr}` : stderr;
  if (!text) text = `steroids ${command} exited ${res.status}`;
  return { ok: res.status === 0, text };
}

function skillSummary(s) {
  return {
    slug: s.slug,
    name: s.name,
    description: s.description,
    allowedTools: s.allowedTools,
    scope: s.scope,
    path: s.path,
  };
}

function callSkillsList(args = {}, ctx = {}) {
  const root = ctx.root || args.cwd || process.cwd();
  const home = ctx.home || defaultHome();
  const scope = ["project", "global", "all"].includes(args.scope)
    ? args.scope
    : "project";
  const limit = Math.min(
    Math.max(Number.isFinite(Number(args.limit)) ? Number(args.limit) : 50, 1),
    500,
  );
  const query =
    typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  let skills = discoverSkills(root, { home, scope });
  if (query) {
    skills = skills.filter((s) =>
      `${s.slug} ${s.name} ${s.description || ""}`
        .toLowerCase()
        .includes(query),
    );
  }
  const total = skills.length;
  return {
    ok: true,
    text: JSON.stringify(
      { root, scope, total, skills: skills.slice(0, limit).map(skillSummary) },
      null,
      2,
    ),
  };
}

function callSkillShow(args = {}, ctx = {}) {
  const name = typeof args.name === "string" ? args.name : "";
  const root = ctx.root || args.cwd || process.cwd();
  const home = ctx.home || defaultHome();
  const skill = findSkill(name, root, { home });
  if (!skill) {
    return {
      ok: false,
      text: `no SKILL.md for "${name}" under project or global skill roots`,
    };
  }
  return {
    ok: true,
    text: JSON.stringify({ ...skillSummary(skill), body: skill.body }, null, 2),
  };
}

function callSkillLoad(args = {}, ctx = {}) {
  const name = typeof args.name === "string" ? args.name : "";
  const root = ctx.root || args.cwd || process.cwd();
  const home = ctx.home || defaultHome();
  const skill = findSkill(name, root, { home });
  if (!skill) {
    return {
      ok: false,
      text: `no SKILL.md for "${name}" under project or global skill roots`,
    };
  }
  const tracePath =
    ctx.tracePath || path.join(home, ".steroids/harness/skill-trace.jsonl");
  const entry = recordSkillLoad(name, {
    session: typeof args.session === "string" ? args.session : "",
    tracePath,
  });
  return {
    ok: true,
    text: JSON.stringify(
      { ...skillSummary(skill), ts: entry.ts, body: skill.body },
      null,
      2,
    ),
  };
}

function boundedJson(value, maxBytes = 64 * 1024) {
  const text = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, "utf8").subarray(0, maxBytes);
  return { text: `${buf.toString("utf8")}\n… truncated`, truncated: true };
}

function basicMemoryOpts(args = {}, ctx = {}) {
  const base = ctx.basicMemory || {};
  const env = { ...base.env };
  if (args.env && typeof args.env === "object" && !Array.isArray(args.env)) {
    for (const [k, v] of Object.entries(args.env)) env[k] = String(v);
  }
  const opts = {
    command: typeof args.command === "string" ? args.command : base.command,
    args: Array.isArray(args.args) ? args.args : base.args,
    env,
    cwd: typeof args.cwd === "string" ? args.cwd : base.cwd,
    project: typeof args.project === "string" ? args.project : base.project,
    strictProject: args.strictProject === true || base.strictProject === true,
    projectDir:
      typeof args.projectDir === "string" ? args.projectDir : base.projectDir,
    useUv: args.useUv === false || base.useUv === false ? false : base.useUv,
    timeoutMs: Number.isFinite(Number(args.timeoutMs))
      ? Number(args.timeoutMs)
      : base.timeoutMs,
    home: base.home,
  };
  if (base.lookupEnv) opts.lookupEnv = base.lookupEnv;
  return opts;
}

async function callBasicMemory(args = {}, ctx = {}) {
  const action =
    typeof args.action === "string" && args.action ? args.action : "status";
  const opts = basicMemoryOpts(args, ctx);
  if (action === "status") {
    const status = basicMemoryStatus(opts);
    return { ok: status.available, text: JSON.stringify(status, null, 2) };
  }
  let config;
  try {
    config = basicMemoryConfig(opts);
  } catch (error) {
    return { ok: false, text: error?.message ?? String(error) };
  }
  const registry = new ServerRegistry();
  registry.register(config);
  try {
    await registry.connect(config.name);
    const server = registry.get(config.name);
    const client = server.client;
    if (action === "capabilities") {
      return {
        ok: true,
        text: JSON.stringify(
          {
            server: {
              name: config.name,
              source: config.source ?? null,
              serverInfo: server.serverInfo ?? null,
              protocolVersion: server.protocolVersion ?? null,
              capabilities: server.capabilities ?? null,
            },
            tools: server.tools,
            resources: server.resources,
            resourceTemplates: server.resourceTemplates ?? [],
            prompts: server.prompts,
            counts: {
              tools: server.tools.length,
              resources: server.resources.length,
              prompts: server.prompts.length,
            },
          },
          null,
          2,
        ),
      };
    }
    if (action === "tools") {
      const list = await listMcpItems(client, "tools/list", "tools", {
        maxItems: args.maxItems,
      });
      if (!list.supported) return { ok: false, text: "tools/list not supported" };
      const items = list.items.map((t) => ({
        name: t.name,
        description: t.description ?? null,
      }));
      return {
        ok: true,
        text: JSON.stringify(
          { server: config.name, tools: items, truncated: list.truncated },
          null,
          2,
        ),
      };
    }
    if (action === "resources") {
      const list = await listMcpItems(client, "resources/list", "resources", {
        maxItems: args.maxItems,
      });
      if (!list.supported) {
        return { ok: false, text: "resources/list not supported" };
      }
      const templates = await listMcpItems(
        client,
        "resources/templates/list",
        "resourceTemplates",
        { maxItems: args.maxItems },
      );
      const items = list.items.map((r) => ({
        uri: r.uri,
        name: r.name ?? null,
        description: r.description ?? null,
        mimeType: r.mimeType ?? null,
      }));
      return {
        ok: true,
        text: JSON.stringify(
          {
            server: config.name,
            resources: items,
            templates: templates.items,
            truncated: list.truncated || templates.truncated,
          },
          null,
          2,
        ),
      };
    }
    if (action === "prompts") {
      const list = await listMcpItems(client, "prompts/list", "prompts", {
        maxItems: args.maxItems,
      });
      if (!list.supported) {
        return { ok: false, text: "prompts/list not supported" };
      }
      const items = list.items.map((p) => ({
        name: p.name,
        description: p.description ?? null,
        arguments: Array.isArray(p.arguments) ? p.arguments : [],
      }));
      return {
        ok: true,
        text: JSON.stringify(
          { server: config.name, prompts: items, truncated: list.truncated },
          null,
          2,
        ),
      };
    }
    if (action === "call") {
      if (typeof args.tool !== "string" || !args.tool) {
        return { ok: false, text: "basic_memory call requires tool" };
      }
      const toolArgs =
        args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? args.arguments
          : {};
      const result = await callMcpTool(client, args.tool, toolArgs);
      const out = boundedJson(result);
      return {
        ok: result?.isError !== true,
        text: out.text,
      };
    }
    if (action === "read") {
      if (typeof args.uri !== "string" || !args.uri) {
        return { ok: false, text: "basic_memory read requires uri" };
      }
      const contents = await readMcpResource(client, args.uri);
      const out = boundedJson({ server: config.name, uri: args.uri, contents });
      return { ok: true, text: out.text };
    }
    if (action === "snapshot") {
      const { snapshotMcpServer } = await import("./evidence.mjs");
      const res = await snapshotMcpServer(registry, {
        serverName: config.name,
        outFile: typeof args.outFile === "string" ? args.outFile : undefined,
        evidenceDir:
          typeof args.evidenceDir === "string" ? args.evidenceDir : undefined,
        maxItems: args.maxItems,
        maxResourceBytes: args.maxResourceBytes,
        now: ctx.now,
      });
      if (!res.ok) return { ok: false, text: `snapshot failed: ${res.reason}` };
      return {
        ok: true,
        text: JSON.stringify(
          {
            file: res.file,
            manifestSha256: res.manifestSha256,
            ts: res.snapshot.ts,
            server: res.snapshot.server.name,
            resources: res.snapshot.resources.length,
            prompts: res.snapshot.prompts.length,
            complete: res.snapshot.complete,
          },
          null,
          2,
        ),
      };
    }
    return { ok: false, text: `unknown basic_memory action ${action}` };
  } catch (error) {
    return { ok: false, text: `basic_memory ${action} failed: ${error?.message ?? error}` };
  } finally {
    try {
      await registry.shutdown();
    } catch {
      /* best-effort cleanup */
    }
  }
}

// Run one MCP tool. ctx is used by tests (root/home/tracePath/cwd); stdio
// callers rely on process.cwd() and HOME.
export async function callTool(name, args = {}, ctx = {}) {
  if (typeof name !== "string" || !name)
    return { ok: false, text: "tool name is required" };
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, text: "arguments must be an object" };
  }
  if (name === "skills_list") return callSkillsList(args, ctx);
  if (name === "skill_show") return callSkillShow(args, ctx);
  if (name === "skill_load") return callSkillLoad(args, ctx);
  if (name === "basic_memory") return callBasicMemory(args, ctx);
  if (harnessCommandNames().has(name))
    return runHarnessCommand(name, args, ctx);
  return { ok: false, text: `unknown tool ${name}` };
}

/** Handle one JSON-RPC message; returns the reply object or null (notifications). */
export async function handleRequest(request, ctx = {}) {
  if (!request || typeof request !== "object" || Array.isArray(request))
    return null;
  const { id, method, params = {} } = request;
  if (id === undefined || String(method || "").startsWith("notifications/"))
    return null;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "steroids-ai-harness", version: VERSION },
      },
    };
  }
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools } };
  if (method === "tools/call") {
    const p = params && typeof params === "object" ? params : {};
    const { ok, text } = await callTool(p.name, p.arguments || {}, ctx);
    return {
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text }], isError: !ok },
    };
  }
  // Advertised minimally so capability discovery (ServerRegistry) completes
  // cleanly; the harness exposes tools, not MCP resources/prompts, for now.
  if (method === "resources/list")
    return { jsonrpc: "2.0", id, result: { resources: [] } };
  if (method === "resources/templates/list") {
    return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
  }
  if (method === "prompts/list")
    return { jsonrpc: "2.0", id, result: { prompts: [] } };
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function startStdio() {
  // A client closing the read end early must not crash the server with EPIPE.
  process.stdout.on("error", (error) => {
    if (error?.code === "EPIPE") process.exit(0);
    throw error;
  });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        })}\n`,
      );
      return;
    }
    chain = chain
      .then(async () => {
        let response;
        try {
          response = await handleRequest(request);
        } catch (error) {
          if (request?.id === undefined) return;
          response = {
            jsonrpc: "2.0",
            id: request.id,
            error: {
              code: -32603,
              message: `Internal error: ${error?.message ?? error}`,
            },
          };
        }
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
      })
      .catch(() => {
        /* keep serving */
      });
  });
}

const invokedDirectly = (() => {
  try {
    if (!process.argv[1]) return false;
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (invokedDirectly) startStdio();
