// harness/core/executors.mjs
// Zero-dependency registry of coding-agent CLI executors with honest availability checks.
// Clean-room implementation inspired by C2-agent-clis.md audit: opencode MIT,
// cline Apache-2.0, aider Apache-2.0, claude proprietary/rejected.
// No code copied from any vendor; only real binary probing for availability.

import { statSync, accessSync, constants, readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

// Check if a file is executable by mode bits (no shell invocation)
export function isExecutable(file) {
  try {
    const stat = statSync(file);
    return (stat.mode & constants.S_IXUSR) !== 0;
  } catch {
    return false;
  }
}

// Check if a file is an ELF binary (real executable, not a stub)
export function isRealBinary(file) {
  try {
    const head = readFileSync(file, null);
    return head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46;
  } catch {
    return false;
  }
}

// Resolve a command on PATH (pure fs scan, no child_process)
export function resolveOnPath(cmd, { pathEnv = process.env.PATH } = {}) {
  if (!cmd) return null;
  // Absolute path: check directly
  if (cmd.startsWith("/")) {
    if (existsSync(cmd) && isExecutable(cmd)) return cmd;
    return null;
  }
  // Relative path with ./ or ../: resolve from cwd
  if (cmd.startsWith("./") || cmd.startsWith("../")) {
    const resolved = resolve(cmd);
    if (existsSync(resolved) && isExecutable(resolved)) return resolved;
    return null;
  }
  // Search PATH directories
  const paths = pathEnv ? pathEnv.split(":") : [];
  for (const dir of paths) {
    if (!dir) continue;
    const fullPath = join(dir, cmd);
    if (existsSync(fullPath) && isExecutable(fullPath)) return fullPath;
  }
  return null;
}

// Executor definitions with honest availability checks
const EXECUTORS = {
  opencode: {
    name: "opencode",
    license: "MIT",
    kind: "OPTIONAL-ADAPTER",
    // Verified: /usr/lib/opencode/opencode is real ELF binary v2.5.1
    available: isRealBinary("/usr/lib/opencode/opencode") || isRealBinary("/usr/bin/opencode") || isExecutable("opencode"),
    commandCandidates: ["opencode", "/usr/lib/opencode/opencode", "/usr/bin/opencode"],
    timeoutMs: 120000,
    description: "OpenCode v2.5.1 terminal coding agent (MIT, clean-room port)",
  },
  claude: {
    name: "claude",
    license: "proprietary/no license grant",
    kind: "REJECTED",
    available: false,
    reason: "Claude Code CLI has proprietary license; LICENSE.md grants no permission for code reuse or clean-room implementation",
    timeoutMs: 0,
    description: "Claude Code terminal agent (proprietary, REJECTED)",
  },
  cline: {
    name: "cline",
    license: "Apache-2.0",
    kind: "OPTIONAL-ADAPTER",
    available: existsSync(`${process.env.HOME}/.local/bin/cline`) || existsSync("/usr/bin/cline") || existsSync("/usr/local/bin/cline"),
    commandCandidates: ["cline", `${process.env.HOME}/.local/bin/cline`, "/usr/bin/cline"],
    timeoutMs: 120000,
    description: "Cline terminal agent (Apache-2.0, OPTIONAL-ADAPTER)",
  },
  aider: {
    name: "aider",
    license: "Apache-2.0",
    kind: "OPTIONAL-ADAPTER",
    available: isExecutable("aider"),
    commandCandidates: ["aider"],
    timeoutMs: 120000,
    description: "Aider terminal coding assistant (Apache-2.0, OPTIONAL-ADAPTER)",
    reason: "not installed",
  },
  goose: {
    name: "goose",
    license: "UNKNOWN",
    kind: "REJECTED",
    available: false,
    reason: "empty broken clone; binary not installed",
    timeoutMs: 0,
    description: "Goose agent framework (empty/broken clone, REJECTED)",
  },
};

// Frozen registry for safety
export const REGISTRY = Object.freeze(EXECUTORS);

// Get list of all executor names
export function executorNames() {
  return Object.keys(REGISTRY);
}

// Check if an executor name is valid
export function isValidExecutor(name) {
  return name in REGISTRY;
}

// List all executors with their status
export function listExecutors({ env } = {}) {
  const pathEnv = env?.PATH ?? process.env.PATH;
  return Object.values(REGISTRY).map((ex) => {
    // Re-check availability with provided env
    let available = ex.available;
    let reason = ex.reason;
    if (ex.kind !== "REJECTED" && !ex.available) {
      // Try resolving from PATH
      const resolved = resolveOnPath(ex.commandCandidates[0], { pathEnv });
      if (resolved) {
        available = true;
        reason = undefined;
      }
    }
    return {
      name: ex.name,
      license: ex.license,
      kind: ex.kind,
      available,
      command: available ? ex.commandCandidates[0] : null,
      reason,
      timeoutMs: ex.timeoutMs,
      description: ex.description,
    };
  });
}

// Check a specific executor
export function checkExecutor(name, { env } = {}) {
  if (!isValidExecutor(name)) {
    throw new Error(`Unknown executor: ${name}`);
  }
  const ex = REGISTRY[name];
  if (ex.kind === "REJECTED") {
    return {
      name: ex.name,
      license: ex.license,
      kind: ex.kind,
      available: false,
      command: null,
      reason: ex.reason,
      timeoutMs: ex.timeoutMs,
      description: ex.description,
    };
  }
  const pathEnv = env?.PATH ?? process.env.PATH;
  const resolved = resolveOnPath(ex.commandCandidates[0], { pathEnv }) ??
                   ex.commandCandidates.find(c => c.startsWith("/") && existsSync(c) && isExecutable(c));
  const available = Boolean(resolved);
  return {
    name: ex.name,
    license: ex.license,
    kind: ex.kind,
    available,
    command: available ? resolved : null,
    reason: available ? undefined : "not installed or not executable",
    timeoutMs: ex.timeoutMs,
    description: ex.description,
  };
}

// Build invocation object for an executor
export function buildInvocation(
  name,
  { prompt, promptFile, model, extraArgs = [] } = {},
  { env } = {}
) {
  if (!isValidExecutor(name)) {
    throw new Error(`Unknown executor: ${name}`);
  }
  const ex = REGISTRY[name];
  const status = checkExecutor(name, { env });
  
  if (ex.kind === "REJECTED") {
    throw new Error(`Executor ${name} is REJECTED: ${ex.reason}`);
  }
  if (!status.available) {
    throw new Error(`Executor ${name} is not available: ${ex.reason || "not installed"}`);
  }
  
  const cmd = status.command;
  if (!cmd) {
    throw new Error(`Executor ${name} has no resolved command`);
  }
  
  // Validate prompt requirements
  if (!prompt && !promptFile) {
    throw new Error(`Executor ${name} requires either prompt or promptFile`);
  }
  if (prompt && promptFile) {
    throw new Error(`Executor ${name} requires exactly one of prompt or promptFile, not both`);
  }
  
  const args = [];
  let stdin = null;
  
  // Build args based on executor type
  if (name === "opencode") {
    // opencode run [flags] [<message...>]
    args.push("run");
    if (model) {
      args.push("--model", model);
    }
    if (promptFile) {
      // Read prompt from file and pass as message
      const promptContent = readFileSync(promptFile, "utf8");
      args.push(...promptContent.split("\n"));
    } else if (prompt) {
      args.push(...prompt.split("\n"));
    }
    // For programmatic use, stdin is not needed with positional args
  } else if (name === "claude") {
    // Claude Code: uses stdin for prompts
    stdin = promptFile ? readFileSync(promptFile, "utf8") : prompt;
    args.push("--print");
    args.push("--no-color");
  } else if (name === "cline") {
    // Cline: typically reads from stdin or uses positional args
    if (promptFile) {
      const promptContent = readFileSync(promptFile, "utf8");
      args.push(promptContent);
    } else {
      stdin = prompt;
    }
  } else if (name === "aider") {
    // Aider: reads from stdin
    stdin = promptFile ? readFileSync(promptFile, "utf8") : prompt;
  } else if (name === "goose") {
    // Goose: would need stdin
    stdin = promptFile ? readFileSync(promptFile, "utf8") : prompt;
  }
  
  // Add any extra arguments
  for (const arg of extraArgs) {
    if (Array.isArray(arg)) {
      args.push(...arg);
    } else {
      args.push(arg);
    }
  }
  
  return {
    name,
    command: cmd,
    args,
    stdin,
  };
}

// Default export for convenience
export default {
  isExecutable,
  isRealBinary,
  resolveOnPath,
  executorNames,
  isValidExecutor,
  listExecutors,
  checkExecutor,
  buildInvocation,
  REGISTRY,
};