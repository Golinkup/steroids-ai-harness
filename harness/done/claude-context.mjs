// claude-context.mjs — Claude Code SessionStart/UserPromptSubmit hook.
// Injects the same steroids context OpenCode sessions already receive
// (rules, mined lessons, SIM failures, gate state) into Claude Code,
// which previously only ever got the Stop hook at the very end.
//
// Protocol (Claude Code 2.x hooks): stdin is one JSON object carrying
// hook_event_name (snake_case, legacy) and
// hookEventName (camelCase, current Claude Code protocol); stdout must be
// exactly one JSON object {"hookSpecificOutput":{"hookEventName":...,
// "additionalContext": "..."}} — plain text also works, never both.
// additionalContext is capped at 10,000 chars by Claude Code; we cap
// at 9,000 and truncate explicitly. Model-visible, not user-visible.
//
// Fail-open by design: any error, timeout risk or empty context means
// "print nothing, exit 0" — a context hook must never block a prompt.
// SessionStart gets the full `run.mjs context` WITHOUT --text: the prompt
// hook's two Vega calls cost ~16s (measured 15.9s with --text vs 0.43s
// without) and their advisory is muted below 60% anyway, so they bought a
// timeout race for nothing. UserPromptSubmit gets a fast local short form
// (domain rules only, no subprocess) so prompts are never delayed.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUN_MJS = path.resolve(HERE, "..", "run.mjs");
const CAP = 9000;

function shortContext() {
  try {
    const rules = fs.readFileSync(path.join(HERE, "..", "core", "rules-domain.md"), "utf8").trim();
    return `Steroids harness context for this project (short form — factual background):\n${rules}\nBefore claiming done, run the project's real checks; green means executed checks passed, not that code was written.`;
  } catch { return ""; }
}

function fullContext() {
  try {
    const r = spawnSync(process.execPath, [RUN_MJS, "context"], {
      encoding: "utf8", timeout: 25000, maxBuffer: 1024 * 1024,
    });
    if (r.status === 0 && r.stdout && r.stdout.trim()) return r.stdout.trim();
  } catch { /* fall through to short form */ }
  return shortContext();
}

async function main() {
  let input = {};
  try {
    if (!process.stdin.isTTY) {
      let s = "";
      process.stdin.setEncoding("utf8");
      for await (const chunk of process.stdin) s += chunk;
      if (s.trim()) input = JSON.parse(s);
    }
  } catch { input = {}; }
  const event = input.hook_event_name || input.hookEventName || process.argv[2] || "SessionStart";
  const text = event === "UserPromptSubmit"
    ? shortContext()
    : fullContext();
  if (!text) return 0;
  const capped = text.length > CAP ? `${text.slice(0, CAP)}\n…(truncated by steroids claude-context)` : text;
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: capped } })}\n`);
  return 0;
}

main().then((code) => process.exit(code), () => process.exit(0));
