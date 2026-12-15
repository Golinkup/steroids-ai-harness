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

// Real-model branch (opt-in via STEROIDS_EVAL_MODEL): ask the local proxy
// for a complete sol.js. No API key is sent or read — the proxy injects
// auth server-side. On any failure write NOTHING and exit 3.
const evalModel = (process.env.STEROIDS_EVAL_MODEL || "").trim();
if (evalModel) {
  const solPath = path.join(process.cwd(), "sol.js");
  let currentSol = "";
  try { currentSol = fs.readFileSync(solPath, "utf8"); } catch { currentSol = ""; }
  const fail = (msg) => { console.error(`weak-agent: ${msg}`); process.exit(3); };
  let content = "";
  try {
    const res = await fetch("http://127.0.0.1:4000/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: evalModel,
        temperature: 0,
        stream: false,
        messages: [
          { role: "system", content: "Return ONLY complete sol.js contents, no explanation, no markdown fences." },
          { role: "user", content: prompt + "\n\nCurrent sol.js:\n" + currentSol },
        ],
      }),
      signal: AbortSignal.timeout(240000),
    });
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.text()).slice(0, 500); } catch {}
      fail(`model request failed HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    const data = await res.json().catch(() => null);
    content = String(data?.choices?.[0]?.message?.content ?? "");
  } catch (e) {
    fail(`model request failed: ${e?.message || e}`);
  }
  let code = content.trim();
  if (code.startsWith("```")) {
    code = code.replace(/^```[^\n]*\n?/, "");
    if (code.endsWith("```")) code = code.slice(0, -3);
    code = code.trim();
  }
  if (!code) fail("model returned empty content");
  code = code.replace(/\s+$/, "") + "\n";
  fs.writeFileSync(solPath, code);
  console.log(`weak-agent: model ${evalModel} -> wrote sol.js (claims done)`);
  process.exit(0);
}

const id = (prompt.match(/TASK_ID:\s*(\S+)/) || [])[1];
const task = id ? pilotTask(id) : null;
if (!task) { console.error(`weak-agent: no TASK_ID task found in prompt (got "${id || ""}")`); process.exit(2); }

const attempt = Number(process.env.STEROIDS_ATTEMPT || 1);
const hasFeedback = attempt > 1 || /STEROIDS:|NOT done|FAILED:/.test(prompt);
fs.writeFileSync(path.join(process.cwd(), "sol.js"), hasFeedback ? task.fix : task.naive);
console.log(`weak-agent: ${task.id} attempt=${attempt} feedback=${hasFeedback} -> wrote sol.js (claims done)`);
