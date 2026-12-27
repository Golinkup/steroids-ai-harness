// style.mjs — colored vs plain CLI output, driven by NO_COLOR and --plain.
//
// Color is decoration, never data. Rules:
//   - `--plain` (or `--no-color`) always wins: zero ANSI bytes for CI logs.
//   - `NO_COLOR` set to any non-empty value disables color (no-color.org).
//   - `TERM=dumb` disables color.
//   - `--color` or `FORCE_COLOR=1|2|3|true` enables color even off a TTY.
//   - otherwise color is enabled only when stdout is a TTY.
// `createStyler()` wraps common text roles so callers never hand-write escape
// codes; every wrapper is the identity in plain mode.

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

export const CODES = Object.freeze({
  reset: 0,
  bold: 1,
  dim: 2,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  gray: 90,
});

/** Remove ANSI escape sequences from text. */
export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_RE, "");
}

/** Decide color mode from argv/env/stdout. Returns { color, plain, reason }. */
export function detectColorMode({ argv = [], env = process.env, stream = process.stdout } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes("--plain") || args.includes("--no-color")) {
    return { color: false, plain: true, reason: "--plain" };
  }
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return { color: false, plain: true, reason: "NO_COLOR" };
  }
  if (String(env.TERM || "").toLowerCase() === "dumb") {
    return { color: false, plain: true, reason: "TERM=dumb" };
  }
  if (args.includes("--color") || env.FORCE_COLOR === "1" || env.FORCE_COLOR === "2" || env.FORCE_COLOR === "3" || env.FORCE_COLOR === "true") {
    return { color: true, plain: false, reason: args.includes("--color") ? "--color" : "FORCE_COLOR" };
  }
  if (env.FORCE_COLOR === "0") {
    return { color: false, plain: true, reason: "FORCE_COLOR=0" };
  }
  return stream && stream.isTTY
    ? { color: true, plain: false, reason: "tty" }
    : { color: false, plain: true, reason: "not-tty" };
}

/**
 * Build a styler bound to one output decision. Every helper returns a string;
 * in plain mode it returns the input unchanged (no stripping magic — callers
 * can style nested pieces safely because disabled wrappers add nothing).
 */
export function createStyler(options = {}) {
  const mode = detectColorMode(options);
  const wrap = (code) => (text) => (mode.color ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    ...mode,
    enabled: mode.color,
    strip: stripAnsi,
    paint: (code, text) => (mode.color ? `\x1b[${code}m${text}\x1b[0m` : String(text)),
    bold: wrap(CODES.bold),
    dim: wrap(CODES.dim),
    red: wrap(CODES.red),
    green: wrap(CODES.green),
    yellow: wrap(CODES.yellow),
    blue: wrap(CODES.blue),
    magenta: wrap(CODES.magenta),
    cyan: wrap(CODES.cyan),
    gray: wrap(CODES.gray),
    verdict(verdict, text = verdict) {
      const s = String(text);
      if (verdict === "DONE_PASS") return wrap(CODES.green)(s);
      if (verdict === "DONE_FAIL" || verdict === "DONE_TAMPERED") return wrap(CODES.red)(s);
      if (verdict === "DONE_UNVERIFIABLE") return wrap(CODES.yellow)(s);
      return s;
    },
  };
}

/** Convenience: styler from CLI argv (so --plain / --color are honoured). */
export function stylerFor(argv = [], options = {}) {
  return createStyler({ argv, env: options.env ?? process.env, stream: options.stream ?? process.stdout });
}
