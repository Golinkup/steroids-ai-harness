// adapters.mjs — D10: thin per-CLI event-shape adapters over decideStop.
//
// decideStop (hook.mjs) is already CLI-agnostic: it reads only input.session_id
// / input.cwd, and the executed contract decides. Every adapter below knows ONE
// CLI's stop/finish event shape and translates both ways:
//
//   raw event  → { session_id, cwd }      (into decideStop — the verdict core)
//   decision   → that CLI's output shape  (out of decideStop)
//
// No decision logic lives here — a verdict is identical for every CLI that
// fires the same event. Adapters are shape translation only.
//
// Shapes pinned per CLI (the CLIs' own hook/notify docs + plugins/opencode/*):
//
//   claude   Stop-hook stdin JSON: { hook_event_name: "Stop", session_id, cwd,
//            transcript_path, ... }. Output is toHookOutput() ({decision:"block"}
//            / {systemMessage}) — the protocol `done hook` has always spoken.
//   opencode session.idle bus event { type: "session.idle", properties: {
//            sessionID } }, or the plugin event shape used by plugins/opencode/*
//            ({ sessionID }). OpenCode fires session.idle when the agent stops
//            generating; a plugin turns a block into a CONTINUATION kick
//            (completion-loop.js queue.kick) — fromDecision's `text` is that.
//   codex    `notify` payload { type: "agent-turn-complete", "turn-id",
//            "last-assistant-message", ... }, handed over as a JSON string or a
//            path to a JSON file in the last argv (cmdHook --payload); the
//            `codex exec --json` JSONL rows wrap the same payload as
//            { msg: { ... } } and are unwrapped here. notify is fire-and-forget
//            (its exit code is ignored), so the decision is returned structured
//            for a `done loop`-style wrapper to consume.
//   gemini   Gemini CLI has no native stop hook. A wrapper (`done loop`, a shim)
//            emits { cli: "gemini", type: "finish", session_id?, cwd? } when the
//            agent exits; the output carries exitCode so a shell wrapper can
//            fail on a block.
//   aider    Aider fires no hooks at all (ROADMAP D10) — the same wrapper shape:
//            { cli: "aider", type: "finish", ... }.
//
// Unknown or foreign events are a no-op: detectAdapter returns null and
// runAdapterStop allows without touching contract state — never an error.
// An unmarked payload (bare stdin JSON, the legacy `done hook` protocol) still
// falls back to claude, so existing installs keep working byte-for-byte.

import { decideStop, toHookOutput } from "./hook.mjs";

const str = (v) => (typeof v === "string" && v ? v : undefined);

/** Output for CLIs whose stop signal is fire-and-forget (codex notify, the
 *  gemini/aider wrappers): a structured verdict + an exit code a shell wrapper
 *  can act on (0 allow, 1 block). */
function structured(d) {
  const block = d.action === "block";
  return {
    block,
    verdict: d.verdict ?? null,
    message: (block ? d.reason : d.message) ?? null,
    exitCode: block ? 1 : 0,
  };
}

export const claude = {
  cli: "claude",
  isStopEvent: (raw) => !!raw && typeof raw === "object"
    && (raw.hook_event_name === "Stop" || raw.hook_event_name === "SessionEnd"
      || ("session_id" in raw && !("type" in raw) && !("cli" in raw))),
  toInput: (raw) => ({ session_id: str(raw.session_id), cwd: str(raw.cwd) }),
  fromDecision: (d) => toHookOutput(d),
};

export const opencode = {
  cli: "opencode",
  isStopEvent: (raw) => !!raw && typeof raw === "object"
    && (raw.type === "session.idle" || ("sessionID" in raw && !("type" in raw) && !("cli" in raw))),
  toInput: (raw) => ({
    session_id: str(raw.properties?.sessionID) ?? str(raw.sessionID) ?? str(raw.session_id),
    cwd: str(raw.properties?.cwd) ?? str(raw.cwd),
  }),
  fromDecision: (d) => ({
    block: d.action === "block",
    verdict: d.verdict ?? null,
    // A block becomes the text the plugin feeds back as a CONTINUATION turn.
    text: d.action === "block" ? (d.reason ?? "steroids: contract not done") : (d.message ?? null),
  }),
};

export const codex = {
  cli: "codex",
  isStopEvent: (raw) => {
    if (!raw || typeof raw !== "object") return false;
    const turnDone = (p) => p && typeof p === "object" && (p.type === "agent-turn-complete" || p.type === "task-complete");
    return str(raw.cli) === "codex" || turnDone(raw) || turnDone(raw.msg);
  },
  toInput: (raw) => {
    const p = raw.msg && typeof raw.msg === "object" ? raw.msg : raw;
    return {
      // notify carries a per-turn id, not a session id; block counting wants a
      // stable key, so the default is "codex" unless a wrapper names a session.
      session_id: str(raw.session_id) ?? str(p.session_id) ?? "codex",
      cwd: str(raw.cwd),
    };
  },
  fromDecision: (d) => structured(d),
};

/** gemini/aider have no native stop event — a wrapper emits { cli, type }. */
const wrapper = (cli) => ({
  cli,
  isStopEvent: (raw) => !!raw && typeof raw === "object" && str(raw.cli) === cli
    && (raw.type === "finish" || raw.type === "stop" || raw.type === undefined),
  toInput: (raw) => ({ session_id: str(raw.session_id) ?? cli, cwd: str(raw.cwd) }),
  fromDecision: (d) => structured(d),
});
export const gemini = wrapper("gemini");
export const aider = wrapper("aider");

export const ADAPTERS = { claude, opencode, codex, gemini, aider };

/** Which CLI fired `raw`? An explicit `cli` field wins; otherwise shape
 *  markers. Returns null for foreign events (a no-op upstream). */
export function detectAdapter(raw) {
  if (!raw || typeof raw !== "object") return null;
  const named = ADAPTERS[str(raw.cli)];
  if (named) return named.isStopEvent(raw) ? named : null;
  if (claude.isStopEvent(raw)) return claude;
  if (opencode.isStopEvent(raw)) return opencode;
  if (codex.isStopEvent(raw)) return codex;
  if (gemini.isStopEvent(raw)) return gemini;
  if (aider.isStopEvent(raw)) return aider;
  return null;
}

/**
 * The full adapter path: raw CLI event → decideStop → that CLI's output.
 *   • explicit `cli` forces the adapter (a wrapper knows what it wrapped);
 *   • otherwise the shape decides, and an unmarked payload falls back to
 *     claude so the legacy `done hook` stdin protocol keeps working;
 *   • a foreign/marked-but-unknown event is a no-op: { applied: false } with
 *     contract state untouched, never an error;
 *   • a decideStop crash fails open with an honest message (cmdHook's rule).
 */
export async function runAdapterStop({ root, raw, cli, verifyCmd, input = {} }) {
  let adapter = cli ? ADAPTERS[cli] ?? null : detectAdapter(raw);
  if (!adapter && !cli && (!raw || typeof raw !== "object" || (!("type" in raw) && !("cli" in raw)))) adapter = claude;
  if (!adapter) return { applied: false, adapter: null, action: "allow", verdict: null, output: {} };
  let decision;
  try {
    decision = await decideStop({ root, input: { ...input, ...adapter.toInput(raw) }, verifyCmd });
  } catch (e) {
    decision = { action: "allow", message: `steroids: hook crashed and is NOT enforcing (${String(e.message).slice(0, 160)})` };
  }
  return { applied: true, adapter: adapter.cli, ...decision, output: adapter.fromDecision(decision) };
}