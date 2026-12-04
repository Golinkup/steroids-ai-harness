// OpenCode 2 enforcement plugin.
// 1. Deny edits/writes/read of secrets and credential files.
// 2. Append a minimal tool-execution audit row (no arguments, no content).
// No dependencies: V2 reads the default export's { id, setup(ctx) }.

import fs from 'node:fs';
import path from 'node:path';
// One denylist for both worlds: paths here, shell text in auto-rate.mjs.
import { isProtectedPath as isProtected } from '/home/TWIG/.freebuff/harness/denylist.mjs';

const AUDIT = path.join(process.env.HOME || '/home/TWIG', '.opencode-audit.jsonl');

export { isProtected };

function audit(row) {
  try {
    fs.appendFileSync(AUDIT, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
  } catch { /* audit must never break the tool */ }
}

export default {
  id: 'enforcement',
  async setup(ctx) {
    audit({ kind: 'plugin-loaded', id: 'enforcement', version: 2 });

    await ctx.permission.hook('evaluate', (event) => {
      if (!['edit', 'write', 'read'].includes(event.action)) return;
      const hit = (event.resources || []).find(isProtected);
      if (!hit) return;
      event.effect = 'deny';
      event.message = `Blocked by enforcement plugin: ${hit}`;
      audit({ kind: 'deny', action: event.action, resource: hit, sessionID: event.sessionID });
    });

    await ctx.tool.hook('execute.after', (event) => {
      audit({
        kind: 'tool',
        tool: event.tool ?? 'unknown',
        status: event.status ?? 'unknown',
        sessionID: event.sessionID ?? '',
        error: event.status === 'error' ? String(event.error?.message ?? '').slice(0, 200) : undefined,
      });
    });
  },
};
