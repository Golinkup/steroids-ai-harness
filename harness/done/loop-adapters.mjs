// loop-adapters.mjs — tiny agent preset map for `done loop` (roadmap L7).
//
// `--agent opencode` or `--agent claude` (also `--agent "claude -p"`) expands
// to a real non-interactive CLI invocation. Extra flags can follow the preset
// name, e.g. `--agent "opencode -m provider/model"`. The prompt is passed as
// the command's final argument via `$(cat {prompt_file})`; `done loop`
// substitutes the shell-quoted prompt path for {prompt_file}. The loop still
// injects STEROIDS_PROMPT_FILE, STEROIDS_ATTEMPT and the feedback prompt text,
// and never trusts the agent's exit claim — the contract decides.
//
// Binary override env vars (absolute paths are handy when a hook/daemon has a
// thin PATH): STEROIDS_OPENCODE_BIN, STEROIDS_CLAUDE_BIN. For tests, putting a
// fake binary first on PATH works too.

const PROMPT = '"$(cat {prompt_file})"';

export const AGENT_PRESETS = Object.freeze({
  opencode: {
    description: "OpenCode CLI non-interactive run",
    binaryEnv: "STEROIDS_OPENCODE_BIN",
    defaultBinary: "opencode",
  },
  claude: {
    description: "Claude Code CLI print mode",
    binaryEnv: "STEROIDS_CLAUDE_BIN",
    defaultBinary: "claude",
  },
});

export const AGENT_PRESET_ALIASES = Object.freeze({
  "opencode run": "opencode",
  "claude -p": "claude",
  "claude --print": "claude",
});

export function agentPresetNames() {
  return Object.keys(AGENT_PRESETS);
}

function presetBinary(name, env) {
  const preset = AGENT_PRESETS[name];
  return env[preset.binaryEnv] || preset.defaultBinary;
}

function claudeCommand(env, extra = "") {
  const bin = presetBinary("claude", env);
  const rest = extra.trim();
  const hasPrint = /(^|\s)(-p|--print)(\s|$)/.test(rest);
  const flags = [rest, hasPrint ? "" : "-p", "--permission-mode", "bypassPermissions"]
    .filter(Boolean)
    .join(" ");
  return `${bin} ${flags} ${PROMPT}`;
}

function opencodeCommand(env, extra = "") {
  const bin = presetBinary("opencode", env);
  const rest = extra.trim().replace(/^run(?:\s+|$)/, "");
  return `${bin} run --auto${rest ? ` ${rest}` : ""} ${PROMPT}`;
}

/**
 * Expand a preset spec into a shell command, or return the spec unchanged.
 * Recognized:
 *   opencode | opencode run | opencode <flags>
 *   claude | claude -p | claude --print | claude <flags>
 * Anything containing {prompt_file} or shell control operators is treated as
 * an already-raw command and returned verbatim.
 */
export function resolveAgentCommand(spec, { env = process.env } = {}) {
  const raw = String(spec ?? "").trim();
  if (!raw) return raw;
  if (raw.includes("{prompt_file}") || /[;|&<>`]/.test(raw)) return raw;
  if (AGENT_PRESET_ALIASES[raw]) {
    const name = AGENT_PRESET_ALIASES[raw];
    return name === "claude" ? claudeCommand(env) : opencodeCommand(env);
  }
  if (raw === "opencode") return opencodeCommand(env);
  if (raw === "claude") return claudeCommand(env);
  const open = /^opencode\s+(-[\s\S]*)$/.exec(raw);
  if (open) return opencodeCommand(env, open[1]);
  const claude = /^claude\s+(-[\s\S]*)$/.exec(raw);
  if (claude) return claudeCommand(env, claude[1]);
  return raw;
}

/** Name of the preset a spec expands from, or null for a raw command. */
export function agentPresetName(spec) {
  const raw = String(spec ?? "").trim();
  if (!raw) return null;
  if (AGENT_PRESET_ALIASES[raw]) return AGENT_PRESET_ALIASES[raw];
  if (raw === "opencode" || /^opencode\s+-/.test(raw)) return "opencode";
  if (raw === "claude" || /^claude\s+-/.test(raw)) return "claude";
  return null;
}
