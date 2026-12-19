#!/usr/bin/env node
// agent-sweep.mjs — vendored 2026-12-18 from /tmp/opencode/week24/agent-sweep.mjs
// (that copy is WIP on /tmp and wiped on reboot; this script + agents.schema.json
// are the durable parts. The LEDGER stays ephemeral at DEFAULT_LEDGER — director
// owns it, reconstructible from disk evidence if lost.)
// ORCHESTRATION.md tick step 0: classify every agent in the failure ledger
// against DISK TRUTH (background results can be lost to compaction).
// Exit 0 always (corrupt ledger prints {"error":...}, never crashes); the JSON
// verdict drives director action (re-dispatching failed agents is owner-gated).
// Importable: scripts/watchdog.mjs calls sweepAgents(ledgerPath).
// Usage: node scripts/agent-sweep.mjs [ledgerPath]
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

export const DEFAULT_LEDGER = '/tmp/opencode/week24/agents.json';
export const STALL_MS = 45 * 60 * 1000; // zero-deliverables stall rule
export const VETO_MS = 15 * 60 * 1000; // DB-activity veto window (false-positive fix 2026-12-18)

// Liveness veto: zero-deliverables-at-45min false-positives on slow-but-alive
// agents (proved 2026-12-18: 3 "stalled" waves had DB messages seconds old).
// opencode.db session_message recency is the truth; DB unreadable or unknown
// session -> lastActivityMs() = 0 -> veto inactive -> deliverables-only rule.
const sqliteMod = await import('node:sqlite').catch(() => null);
let liveDb = null;
if (sqliteMod) {
  try {
    liveDb = new sqliteMod.DatabaseSync(join(homedir(), '.local/share/opencode/opencode.db'), { readOnly: true });
  } catch { liveDb = null; }
}
export const lastActivityMs = (sessionId) => {
  if (!liveDb || !sessionId) return 0;
  try {
    const row = liveDb.prepare('SELECT MAX(time_created) AS t FROM session_message WHERE session_id = ?').get(sessionId);
    return row && row.t ? Number(row.t) : 0;
  } catch { return 0; }
};

export function sweepAgents(ledgerPath, now = Date.now()) {
  const ROOT = dirname(ledgerPath);
  const deliverablePresent = (pat) => {
    const full = join(ROOT, pat);
    if (pat.endsWith('/**')) {
      const dir = full.slice(0, -3);
      return existsSync(dir) && readdirSync(dir).length > 0;
    }
    const dir = dirname(full);
    const prefix = pat.slice(pat.lastIndexOf('/') + 1).replace(/\*.*$/, '');
    if (!existsSync(dir)) return false;
    return readdirSync(dir).some((f) => f.startsWith(prefix));
  };
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  const out = { failedStalled: [], landedIncomplete: [], deliverablesReady: [], running: [], inFlight: 0 };
  for (const a of ledger.agents) {
    const missing = (a.expect || []).filter((p) => !deliverablePresent(p));
    const age = now - Date.parse(a.dispatchedAt);
    const st = a.status || '';
    if (st.startsWith('landed')) {
      (missing.length ? out.landedIncomplete : out.deliverablesReady).push({ wave: a.wave, missing });
    } else if (st.startsWith('running')) {
      out.inFlight++;
      if (!missing.length) out.deliverablesReady.push({ wave: a.wave, note: 'running but deliverables present' });
      // stall = ZERO deliverables after 45min; partial presence (staging dirs) = still working;
      // DB message activity within VETO_MS = alive (slow, not stalled)
      else if (age > STALL_MS && missing.length === (a.expect || []).length) {
        const last = lastActivityMs(a.retrySession || a.session);
        if (last && now - last < VETO_MS) out.running.push({ wave: a.wave, ageMin: Math.round(age / 60000), alive: `db-activity ${Math.round((now - last) / 60000)}m ago` });
        else out.failedStalled.push({ wave: a.wave, attempts: a.attempts, ageMin: Math.round(age / 60000), missing });
      }
      else out.running.push({ wave: a.wave, ageMin: Math.round(age / 60000) });
    } else if (st.startsWith('failed')) {
      out.failedStalled.push({ wave: a.wave, attempts: a.attempts, note: st });
    }
  }
  out.belowSixRule = out.inFlight < 6;
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ledgerPath = process.argv[2] || DEFAULT_LEDGER;
  try {
    console.log(JSON.stringify(sweepAgents(ledgerPath), null, 1));
  } catch (e) {
    console.log(JSON.stringify({ error: String(e.message || e) }));
  }
}
