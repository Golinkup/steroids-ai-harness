// Context hygiene: keep the model's attention budget small and the handoff lossless.
// Injected into every agent-loop model call via the context hook.
//
// B10: the plugin also records its own metrics so `doctor` can surface them:
// every load and every injection appends one audit row (same file/shape the
// enforcement plugin uses), and an in-process counter answers getMetrics()
// without reading the file. Doctor reads the audit log — the durable record.

import fs from 'node:fs';
import path from 'node:path';
import { activeState } from '../../evals/harness-score.mjs';

export const AUDIT = path.join(process.env.HOME || '/home/TWIG', '.opencode-audit.jsonl');
export const PLUGIN_ID = 'context-hygiene';

// In-process metrics (this runtime's view; the audit file is the durable one).
const metrics = {
  loadedAt: null,
  injections: 0,
  lastInjectionAt: null,
  lastSessionID: null,
  skippedNoTask: 0,
};

export function getMetrics() {
  return {
    plugin: PLUGIN_ID,
    loaded: metrics.loadedAt !== null,
    loadedAt: metrics.loadedAt,
    injections: metrics.injections,
    lastInjectionAt: metrics.lastInjectionAt,
    lastSessionID: metrics.lastSessionID,
    skippedNoTask: metrics.skippedNoTask,
  };
}

function audit(row) {
  try { fs.appendFileSync(AUDIT, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`); } catch { /* audit must never break the hook */ }
}

const RULE = [
  'CONTEXT HYGIENE (always on):',
  '- Keep only the smallest set of high-signal facts in working memory.',
  '- Before compaction, persist decisions, exact file paths, commands, open questions and the next step to ~/PLAN.md and memory.',
  '- After compaction, discard raw tool output; keep decisions and unresolved bugs.',
  '- Prefer just-in-time retrieval (glob/grep/read) over loading whole files or dumps.',
  '- If a tool surface offers many similar tools, use the narrowest one and say which.',
  'ALWAYS ON (owner preference):',
  '- ADHD output: first line is the next action; number multi-step work; cap lists at 5; concrete time estimates; no preamble, recap, or closer.',
  '- Ponytail approach: smallest solution that works, YAGNI, standard library before dependencies, one line before fifty.',
].join('\n');

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    metrics.loadedAt = new Date().toISOString();
    audit({ kind: 'plugin-loaded', id: PLUGIN_ID });
    await ctx.session.hook('context', (event) => {
      // No pinned task: stay silent (the CLI context prints "no task pinned").
      try { if (!activeState(event.sessionID ?? null).active) { metrics.skippedNoTask += 1; return; } } catch { /* legacy global */ }
      event.system.push({ type: 'text', text: RULE });
      metrics.injections += 1;
      metrics.lastInjectionAt = new Date().toISOString();
      metrics.lastSessionID = event.sessionID ?? null;
      audit({ kind: 'context-injected', id: PLUGIN_ID, sessionID: event.sessionID ?? '' });
    });
  },
};
