// cline-watcher.mjs — watches Cline sessions and resumes below-gate tasks
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HOME = process.env.HOME || '/home/TWIG';
const CORE = path.join(HOME, '.freebuff/harness/core');
const TASK_DIR = path.join(HOME, 'HARNESS-TASKS');
const CLINE = 'cline';
const POLL_MS = 20 * 1000;
const COOLDOWN_MS = 60 * 1000;
const SEEEN = path.join(HOME, '.freebuff/harness/cline-watcher-seen.json');

let gate;
try {
  gate = await import(`${CORE}/gate-core.mjs`);
} catch (e) {}

function readSeen() { try { return JSON.parse(fs.readFileSync(SEEEN, 'utf8')); } catch { return {}; } }
function writeSeen(s) { try { fs.mkdirSync(path.dirname(SEEEN), { recursive: true }); fs.writeFileSync(SEEEN, JSON.stringify(s)); } catch {} }

function ensureTaskForSession(sid) {
  try {
    fs.mkdirSync(TASK_DIR, { recursive: true });
    const file = path.join(TASK_DIR, `${sid}.json`);
    if (fs.existsSync(file)) return;
    const task = { id: `cline-${sid.slice(0,8)}`, goal: `Cline session ${sid}`, sessionID: sid, threshold: 90, status: 'active', taskFile: file, checks: [] };
    fs.writeFileSync(file, JSON.stringify(task, null, 2));
    console.log(`[cline-watcher] Pinned default task for ${sid}`);
  } catch {}
}

function readDbSessions() {
  // Simple heuristic: parse sessions.json or read sessions dir
  const sessionsDir = path.join(HOME, '.cline/data/sessions');
  const sessions = [];
  try {
    for (const f of fs.readdirSync(sessionsDir)) {
      const p = path.join(sessionsDir, f);
      if (fs.statSync(p).isDirectory()) {
        const meta = path.join(p, 'meta.json');
        if (fs.existsSync(meta)) {
          const data = JSON.parse(fs.readFileSync(meta, 'utf8'));
          sessions.push({ id: data.id || f, pid: data.pid, status: data.status, interactive: data.interactive });
        }
      }
    }
  } catch {}
  return sessions;
}

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function resumeSession(sid) {
  try {
    const state = gate?.activeState ? gate.activeState(sid) : null;
    if (!state?.active) return;
    if (!state.below) return;
    const prompt = `CONTINUATION (Laya gate ${state.score}/${state.threshold} below threshold): Continue working. One task at a time, reuse before create, no error stacking. Next action only.`;
    console.log(`[cline-watcher] Resuming ${sid} with continuation`);
    // Spawn cline resume in background
    spawnSync(CLINE, ['--id', sid, '--yolo', '--json', prompt], { stdio: 'ignore' });
  } catch {}
}

async function loop() {
  const seen = readSeen();
  const sessions = readDbSessions();
  for (const s of sessions) {
    if (s.interactive) continue;
    ensureTaskForSession(s.id);
    const last = seen[s.id] || 0;
    if (Date.now() - last < COOLDOWN_MS) continue;
    if (isPidAlive(s.pid)) { 
      seen[s.id] = Date.now(); writeSeen(seen); continue; 
    }
    await resumeSession(s.id);
    seen[s.id] = Date.now();
    writeSeen(seen);
  }
}

setInterval(loop, POLL_MS);
loop();
