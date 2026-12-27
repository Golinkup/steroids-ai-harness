// json-output.mjs — one deterministic JSON output mode for every CLI command.
//
// "Machine-readable" is not just valid JSON: two runs of the same command on
// the same state must emit the same key order, and a diff of stdout must show
// only changed values, never reordered keys. canonicalize() sorts keys
// recursively (including nested objects inside arrays) so that holds everywhere
// emitJson() is used. Arrays keep their order: element order is data.

/**
 * Deep-copy a JSON-like value with object keys sorted lexicographically.
 * Follows JSON.stringify's value semantics: undefined object properties are
 * dropped, undefined array items become null, toJSON() is honoured, and
 * circular structures throw instead of looping forever.
 */
export function canonicalize(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
    return value;
  }
  if (typeof value.toJSON === "function") return canonicalize(value.toJSON(), seen);
  if (seen.has(value)) throw new TypeError("Converting circular structure to JSON");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const next = canonicalize(item, seen);
        return next === undefined ? null : next;
      });
    }
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const next = canonicalize(value[key], seen);
      if (next !== undefined) out[key] = next;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Pretty JSON (default 2-space indent) with stable, alphabetically sorted keys. */
export function stableStringify(value, space = 2) {
  return JSON.stringify(canonicalize(value), null, space);
}

/** Single-line JSON for machine consumers, stable key order, trailing newline. */
export function stableJsonLine(value) {
  return `${JSON.stringify(canonicalize(value))}\n`;
}

/** Print a JSON document with stable key order through `write` (default stdout). */
export function emitJson(value, { write = (s) => process.stdout.write(s), space = 2 } = {}) {
  write(`${stableStringify(value, space)}\n`);
}

/** True when `argv` asks for JSON output (`--json` or `--json=...`). */
export function wantsJson(argv = []) {
  return argv.some((a) => a === "--json" || (typeof a === "string" && a.startsWith("--json=")));
}

/** Parse `--json` out of argv, returning { json, rest } where rest is untouched. */
export function splitJsonFlag(argv = []) {
  const rest = [];
  let json = false;
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else rest.push(arg);
  }
  return { json, rest };
}
