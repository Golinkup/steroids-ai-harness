// rules-core.mjs — shared track-keeping rules for OpenCode, Freebuff and Cline
// One source of truth: "one task at a time", reuse before create, no error stacking.
//
// Split in the shape Harness² uses: CORE_RULES is the invariant half (true for
// every repo, never edited per task); rules-domain.md is the domain half and is
// the surface an improvement loop may propose edits to.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const CORE_RULES = `HARNESS RULES (always on):
- ONE TASK AT A TIME: Laya picks the single next action. Do not start new work until the current task is rated complete (>=90). One file, one change, one verification per turn.
- REUSE BEFORE CREATE: before writing a new file/component/function, grep/glob for an existing implementation. Extend or refactor it. Do not create parallel copies.
- NEVER STACK AN ERROR ON TOP OF AN ERROR: after a failed tool call, diagnose first. Read the error, inspect the real code, form one hypothesis, then retry. No blind retries.
- ASK LAYA BEFORE AND AFTER EACH ACTION: the router is local and free. Use it for classification, next-step selection, and skill routing. If the router is unsure, proceed with the smallest verified step.
- PERSIST DECISIONS: write decisions, file paths, commands, open questions, and the next step to ~/PLAN.md and memory. Memory is not enough.
- CONTEXT HYGIENE: keep only the smallest set of high-signal facts in working memory. Just-in-time retrieval over loading whole files.
- ADHD OUTPUT: first line is the next action; number multi-step work; cap lists at 5; concrete time estimates; no preamble, recap, or closer.
- PONTAIL: smallest solution that works, YAGNI, stdlib before dependencies, one line before fifty.
- SECRETS: never list or edit .env*, credentials, secrets, .ssh, .gnupg. Blocked automatically.`;

/** The domain half, read fresh each call so an edit lands without a restart. */
export function domainRules() {
  const file = path.join(path.dirname(new URL(import.meta.url).pathname), "rules-domain.md");
  if (!existsSync(file)) return "";
  try {
    // Drop the editor-facing preamble: only the bullet lines are rules.
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("- "))
      .join("\n")
      .trim();
  } catch {
    return "";
  }
}

export function rulesSnippet({ domain = false } = {}) {
  if (!domain) return CORE_RULES;
  const extra = domainRules();
  return extra ? `${CORE_RULES}\n\nDOMAIN RULES (this repo only):\n${extra}` : CORE_RULES;
}
