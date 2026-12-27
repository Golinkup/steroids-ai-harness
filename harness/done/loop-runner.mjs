// loop-runner.mjs — async agent spawn for `done loop` (roadmap L2/L3/L7).
//
// Replaces spawnSync with a streaming child so one attempt can:
//   - write stdout+stderr to an attempt log (default) or tee live with --verbose
//   - parse cost lines out of stdout/stderr as they arrive
//   - be killed fail-closed when the wall-clock budget expires
//   - be aborted promptly when another parallel lane already reached DONE_PASS
//
// node: builtins only (evals/deps.test.mjs discipline).

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseCostUsd } from "./loop-core.mjs";

const MAX_PENDING_LINE = 256 * 1024;

function killTree(child, sig) {
  try {
    if (process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, sig);
      return;
    }
  } catch {
    // fall through to direct child kill
  }
  try {
    child.kill(sig);
  } catch {
    // already gone
  }
}

/**
 * Run one agent attempt.
 *
 * @param {object} opts
 * @param {string} opts.cmd shell command (prompt_file already substituted)
 * @param {string} opts.cwd
 * @param {string} opts.prompt prompt text (piped to stdin when usesFile=false)
 * @param {string} opts.promptFile path exposed as STEROIDS_PROMPT_FILE
 * @param {boolean} opts.usesFile true when cmd embeds the prompt path
 * @param {number} opts.attempt 1-based attempt number
 * @param {number} [opts.lane] 1-based lane number when running parallel lanes
 * @param {Record<string,string|undefined>} opts.env
 * @param {string} opts.logFile attempt log destination
 * @param {boolean} [opts.verbose] stream output live as well as logging
 * @param {number} [opts.wallDeadline] epoch ms hard wall (0 = none)
 * @param {AbortSignal} [opts.signal] external cancellation
 */
export function runAgentAttempt({
  cmd,
  cwd,
  prompt,
  promptFile,
  usesFile = false,
  attempt,
  lane,
  laneCount = 0,
  env = process.env,
  logFile,
  verbose = false,
  wallDeadline = 0,
  signal,
}) {
  return new Promise((resolve) => {
    const started = Date.now();
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    let logFd = null;
    try {
      logFd = fs.openSync(logFile, "w");
    } catch {
      logFd = null;
    }
    const writeLog = (text) => {
      if (logFd === null) return;
      try {
        fs.writeSync(logFd, text);
      } catch {
        // logging is best-effort; it must never break the loop
      }
    };
    const closeLog = () => {
      if (logFd === null) return;
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
      logFd = null;
    };

    let settled = false;
    let killReason = null;
    let wallTimer = null;
    let hardTimer = null;
    let child = null;
    let costUsd = 0;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (wallTimer) clearTimeout(wallTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      closeLog();
      resolve({
        exitCode: result.exitCode ?? null,
        signal: result.signal ?? null,
        killedBy: killReason,
        timedOut: killReason === "wall",
        aborted: killReason === "abort",
        budget: killReason === "wall" ? "wall" : null,
        costUsd: Math.round(costUsd * 1e6) / 1e6,
        wallMs: Date.now() - started,
        spawnError: result.spawnError ?? null,
        logFile,
      });
    };

    const kill = (reason) => {
      if (settled || !child) return;
      if (!killReason) killReason = reason;
      killTree(child, "SIGTERM");
      if (!hardTimer) {
        hardTimer = setTimeout(() => {
          if (child) killTree(child, "SIGKILL");
        }, 500);
        hardTimer.unref?.();
      }
    };
    const onAbort = () => kill("abort");

    if (signal?.aborted) {
      killReason = "abort";
      finish({ exitCode: null, signal: null });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    if (wallDeadline > 0) {
      const remaining = wallDeadline - Date.now();
      if (remaining <= 0) {
        killReason = "wall";
        finish({ exitCode: null, signal: null });
        return;
      }
      wallTimer = setTimeout(() => kill("wall"), remaining);
      wallTimer.unref?.();
    }

    const envForChild = {
      ...env,
      STEROIDS_PROMPT_FILE: promptFile,
      STEROIDS_ATTEMPT: String(attempt),
      ...(lane ? { STEROIDS_LANE: String(lane), STEROIDS_LANES: String(laneCount) } : {}),
    };
    if (!lane) delete envForChild.STEROIDS_LANE;

    try {
      child = spawn(cmd, {
        shell: true,
        cwd,
        env: envForChild,
        stdio: [usesFile ? "inherit" : "pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (e) {
      finish({ exitCode: null, signal: null, spawnError: String(e?.message || e) });
      return;
    }

    const pending = { stdout: "", stderr: "" };
    const scanCost = (text) => {
      const v = parseCostUsd(text);
      if (v > costUsd) costUsd = v;
    };
    const onData = (streamName, text) => {
      writeLog(text);
      if (verbose) {
        if (streamName === "stdout") process.stdout.write(text);
        else process.stderr.write(text);
      }
      pending[streamName] += text;
      let idx;
      while ((idx = pending[streamName].indexOf("\n")) >= 0) {
        const line = pending[streamName].slice(0, idx);
        pending[streamName] = pending[streamName].slice(idx + 1);
        scanCost(line);
      }
      if (pending[streamName].length > MAX_PENDING_LINE) {
        pending[streamName] = pending[streamName].slice(-8192);
      }
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => onData("stdout", chunk));
    child.stderr?.on("data", (chunk) => onData("stderr", chunk));
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    if (!usesFile && child.stdin) {
      child.stdin.on("error", () => {});
      try {
        child.stdin.end(String(prompt ?? ""));
      } catch {
        // child may have exited before reading stdin
      }
    }

    child.on("error", (e) => {
      scanCost(pending.stdout);
      scanCost(pending.stderr);
      finish({ exitCode: null, signal: null, spawnError: String(e?.message || e) });
    });
    child.on("close", (code, sig) => {
      scanCost(pending.stdout);
      scanCost(pending.stderr);
      finish({ exitCode: code, signal: sig });
    });
  });
}
