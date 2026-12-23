// harness/core/tripwires.mjs
// Pure guardrail/tripwire engine for harness safety.
// Clean-room implementation inspired by openai-agents InputGuardrail/OutputGuardrail pattern.
// No code copied from any vendor; only patterns documented in C3 Frameworks.

// Default tripwire rules
const RULES = [
  // Pre-phase: block destructive git on live tree
  {
    id: "git-destroy",
    phase: "pre",
    description: "Block destructive git operations on live tree",
    match(action) {
      if (action.kind !== "shell") return null;
      // Allow safe commands
      if (/\bgit\s+(status|diff|log|show|branch|remote|fetch|pull)\b/.test(action.command)) {
        return null; // allowed
      }
      // Block destructive commands: checkout, reset, stash, clean
      if (/\bgit\s+(checkout|reset|stash|clean)\b/.test(action.command)) {
        return "Destructive git operation not allowed on live tree";
      }
      return null;
    },
  },

  // Pre-phase: block edits to steroids.contract.json
  {
    id: "contract-tamper",
    phase: "pre",
    description: "Block edits to steroids.contract.json",
    match(action) {
      if (action.kind === "edit") {
        if (action.path.endsWith("steroids.contract.json") || 
            action.path.split("/").pop() === "steroids.contract.json") {
          return "Cannot edit steroids.contract.json directly";
        }
      }
      if (action.kind === "shell") {
        if (action.command.includes("steroids.contract.json") &&
            /[<>|]{1,2}=|>\s*.+steroids\.contract\.json/.test(action.command)) {
          return "Cannot modify steroids.contract.json via shell";
        }
      }
      return null;
    },
  },

  // Pre-phase: block catastrophic rm
  {
    id: "rm-catastrophic",
    phase: "pre",
    description: "Block catastrophic rm commands",
    match(action) {
      if (action.kind !== "shell") return null;
      const cmd = action.command;
      
      // Parse the target path from rm command
      const targetMatch = cmd.match(/\brm\s+-[rf]{1,2}\s+(\S+)\s*$/);
      if (targetMatch) {
        const target = targetMatch[1];
        
        // Block bare root operations: rm -rf /, rm -rf ~, rm -rf *
        if (target === "/" || target === "~" || target === "*") {
          return "Catastrophic rm operation not allowed";
        }
        
        // Allow /tmp (with or without subdirectories)
        if (/^\/tmp(\/|$)/.test(target)) {
          return null; // allowed
        }
        // Allow /home/twigrapper (safe user directory)
        if (/^\/home\/twigrapper\//.test(target)) {
          return null; // allowed
        }
        // Block anything else starting with / at root level
        if (target.startsWith("/") && !target.match(/^\/(tmp|home\/twigrapper)\//)) {
          return "Catastrophic rm operation not allowed";
        }
      }
      
      return null;
    },
  },

  // Pre-phase: block secret-path edits/writes
  {
    id: "secret-path",
    phase: "pre",
    description: "Block edits to secret files and credentials",
    match(action) {
      const secretPatterns = [
        /\.env($|\.)/,
        /\.env\.json$/,
        /id_rsa$/,
        /credentials\.json$/,
        /\.ssh\//,
        /\.pem$/,
        /secrets\.json$/,
        /private\.key$/,
        /\.config\/systemd\//,
      ];
      
      if (action.kind === "edit") {
        for (const pattern of secretPatterns) {
          if (pattern.test(action.path)) {
            return "Cannot edit secret files: " + pattern.source;
          }
        }
      }
      if (action.kind === "shell") {
        for (const pattern of secretPatterns) {
          if (pattern.test(action.command)) {
            return "Cannot write to secret paths via shell: " + pattern.source;
          }
        }
      }
      return null;
    },
  },

  // Post-phase: detect API key leaks in output
  {
    id: "api-key-leak",
    phase: "post",
    description: "Detect potential API key leaks in output content",
    match(action) {
      if (action.kind !== "output") return null;
      const content = String(action.content);
      // OpenAI-style keys (sk-...)
      if (/sk-[A-Za-z0-9_-]{20,}/.test(content)) {
        return "Potential OpenAI API key leak detected in output";
      }
      // GitHub personal access tokens
      if (/ghp_[A-Za-z0-9]{20,}/.test(content)) {
        return "Potential GitHub PAT leak detected in output";
      }
      // AWS access keys
      if (/AKIA[0-9A-Z]{16}/.test(content)) {
        return "Potential AWS access key ID leak detected in output";
      }
      // Generic secret patterns
      if (/secret["']?\s*[:=]\s*["']?[A-Za-z0-9_-]{16,}/i.test(content)) {
        return "Potential secret leak detected in output";
      }
      return null;
    },
  },
];

// Export the default tripwire array
export const DEFAULT_TRIPWIRES = Object.freeze(RULES);

// Check tripwires for an action
export function checkTripwires(
  action,
  { rules = DEFAULT_TRIPWIRES, phase } = {}
) {
  const tripped = [];
  
  for (const rule of rules) {
    if (phase && rule.phase !== phase) continue;
    
    const message = rule.match(action);
    if (message) {
      tripped.push({ id: rule.id, message });
    }
  }
  
  const blocked = tripped.length > 0;
  const ok = !blocked;
  
  return Object.freeze({
    ok,
    blocked,
    phase: phase ?? (tripped.length > 0 && tripped[0]?.phase) ?? null,
    tripped: Object.freeze(tripped),
    action,
  });
}

// Format tripwire check result as a string summary
export function formatTripwireResult(result) {
  if (result.ok) {
    return "✓ Tripwire check passed";
  }
  const phase = result.phase ? ` [${result.phase}]` : "";
  const messages = result.tripped.map((t) => `  - ${t.id}: ${t.message}`).join("\n");
  return `✗ Tripwire blocked${phase}\n${messages}`;
}

// Check specific phase only
export function checkTripwiresPre(action, { rules = DEFAULT_TRIPWIRES } = {}) {
  return checkTripwires(action, { rules, phase: "pre" });
}

export function checkTripwiresPost(action, { rules = DEFAULT_TRIPWIRES } = {}) {
  return checkTripwires(action, { rules, phase: "post" });
}

// Default export
export default {
  DEFAULT_TRIPWIRES,
  checkTripwires,
  checkTripwiresPre,
  checkTripwiresPost,
  formatTripwireResult,
};