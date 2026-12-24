// error-chain.mjs — per-session error tracking to avoid stacking errors
import fs from 'node:fs';
import path from 'node:path';

const HOME = process.env.HOME || '/home/TWIG';
const STATE_DIR = `${HOME}/.steroids/harness/state`;

function statePath(sessionID) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  return path.join(STATE_DIR, `${sessionID}.json`);
}

/**
 * B9: chain the last few failure hypotheses into one actionable line.
 * Pure: entries may be strings or objects with hypothesis/cause/detail/summary.
 * Consecutive duplicates are collapsed; the result names the order with "->".
 */
export function combineFailureChain(entries = [], { limit = 3 } = {}) {
  const clean = [];
  for (const entry of Array.isArray(entries) ? entries : [entries]) {
    let text = '';
    if (typeof entry === 'string') text = entry.trim();
    else if (entry && typeof entry === 'object') {
      text = String(entry.hypothesis ?? entry.cause ?? entry.detail ?? entry.summary ?? '').trim();
    }
    if (!text) continue;
    const norm = text.replace(/\s+/g, ' ').slice(0, 200);
    if (clean[clean.length - 1] === norm) continue;
    clean.push(norm);
  }
  const last = clean.slice(-Math.max(1, Number(limit) || 3));
  if (!last.length) return null;
  return `Failure chain (last ${last.length}): ${last.join(' -> ')}`;
}

export function recordToolResult(sessionID, toolName, toolInput, success, errorMsg = '') {
  const p = statePath(sessionID);
  let state = { lastErrorFile: null, lastErrorTime: null, errorCount: 0, lastTool: null };
  try {
    if (fs.existsSync(p)) state = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {}
  // Extract file from input if present
  let file = null;
  try {
    if (typeof toolInput === 'string') {
      const m = toolInput.match(/(?:file|path)\s*[:=]\s*['"]?([^'"\s]+)['"]?/i);
      if (m) file = m[1];
    } else if (toolInput && typeof toolInput === 'object') {
      file = toolInput.file || toolInput.path || toolInput.filename || null;
    }
  } catch {}
  state.lastTool = { name: toolName, file, success, ts: new Date().toISOString() };
  if (!success) {
    state.lastErrorFile = file;
    state.lastErrorTime = new Date().toISOString();
    state.errorCount += 1;
  } else {
    // successful read/grep of the same file resets the error chain
    if (file && file === state.lastErrorFile && (toolName === 'read' || toolName === 'grep' || toolName === 'glob')) {
      state.lastErrorFile = null;
      state.errorCount = 0;
    }
  }
  try {
    fs.writeFileSync(p, JSON.stringify(state, null, 2));
  } catch {}
}

export function shouldBlock(sessionID, toolName, toolInput) {
  const p = statePath(sessionID);
  if (!fs.existsSync(p)) return { block: false };
  let state;
  try { state = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return { block: false }; }
  if (!state.lastErrorFile) return { block: false };
  // Only block write/edit to same file as previous error
  let file = null;
  try {
    if (typeof toolInput === 'string') {
      const m = toolInput.match(/(?:file|path)\s*[:=]\s*['"]?([^'"\s]+)['"]?/i);
      if (m) file = m[1];
    } else if (toolInput && typeof toolInput === 'object') {
      file = toolInput.file || toolInput.path || toolInput.filename || null;
    }
  } catch {}
  if (file && file === state.lastErrorFile && (toolName === 'write' || toolName === 'edit')) {
    return { block: true, reason: `Previous error on ${file}. Diagnose first (read error, inspect code) before editing again.` };
  }
  return { block: false };
}
