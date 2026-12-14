#!/usr/bin/env node
// weak-agent.mjs — scripted weak executor for the dumb-executor pilot.
//
// This is a BEHAVIORAL MODEL of a weak coding model, not a real LLM:
//   attempt 1 (no feedback): plausible-but-incomplete first fix (`naive`)
//   with exact failure feedback: correct fix for the pointed failure (`fix`)
// It can edit only ./sol.js in cwd and always exits 0 ("done") — the point
// of the pilot is what the harness does with that claim.
//
// Usage (matches harness `done loop` agent convention):
//   node weak-agent.mjs "{prompt_file}"     (STEROIDS_PROMPT_FILE also set)
// Prompt must contain a line `TASK_ID: <id>`.
import fs from "node:fs";
import path from "node:path";
import { pilotTask } from "./pilot-tasks.mjs";

const promptPath = process.argv[2] || process.env.STEROIDS_PROMPT_FILE || "";
let prompt = "";
if (promptPath && fs.existsSync(promptPath)) prompt = fs.readFileSync(promptPath, "utf8");
else if (!process.stdin.isTTY) { try { prompt = fs.readFileSync(0, "utf8"); } catch { prompt = ""; } }

const id = (prompt.match(/TASK_ID:\s*(\S+)/) || [])[1];
const task = id ? pilotTask(id) : null;
if (!task) { console.error(`weak-agent: no TASK_ID task found in prompt (got "${id || ""}")`); process.exit(2); }

const attempt = Number(process.env.STEROIDS_ATTEMPT || 1);
const hasFeedback = attempt > 1 || /STEROIDS:|NOT done|FAILED:/.test(prompt);
fs.writeFileSync(path.join(process.cwd(), "sol.js"), hasFeedback ? task.fix : task.naive);
console.log(`weak-agent: ${task.id} attempt=${attempt} feedback=${hasFeedback} -> wrote sol.js (claims done)`);
