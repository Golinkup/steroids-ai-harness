// Local observability: records usage events and prompt turns to JSONL.
// No external service or API key required. Optional Langfuse can be added later.

import fs from 'node:fs';
import path from 'node:path';

const LOG = path.join(process.env.HOME || '/home/TWIG', '.opencode-observability.jsonl');
const MAX_BYTES = 64 * 1024 * 1024; // rotate at 64 MiB; keep one .1 generation

function rotateIfNeeded() {
  try {
    if (fs.statSync(LOG).size > MAX_BYTES) fs.renameSync(LOG, `${LOG}.1`);
  } catch { /* no file yet, or rotation failed — append below still tries */ }
}

function log(row) {
  try {
    rotateIfNeeded();
    fs.appendFileSync(LOG, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
  } catch { /* observability must never break a tool */ }
}

export default {
  id: 'observability',
  async setup(ctx) {
    log({ kind: 'plugin-loaded', id: 'observability' });

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const p = event.properties ?? {};
          const info = p.info ?? p.message ?? null;
          if (!info || typeof info !== 'object') continue;
          const tokens = info.tokens;
          const cost = info.cost;
          if (!tokens && cost === undefined) continue;
          log({
            kind: 'usage',
            type: event.type,
            sessionID: info.sessionID ?? p.sessionID ?? '',
            modelID: info.modelID ?? info.model ?? '',
            tokens,
            cost,
          });
        }
      } catch (err) {
        log({ kind: 'observability-error', message: String(err?.message ?? err).slice(0, 200) });
      }
    })();

    await ctx.session.hook('prompt', (event) => {
      log({
        kind: 'prompt',
        sessionID: event.sessionID ?? '',
        chars: String(event.prompt?.text ?? '').length,
        files: event.prompt?.files?.length ?? 0,
      });
    });

    return () => controller.abort();
  },
};
