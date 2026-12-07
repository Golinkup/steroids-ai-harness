// ctx-shim.mjs — an OpenCode-2-shaped plugin context for a plain CLI process.
//
// The six plugins in ./plugins were written for OpenCode's plugin runtime:
// their default export is { id, setup(ctx) } and they register hooks on
// ctx.session / ctx.permission / ctx.tool / ctx.event. OpenCode is not running
// when Steroids calls them, so this shim implements just enough of that surface
// for the hooks to register and for their collected output to be read back.
//
// What cannot survive the port, by construction:
//   - ctx.session.wait() has no live session, so it resolves immediately and
//     completion-loop's re-prompt loop (which polls that waiter) never fires.
//     The gate TEXT is still produced; the automatic "keep going" turn is not.
//   - ctx.session.prompt() is a no-op: this process cannot inject a turn.
//     session.live is false so plugins skip their re-prompt loops entirely
//     instead of spinning and logging queue rows a live runtime would deliver.
//   - ctx.event.subscribe() never yields: there is no event stream to observe,
//     so observability's usage rows and laya-advisor's "after" classification
//     do not run from here.

const idle = { sessionID: "steroids", prompt: { text: "" } };

/** An async iterable that yields nothing and ends only when aborted. */
async function* silentStream(signal) {
  await new Promise((resolve) => {
    if (!signal) return resolve();
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", resolve, { once: true });
  });
  // The stream is intentionally empty; this keeps it a generator (it is
  // consumed with `for await`) without yielding any values.
  yield* [];
}

export function createCtx({ sessionID = idle.sessionID } = {}) {
  const hooks = { context: [], prompt: [], "context.after": [] };
  const permission = [];
  const tool = [];

  const ctx = {
    session: {
      // No live tab behind this process: re-prompt loops must not run here.
      live: false,
      hook: async (name, fn) => {
        (hooks[name] ??= []).push(fn);
      },
      wait: async () => {},
      prompt: async () => {},
      create: async () => ({ id: sessionID }),
      remove: async () => {},
      context: async () => [],
      switchModel: async () => {},
    },
    permission: {
      hook: async (_name, fn) => {
        permission.push(fn);
      },
    },
    tool: {
      hook: async (_name, fn) => {
        tool.push(fn);
      },
    },
    event: { subscribe: ({ signal } = {}) => silentStream(signal) },
    model: { default: async () => "steroids/deepseek-v4.1-flash" },
    experimental: { generate: { text: async () => "" } },
  };

  return { ctx, hooks, permission, tool };
}

/** Build the `context` event OpenCode would hand the plugins. */
export function contextEvent({ sessionID = idle.sessionID, model = null } = {}) {
  return { sessionID, model, system: [] };
}

/** Build the `prompt` event. */
export function promptEvent({ sessionID = idle.sessionID, text = "" } = {}) {
  return { sessionID, prompt: { text, files: [] } };
}

/** Call every registered hook, swallowing per-hook failures so one broken
 * plugin cannot take the harness down. Errors are reported on stderr. */
export async function runHooks(list, event, label) {
  for (const fn of list) {
    try {
      await fn(event);
    } catch (error) {
      process.stderr.write(`[harness] ${label} hook failed: ${error?.message ?? error}\n`);
    }
  }
  return event;
}
