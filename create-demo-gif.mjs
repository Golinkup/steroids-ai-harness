#!/usr/bin/env node
/**
 * create-demo-gif.mjs — Create 30s demo GIF showing harness v0.0.2 in action
 * Uses harness-shot.mjs for screenshots + ffmpeg for GIF creation
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOME = process.env.HOME || os.homedir();
const SHOT_DIR = path.join(HOME, "HARNESS-SHOTS");
const DEMO_DIR = path.join(HOME, "HARNESS-DEMO-GIF");
const HARNESS_ROOT = process.env.HARNESS_ROOT || path.dirname(fileURLToPath(import.meta.url));
const HARNESS_RUN = path.join(HARNESS_ROOT, "harness/run.mjs");
const NODE = "node";

function fail(message) {
  process.stderr.write(`❌ ${message}\n`);
  process.exit(1);
}

function log(message) {
  process.stdout.write(`🎬 ${message}\n`);
}

function runCmd(cmd, args, options = {}) {
  const fullCmd = `${cmd} ${args.join(" ")}`;
  log(`Running: ${fullCmd}`);
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: 60000,
    cwd: options.cwd || HARNESS_ROOT,
    env: { ...process.env, ...options.env },
    ...options,
  });
  // Some commands (doctor, gate) return exit code 1 in expected scenarios (VM unreachable)
  // Only fail on actual errors (exit code > 1 or stderr with actual error)
  if (result.status > 1 || (result.status === 1 && result.stderr && result.stderr.toString().includes("Error"))) {
    const err = result.stderr?.toString().slice(0, 500) || result.error?.message || "unknown error";
    fail(`Command failed: ${fullCmd}\n${err}`);
  }
  return result.stdout?.toString().trim() || "";
}

function captureShot(label, sizes = []) {
  const sizeArgs = sizes.map(s => `${s.width}x${s.height}`).join(" ");
  const cmd = [NODE, path.join(HOME, "harness-shot.mjs"), "screen", label, ...sizes.map(s => `${s.width}x${s.height}`)];
  const result = runCmd(cmd[0], cmd.slice(1));
  try {
    return JSON.parse(result);
  } catch {
    fail(`Failed to parse shot output: ${result}`);
  }
}

function wait(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function main() {
  log("🎬 Creating demo GIF for Steroids AI Harness v0.0.2");
  
  fs.mkdirSync(DEMO_DIR, { recursive: true });
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  const frames = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  // Demo sequence: each frame captures a key harness feature
  const sequence = [
    {
      label: "01-context",
      desc: "Harness context injection",
      cmd: [NODE, HARNESS_RUN, "context"],
      waitMs: 1500,
    },
    {
      label: "02-doctor",
      desc: "Doctor diagnosis (JSON)",
      cmd: [NODE, HARNESS_RUN, "doctor", "--json"],
      waitMs: 2000,
    },
    {
      label: "03-gate",
      desc: "Local gate verdict",
      cmd: [NODE, HARNESS_RUN, "gate"],
      env: { HARNESS_LOCAL_GATE: "1" },
      waitMs: 1500,
    },
    {
      label: "04-graph-init",
      desc: "Graph engine init",
      cmd: [NODE, HARNESS_RUN, "graph", "init", "--task", "demo-1", "--goal", "test graph engine", "--session", "12345678-1234-4123-8123-123456789012"],
      waitMs: 1500,
    },
    {
      label: "05-graph-plan",
      desc: "Graph plan steps",
      cmd: [NODE, HARNESS_RUN, "graph", "plan", "build context", "discover tools", "execute", "verify", "gate", "--session", "12345678-1234-4123-8123-123456789012"],
      waitMs: 1500,
    },
    {
      label: "06-graph-run",
      desc: "Graph execution",
      cmd: [NODE, HARNESS_RUN, "graph", "run", "--max-steps", "10", "--session", "12345678-1234-4123-8123-123456789012"],
      waitMs: 3000,
    },
    {
      label: "07-tools-search",
      desc: "Progressive tool discovery",
      cmd: [NODE, HARNESS_RUN, "tools", "search", "--query", "read files"],
      waitMs: 1500,
    },
    {
      label: "08-tools-schema",
      desc: "Tool schema inspection",
      cmd: [NODE, HARNESS_RUN, "tools", "schema", "--tool", "context"],
      waitMs: 1500,
    },
    {
      label: "09-tools-call",
      desc: "Tool execution",
      cmd: [NODE, HARNESS_RUN, "tools", "call", "--tool", "context", "--args", '{}'],
      waitMs: 1500,
    },
    {
      label: "10-memory",
      desc: "4-layer memory stats",
      cmd: [NODE, HARNESS_RUN, "memory", "stats"],
      waitMs: 1500,
    },
    {
      label: "11-mcp",
      desc: "MCP surface (tools meta)",
      cmd: [NODE, HARNESS_RUN, "tools", "meta"],
      waitMs: 1500,
    },
    {
      label: "12-status",
      desc: "One-line health check",
      cmd: [NODE, HARNESS_RUN, "status"],
      waitMs: 1000,
    },
  ];

  log(`📸 Capturing ${sequence.length} frames...`);

  for (let i = 0; i < sequence.length; i++) {
    const step = sequence[i];
    log(`Frame ${i + 1}/${sequence.length}: ${step.desc}`);
    
    try {
      // Run the command
      const output = runCmd(step.cmd[0], step.cmd.slice(1), { env: step.env });
      
      // Wait for output to appear
      wait(step.waitMs);
      
      // Capture screenshot
      const sizes = [
        { width: 1440, height: 900 },  // Desktop
        { width: 390, height: 844 },   // Mobile
      ];
      const shot = captureShot(`${stamp}-${step.label}`, sizes);
      
      frames.push({
        label: step.label,
        desc: step.desc,
        desktop: shot.shots.find(s => s.width === 1440)?.path || shot.path,
        mobile: shot.shots.find(s => s.width === 390)?.path || shot.path,
      });
      
      log(`✅ Captured: ${shot.path}`);
    } catch (e) {
      log(`⚠️ Frame ${i + 1} failed: ${e.message}`);
    }
  }

  // Create GIF from desktop frames
  log("🎞️ Creating GIF from frames...");
  
  const desktopFrames = frames.map(f => f.desktop).filter(Boolean);
  if (desktopFrames.length === 0) {
    fail("No frames captured");
  }

  // Check if ffmpeg is available
  const ffmpegCheck = spawnSync("which", ["ffmpeg"], { encoding: "utf8" });
  if (ffmpegCheck.status !== 0) {
    log("⚠️ ffmpeg not found - skipping GIF creation");
    log("📦 Install ffmpeg to create demo GIF: brew install ffmpeg (macOS) or apt-get install ffmpeg (Linux)");
    log("📁 Frames saved to HARNESS-SHOTS and HARNESS-DEMO-GIF directories");
    
    // Still copy the first frame as demo.png for docs
    const docsPng = path.join(HARNESS_ROOT, "docs/demo.png");
    fs.copyFileSync(desktopFrames[0], docsPng);
    log(`📁 First frame copied to docs: ${docsPng}`);
    
    // Still create concat files for manual ffmpeg use
    const concatFile = path.join(DEMO_DIR, "concat.txt");
    fs.writeFileSync(concatFile, desktopFrames.map(f => `file '${f}'\nduration 0.5`).join("\n"));
    log(`📄 Concat file for manual GIF creation: ${concatFile}`);
    log(`🎬 Run manually: ffmpeg -f concat -safe 0 -i ${concatFile} -vf "fps=2,palettegen" palette.png && ffmpeg -f concat -safe 0 -i ${concatFile} -i palette.png -lavfi "paletteuse" demo.gif`);
    
    return;
  }
  
  // ffmpeg is available - proceed with GIF creation
  const gifPath = path.join(DEMO_DIR, `demo-${stamp}.gif`);
  const palettePath = path.join(DEMO_DIR, "palette.png");
  
  runCmd("ffmpeg", [
    "-y",
    "-framerate", "2",
    "-i", desktopFrames[0],
    "-vf", "palettegen=stats_mode=diff",
    palettePath,
  ]);

  const concatFile = path.join(DEMO_DIR, "concat.txt");
  fs.writeFileSync(concatFile, desktopFrames.map(f => `file '${f}'\nduration 0.5`).join("\n"));
  
  runCmd("ffmpeg", [
    "-y",
    "-f", "concat",
    "-safe", "0",
    "-i", concatFile,
    "-i", palettePath,
    "-lavfi", "paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
    "-loop", "0",
    gifPath,
  ]);
  
  if (!fs.existsSync(gifPath)) {
    fail(`GIF not created at ${gifPath}`);
  }

  const mobileFrames = frames.map(f => f.mobile).filter(Boolean);
  if (mobileFrames.length > 0) {
    const mobileGifPath = path.join(DEMO_DIR, `demo-mobile-${stamp}.gif`);
    const mobileConcatFile = path.join(DEMO_DIR, "concat-mobile.txt");
    fs.writeFileSync(mobileConcatFile, mobileFrames.map(f => `file '${f}'\nduration 0.5`).join("\n"));
    
    runCmd("ffmpeg", [
      "-y",
      "-f", "concat",
      "-safe", "0",
      "-i", mobileConcatFile,
      "-i", palettePath,
      "-lavfi", "paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
      "-loop", "0",
      mobileGifPath,
    ]);
    
    log(`📱 Mobile GIF: ${mobileGifPath}`);
  }

  const docsGif = path.join(HARNESS_ROOT, "docs/demo.gif");
  fs.copyFileSync(gifPath, docsGif);
  
  log(`✅ Demo GIF created: ${gifPath}`);
  log(`📁 Copied to docs: ${docsGif}`);
  log(`📊 Frames: ${desktopFrames.length} desktop, ${mobileFrames.length} mobile`);
  
  // Print summary
  console.log("\n🎬 Demo GIF Summary:");
  console.log("====================");
  frames.forEach((f, i) => {
    console.log(`${String(i + 1).padStart(2)}  ${f.desc}`);
  });
}

try {
  main();
} catch (e) {
  fail(e?.message ?? String(e));
}