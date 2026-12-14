// Context hygiene: keep the model's attention budget small and the handoff lossless.
// Injected into every agent-loop model call via the context hook.

import fs from 'node:fs';
import path from 'node:path';
import { activeState } from '../../evals/harness-score.mjs';

const AUDIT = path.join(process.env.HOME || '/home/TWIG', '.opencode-audit.jsonl');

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
  id: 'context-hygiene',
  async setup(ctx) {
    try { fs.appendFileSync(AUDIT, `${JSON.stringify({ ts: new Date().toISOString(), kind: 'plugin-loaded', id: 'context-hygiene' })}\n`); } catch { /* no-op */ }
    await ctx.session.hook('context', (event) => {
      // No pinned task: stay silent (the CLI context prints "no task pinned").
      try { if (!activeState(event.sessionID ?? null).active) return; } catch { /* legacy global */ }
      event.system.push({ type: 'text', text: RULE });
    });
  },
};
