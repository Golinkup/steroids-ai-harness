// queue-once.mjs — a small "queue one continuation per session" helper.
// The original harness expected this at ~/harness/queue-once.mjs; it is kept
// here so the OpenCode plugins load from a single copy in this repo.
//
// The CLI harness has no live tab (ctx.session.live === false), so `kick`
// records the intent and never blocks. A live OpenCode runtime would call
// ctx.session.prompt(); that method exists on the shim as a no-op.

export function createQueueOnce({
  ctx = null,
  log = () => {},
  cooldownMs = 8000,
  maxReprompts = 3,
  pendingTtlMs = 60000,
} = {}) {
  const pending = new Map();

  function kick(sessionID, state, message) {
    if (!sessionID) return false;
    const now = Date.now();
    const prev = pending.get(sessionID);
    if (prev && now - prev.at < cooldownMs) return false;
    if (prev && prev.count >= maxReprompts) return false;
    const expired = prev && now - prev.at > pendingTtlMs;
    const count = prev && !expired ? prev.count + 1 : 0;
    const row = { message: String(message ?? ""), at: now, count, state: state ?? null };
    pending.set(sessionID, row);
    try { log({ kind: "queue-kick", sessionID, count, message: row.message.slice(0, 200) }); } catch { /* never block */ }
    // Fire-and-forget: a live runtime receives a continuation turn; the CLI
    // shim's prompt is a no-op and returns immediately.
    try { ctx?.session?.prompt?.({ sessionID, parts: [{ type: "text", text: row.message }] })?.catch?.(() => {}); } catch { /* ignore */ }
    return true;
  }

  function drain(sessionID) {
    if (!sessionID) return;
    pending.delete(sessionID);
  }

  function size() {
    return pending.size;
  }

  return { kick, drain, size, pending };
}

export default { createQueueOnce };
