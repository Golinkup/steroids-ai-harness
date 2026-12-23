#!/usr/bin/env node
// loop-agent.mjs — a real (small) coding agent for `steroids done loop`.
// Brain: z-ai chat (GLM). Contract: the loop verifies its work independently.
// Protocol: read the prompt from STEROIDS_PROMPT_FILE, reply strictly with
// {"files": {"relative/path": "content", ...}} — we write exactly those files.
//
// A retry is not the same prompt again. The runner passes what the verifier
// said about the previous attempt (STEROIDS_PREVIOUS_ERROR) and the files that
// attempt left behind (STEROIDS_PREVIOUS_FILES, one path per line): the model
// sees why it failed and what it wrote, so it can fix the cause.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { parseReply, splitWrites } from "./loop-reply.mjs";
import { wallMs } from "./loop-wall.mjs";

const MAX_PREVIOUS_FILES = 6;
const MAX_PREVIOUS_FILE_BYTES = 8000; // a longer file is named, not quoted

const promptFile = process.env.STEROIDS_PROMPT_FILE;
if (!promptFile) { console.error("loop-agent: STEROIDS_PROMPT_FILE is not set"); process.exit(2); }
let prompt = fs.readFileSync(promptFile, "utf8");

// The files that define the task (sealed by the runner) are named up front, so
// a reply leaves them alone instead of being refused for rewriting them.
const taskInputs = (process.env.STEROIDS_TASK_INPUTS || "").split("\n").map((f) => f.trim()).filter(Boolean);
if (taskInputs.length) {
  prompt += `\n\nThese files belong to the task and must not be in your reply: ${taskInputs.join(", ")}. Write only the files the task asks for.`;
}

const previousError = process.env.STEROIDS_PREVIOUS_ERROR;
if (previousError) {
  prompt += "\n\n## Previous attempt — it FAILED verification\n\n";
  prompt += "This is what the verifier reported about the files as they are now:\n\n";
  prompt += `${previousError}\n`;
  const previousFiles = (process.env.STEROIDS_PREVIOUS_FILES || "").split("\n").map((f) => f.trim()).filter(Boolean);
  for (const rel of previousFiles.slice(0, MAX_PREVIOUS_FILES)) {
    const full = path.resolve(process.cwd(), rel);
    const inside = full.startsWith(process.cwd() + path.sep) && !rel.startsWith("/") && !rel.split(path.sep).includes("..");
    if (!inside || !fs.existsSync(full)) continue;
    const content = fs.readFileSync(full, "utf8");
    if (content.length > MAX_PREVIOUS_FILE_BYTES) {
      prompt += `\nYour previous version of ${rel} is too long to quote here (${content.length} bytes); it is still in the working directory.\n`;
      continue;
    }
    prompt += `\nYour previous version of ${rel}, still in the working directory:\n\`\`\`\n${content}\n\`\`\`\n`;
  }
  prompt += "\nFix the cause the verifier reported. Reply again with the complete corrected files, in the same JSON format as above.";
}

const out = path.join(os.tmpdir(), `loop-agent-resp-${process.pid}.json`);

// The brain can be replaced (LOOP_AGENT_BRAIN: a script run with node, given the
// same arguments), so what the model is told and what is refused on its behalf
// can be tested without a model.
const brain = process.env.LOOP_AGENT_BRAIN;
const args = ["chat", "-p", prompt, "-t", "-o", out];
// The wall must cover the brain's own retry budget and agree with the runner's
// wall around this agent: both come from scripts/loop-wall.mjs.
const BRAIN_WALL_MS = wallMs();
const r = brain
  ? spawnSync(process.execPath, [brain, ...args], { encoding: "utf8", timeout: BRAIN_WALL_MS })
  : spawnSync("z-ai", args, { encoding: "utf8", timeout: BRAIN_WALL_MS });
if (r.status !== 0) { console.error(`loop-agent: z-ai chat failed: ${(r.stderr || r.stdout || "").slice(-400)}`); process.exit(1); }

let payload;
try { payload = JSON.parse(fs.readFileSync(out, "utf8")); } catch { console.error("loop-agent: unreadable response file"); process.exit(1); }
const text = String(payload?.choices?.[0]?.message?.content ?? "").trim();

const plan = parseReply(text);
if (!plan) { console.error(`loop-agent: model did not return parseable JSON. First 200 chars: ${text.slice(0, 200)}`); process.exit(1); }

const files = plan?.files;
if (!files || typeof files !== "object" || Array.isArray(files)) { console.error("loop-agent: no {files:{...}} map in the model's reply"); process.exit(1); }

let written = 0;
// The task's own inputs (STEROIDS_TASK_INPUTS, sealed by the runner) are not
// the agent's to write. A reply that contains one is refused as a whole, so
// the model is told instead of quietly having its change undone.
const { safe, blocked } = splitWrites(files, taskInputs);
if (blocked.length) {
  console.error(`loop-agent: refusing to write ${blocked.map(([rel]) => rel).join(', ')} — those are the task's own inputs; nothing was written. Reply again without them.`);
  process.exit(1);
}
for (const [rel, content] of safe) {
  const safe = path.resolve(process.cwd(), rel);
  if (!safe.startsWith(process.cwd() + path.sep) || rel.startsWith("/") || rel.split(path.sep).includes("..")) {
    console.error(`loop-agent: refusing unsafe path "${rel}"`); process.exit(1);
  }
  // wave-37 (E1): node_modules is the READ-ONLY dep tree the checks run against
  // (ensemble.mjs symlinks it back into every attempt copy, and the worker's
  // workdir IS the real repo). A brain reply writing there reaches the REAL
  // repo's dep tree through the symlink — refuse it at the source, like ../.
  if (rel.split(path.sep)[0] === "node_modules") {
    console.error(`loop-agent: refusing "${rel}" — node_modules is read-only (the shared dep tree); write project files instead`); process.exit(1);
  }
  fs.mkdirSync(path.dirname(safe), { recursive: true });
  fs.writeFileSync(safe, String(content));
  console.error(`loop-agent: wrote ${rel} (${String(content).length} bytes)`);
  written++;
}
console.error(`loop-agent: wrote ${written} file(s); the loop will now verify independently`);
