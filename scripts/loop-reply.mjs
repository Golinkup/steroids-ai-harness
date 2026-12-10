// loop-reply.mjs — read the loop agent's reply.
//
// The reply is JSON: {"files": {"relative/path": "content", ...}}. The model
// is told to return nothing else, but it often wraps the object in a markdown
// fence or adds a sentence around it. Those are tolerated. What must NOT be
// "repaired" is a fence inside the file contents: a markdown document the model
// wrote legitimately contains ``` lines, and deleting them would ship a
// document with its code blocks removed.
import path from 'node:path';

// Returns the parsed object, or null when no form of the reply parses.
export function parseReply(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  // Strip ONLY a fence that wraps the whole reply (```json ... ```).
  const wrapped = raw.match(/^```[a-zA-Z]*[ \t]*\n([\s\S]*?)\n```[ \t]*$/);
  const candidates = [];
  if (wrapped) candidates.push(wrapped[1]);
  candidates.push(raw);

  // Text before or after the object is dropped: the object runs from the first
  // brace to the last. (Backslashes are kept as they are — the JSON strings
  // inside are already escaped.)
  const inner = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
  if (inner.startsWith('{') && inner.endsWith('}') && !candidates.includes(inner)) candidates.push(inner);

  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* try the next form */ }
  }
  return null;
}

// Split a reply's files into the ones the agent may write and the ones that
// belong to the task. `inputs` are the paths the runner sealed before the
// agent's first run: the contract, the prompt, the ship plan and any helper
// the contract uses. The runner puts a changed input back in any case; refusing
// it here means the model is told at once instead of finding its change undone.
// Paths are compared without "./" and other spelling differences.
export function splitWrites(files, inputs = []) {
  const sealed = new Set(inputs.map((p) => path.normalize(p)));
  const safe = [];
  const blocked = [];
  for (const [rel, content] of Object.entries(files)) {
    (sealed.has(path.normalize(rel)) ? blocked : safe).push([rel, content]);
  }
  return { safe, blocked };
}
