// cli-color.mjs — tiny ANSI colour helper for the CLI's key verdict/status lines.
//
// Rules:
//   - NO_COLOR set (any value, including empty) or `--plain` anywhere in argv
//     disables colour unconditionally.
//   - FORCE_COLOR=0 disables; FORCE_COLOR (non-zero) enables even when piped.
//   - Otherwise colour is enabled only when stdout is a TTY, so scripts and
//     tests that parse stdout keep seeing plain text by default.
// Zero dependencies: only String wrappers.

export function colorEnabled({ argv = [], env = process.env, stream = process.stdout } = {}) {
  if (argv.includes("--plain")) return false;
  if (Object.prototype.hasOwnProperty.call(env, "NO_COLOR")) return false;
  if (env.FORCE_COLOR === "0") return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") return true;
  return Boolean(stream && stream.isTTY);
}

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

export function stripAnsi(text) {
  return String(text).replace(ANSI_RE, "");
}

export function makeColors(enabled) {
  const wrap = (open, close) => (text) =>
    enabled ? `\u001b[${open}m${String(text)}\u001b[${close}m` : String(text);
  return {
    enabled: Boolean(enabled),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    cyan: wrap(36, 39),
    bold: wrap(1, 22),
    dim: wrap(2, 22),
  };
}

export function createColors(options = {}) {
  return makeColors(colorEnabled(options));
}

/** Colour a verdict token: pass green, fail/tampered red, unknown yellow. */
export function paintVerdict(colors, verdict) {
  const token = String(verdict ?? "");
  if (/^(DONE_PASS|LOCAL_PASS|GATE OPEN|PASS)$/.test(token)) return colors.green(token);
  if (/^(DONE_FAIL|DONE_TAMPERED|LOCAL_FAIL|GATE CLOSED|FAIL)$/.test(token)) return colors.red(token);
  return colors.yellow(token);
}
