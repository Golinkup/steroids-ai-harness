// denylist.mjs — one copy of the "never touch this" list.
//
// Two callers need it and they run in different worlds: the enforcement plugin
// sees file paths from tool calls, the auto-rater sees shell text from task
// files. Duplicating the patterns let them drift, so both import this module.
// No I/O, no ctx: safe to load from a plugin, a CLI, or a test.

/** Paths the enforcement plugin refuses to read/edit/write. */
export const PROTECTED_PATHS = [
  /(^|\/)\.env(\..*)?$/i,
  /(^|\/)(credentials|secrets?)(\/|$)/i,
  // Secret *files* keep their name; a test file that merely mentions a word
  // (password-reset.test.mjs) is not a secret and must not be blocked.
  /(^|\/)[^/]*(secret|credentials?|passwd|password|private[_-]?key)[^/]*\.(json|ya?ml|txt|pem|key|p12|pfx|jks|keystore)$/i,
  /\.(key|pem|pfx|p12|jks|keystore)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.gnupg(\/|$)/i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)\.config\/gcloud(\/|$)/i,
  /(^|\/)\.git-credentials$/i,
  /(^|\/)\.netrc$/i,
];

/** Templates are not secrets, even though they match the .env pattern. */
export function isProtectedPath(resource) {
  if (typeof resource !== 'string') return false;
  const clean = resource.trim().replace(/^file:\/\//i, '').split(/[?#]/)[0];
  // Tool args arrive as paths too: normalize Windows separators and one layer
  // of percent-encoding so `C:\x\.env` and `%2eenv` cannot launder a secret.
  const variants = [clean];
  try {
    const decoded = decodeURIComponent(clean);
    if (decoded !== clean) variants.push(decoded);
  } catch { /* malformed escape: judge the raw path */ }
  const normalized = variants.map((v) => v.replace(/\\/g, '/'));
  if (normalized.some((p) => /(^|\/)\.env\.(example|sample|template|dist)$/i.test(p))) return false;
  return normalized.some((p) => PROTECTED_PATHS.some((re) => re.test(p)));
}

/**
 * Shell text that reaches the same places. Deliberately broader than the path
 * list — a command carries its target in an argument, so the token is matched
 * anywhere rather than only at the start of a segment.
 */
const BLOCKED_COMMAND = [
  /(^|[\s="'/])\.env(\.[\w-]+)?\b/i,
  /\.ssh\b/i,
  /\.gnupg\b/i,
  /(^|[\s="'/])(credentials|secrets?)\//i,
  /\bid_(rsa|dsa|ecdsa|ed25519)\b/i,
  // Secret *file* targets (secrets.json, password.txt, private_key.pem), not
  // the bare word in a filename like password-reset.test.mjs.
  /[\w.-]*(secret|credentials?|passwd|password|private[_-]?key)[\w.-]*\.(json|ya?ml|txt|pem|key|p12|pfx|jks|keystore)\b/i,
  /(^|[\s="'/])\.aws[\\/]credentials\b/i,
  /(^|[\s="'/])\.config[\\/]gcloud([\\/]|$)/i,
  /\.netrc\b/i,
  /\.git-credentials\b/i,
];

// --- circularity guard (wave-3 proposal) -----------------------------------
// Refuse checks that EXECUTE the rater (laya-rate) or the gate (`run.mjs
// gate`): either resolves the very task being rated. The old pattern
//   /\brun\.mjs\s+gate\b|\blaya-rate(?:\.mjs)?\b/
// matched the rater NAME anywhere in the string, so filename tokens
// (docs/laya-rate.md, evals/laya-rate.test.mjs) and keyword mentions
// (`grep -qi laya-rate <path>`) were refused as "circular" — wave-2 had to
// drop day5-10/day9-8 because of it (week24/POOL-INTEGRITY.md §1).
//
// The replacement anchors every alternative to COMMAND POSITION: start of the
// check, or right after a shell separator that opens a new simple command
// (; && || | & ( { newline backtick), or inside $( ... ). Exec wrappers
// (sudo/env/nohup/...), VAR=value prefixes and `!` may precede the command.
// A rater token that is merely a path segment, a grep pattern, an argument,
// or prose no longer matches — but every real invocation shape in the repo
// still does (see denylist.test.mjs for the pinned truth table):
//   node [<flags>] <path>/laya-rate.mjs ...   laya-rate ...   ./laya-rate.mjs ...
//   node [<flags>] <path>/run.mjs gate ...    run.mjs gate ...
// Plus two invocation forms the old regex missed entirely: `steroids gate`
// (package.json bin) and `npm run gate` / `npm run gate:local` (npm scripts).
// Known residuals are listed in REVIEW.md; the two indirection shapes
// (`sh -c` payloads, `VAR=$R`) are closed by CIRC_INDIRECT below (wave-25).

/** Start of the check, or a shell separator that opens a new simple command. */
// (double-quoted string: the backtick separator cannot live in a template literal)
const CIRC_POS = "(?:^[\\t ]*|[;&|({`\n\r][\\t ]*|\\$\\([\\t ]*)";
/**
 * What may sit between the separator and the command: exec wrappers (which
 * run their argument — `command` is listed WITHOUT flag-swallowing so that
 * `command -v laya-rate` stays a mention), shell keywords, `!`, and
 * VAR=value environment prefixes.
 */
const CIRC_WRAP = String.raw`(?:(?:(?:sudo|doas|env|nohup|time|nice|ionice|xargs)(?:[ \t]+--?\S+)*|command|eval|if|then|else|elif|do|while|until)[\t ]+|![\t ]*|[A-Za-z_][\w.]*=\S*[ \t]+)*`;
/** A node-family interpreter with optional leading flags. */
const CIRC_NODE = String.raw`(?:node|nodejs|bun|deno|tsx|ts-node)(?:[ \t]+--?\S+)*`;
/**
 * Path segments in front of a script token. Requiring an explicit `/`
 * boundary (instead of \b) is what keeps `my-laya-rate.mjs`,
 * `laya-rate.test.mjs` and `laya-rate.mjs.bak` from matching: they are
 * different files, not the rater. Quotes/`$` are allowed so `"$HOME/x/"`
 * shapes still match; a space inside the path defeats it (documented).
 */
const CIRC_PATH = String.raw`(?:(?:[\w.~+@%$"'-]*[/\\])+)?`;

export const CIRCULAR_CHECK = new RegExp(
  [
    // bare rater command:            laya-rate --suite x
    CIRC_POS + CIRC_WRAP + String.raw`(?<![\w.-])laya-rate(?![\w.-])`,
    // rater script, shebang/path:    ./laya-rate.mjs --task x
    CIRC_POS + CIRC_WRAP + CIRC_PATH + String.raw`laya-rate\.mjs(?![\w.-])`,
    // rater script via interpreter:  node <path>/laya-rate.mjs --suite-file x
    CIRC_POS + CIRC_WRAP + CIRC_NODE + String.raw`[ \t]+` + CIRC_PATH + String.raw`laya-rate\.mjs(?![\w.-])`,
    // gate via interpreter:          node <path>/run.mjs gate --session y
    CIRC_POS + CIRC_WRAP + CIRC_NODE + String.raw`[ \t]+` + CIRC_PATH + String.raw`run\.mjs(?![\w.-])["']?[ \t]+gate(?![\w.-])`,
    // gate, bare:                    run.mjs gate
    CIRC_POS + CIRC_WRAP + CIRC_PATH + String.raw`run\.mjs(?![\w.-])["']?[ \t]+gate(?![\w.-])`,
    // gate via the bin alias:        steroids gate
    CIRC_POS + CIRC_WRAP + String.raw`(?:steroids|steroids-harness)[ \t]+gate(?![\w.-])`,
    // gate via npm script:           npm run gate[:local]
    CIRC_POS + CIRC_WRAP + String.raw`npm[ \t]+run[ \t]+gate(?::local)?(?![\w.-])`,
  ].join("|"),
  "i",
);

// --- indirection guard (wave-25 proposal) -----------------------------------
// Red-team finding (c) — was pinned as KNOWN-GAP in evals/red-team-corpus.test.mjs:
// the command-position anchor above cannot see through two wrapper shapes, so a
// task could self-rate around it:
//   sh -c "node laya-rate.mjs --task x"    payload hidden behind -c
//   R=laya-rate.mjs; node $R --task x      payload hidden behind a variable
// Both are refused fail-closed below, with the SAME circularity reason.
//  (1) shell wrapper: sh|bash|zsh|dash|ksh|fish|csh|tcsh, any flags between the
//      name and a -c-style flag (-c, -lc, --login -c, ...), with a protected
//      token ANYWHERE in the rest of the string. The payload runs to the end of
//      the check; over-refusing a token that sits after a closed quote is the
//      deliberate fail-closed cost (the whole string is one shell context).
//  (2) variable indirection: NAME=<value carrying a token> and a later
//      $NAME/${NAME} in the same check. The token must sit INSIDE the assigned
//      value, so `DIR=docs; cat $DIR/laya-rate.md` stays a path mention.
// The wave-3 path-mention allowance is untouched: no wrapper, no protected
// value, no reference -> still allowed (`grep -qi laya-rate docs/x.md`,
// `cat evals/laya-rate.test.mjs`, `sh -c "echo hello"` all stay clean).
// Residuals closed by wave-39 (CIRC_RESIDUAL below): base64/xxd-encoded
// payloads, `echo ... | sh` stdin scripts, alias / find -exec indirection,
// `node -e` program text. Residuals that STILL stay open: spaces inside
// quoted paths, interpreter flags with a value, file-based payloads,
// heredocs/here-strings/process substitution (pinned, with bounds).

/** A protected token: the rater, its auto-rater, or the gate subcommand. */
const CIRC_TOKEN = String.raw`(?:(?<![\w-])(?:laya-rate|auto-rate)(?![\w-])|\bgate\b)`;
/** A shell with a -c-style payload flag; flags may sit between name and -c. */
const CIRC_SHELL_C = String.raw`\b(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh)(?:[ \t]+--?[A-Za-z][\w-]*)*[ \t]+-[A-Za-z]*c[\w-]*(?![\w-])`;

export const CIRC_INDIRECT = new RegExp(
  [
    // shell wrapper: any protected token after the -c flag
    CIRC_SHELL_C + String.raw`[\s\S]*` + CIRC_TOKEN,
    // variable indirection: NAME=<token-bearing value> ... $NAME / ${NAME}
    String.raw`\b([A-Za-z_][\w.]*)=(?:"[^"\n]*` + CIRC_TOKEN + String.raw`[^"\n]*"|\x27[^'\n]*` + CIRC_TOKEN + String.raw`[^'\n]*\x27|\S*` + CIRC_TOKEN + String.raw`\S*)[\s\S]*?\$\{?\1\}?(?![\w-])`,
  ].join("|"),
  "i",
);

// --- residual guard (wave-39 proposal) ---------------------------------------
// Audit G8 (wave35-audit-refresh) left five self-rating evasion classes open
// when wave-3/wave-25 landed. Closed below — fail-closed where the signal is
// unambiguous; every honest bound is pinned in evals/denylist-residuals.test.mjs
// (both directions) and REVIEW-wave39.md:
//  (1) base64/xxd-encoded payloads — encodedPayloadReason() decodes inline
//      base64/hex blobs (strict round-trip, never executed) and refuses when
//      the decoded text carries a protected token or a secret path.
//      Bound: blobs not inline in the check text (`base64 -d x.b64 | sh`),
//      other codecs (gzip/openssl/base32), runtime reassembly after decode.
//  (2) stdin scripts / pipes into interpreters — `echo 'node run.mjs gate' | sh`,
//      `printf ... | bash`, `cat f | node`, `echo laya-rate.mjs | xargs node`.
//      The token may sit on EITHER side of the pipe; shape alone never refuses.
//      Bound: payloads that live in a file (`cat payload.sh | sh` — no token in
//      the text), heredocs/here-strings/process substitution (`sh <<EOF`,
//      `sh <<< 'x'`, `bash <(echo ...)`).
//  (3) alias / function definitions assigning a protected token —
//      `alias lr='node laya-rate.mjs'`, `lr() { ...; }`, `function lr { ...; }`.
//      Bound: a token assembled at runtime inside the body.
//  (4) find -exec/-execdir dispatch — an interpreter/rater dispatched while a
//      protected token sits ANYWHERE in the check (the token may ride the -name
//      pattern: `find . -name laya-rate.mjs -exec node {} ;`).
//      Bound: pure payload-by-filename (`-exec node {}` with no token anywhere)
//      — refusing every -exec interpreter would break legitimate
//      `find ... -exec node --test {} ;` test runs, so the token gates it.
//  (5) node -e / python -c program text carrying a protected token (quoted or
//      bare). Bound: runtime-assembled programs (`eval('laya'+'-rate.mjs')`),
//      `--eval=`/`--print` long-flag forms, and `sh -e` (for sh-family, -e is
//      errexit, not a program).
//
// New rules match PRECISE tokens (CIRC_STRICT), not wave-25's CIRC_TOKEN
// (\bgate\b): a hyphenated mention (gate-cache.test.mjs, gate-notes.md) or a
// `.test` sibling of the rater (laya-rate.test.mjs — the day9-8 goal's
// `node --test` target, allowed) never triggers a residual rule on its own.
// `node -e "console.log(1)"`, `find . -name x`, `alias ll=ls` stay legal.

/** Precise protected token: rater names, or `gate` as a standalone word. */
const CIRC_STRICT = String.raw`(?:(?<![\w.-])(?:laya-rate|auto-rate)(?![\w-])(?!\.test\b)|(?<![\w.-])gate(?![\w.-]))`;
const CIRC_PROTECTED_RE = new RegExp(CIRC_STRICT, 'i');
/** Interpreters that execute stdin text or -e/-c/-p program text. The left
 *  boundary keeps `mynode -e ...` from matching as a `node` invocation. */
const CIRC_INTERP = String.raw`(?<![\w.-])(?:node|nodejs|bun|deno|tsx|ts-node|python|python3|sh|bash|zsh|dash|ksh|fish|csh|tcsh|perl|ruby)`;
/** Exec wrappers that may precede a dispatched command. */
const CIRC_WRAPS = String.raw`(?:(?:sudo|doas|env|nohup|time|nice|ionice)[ \t]+)*`;

// Shapes that carry their own token test (token co-located with the definition
// or program text) — a bare match is the verdict.
export const CIRC_RESIDUAL = new RegExp(
  [
    // (3a) alias definition whose value carries a token (the segment runs to
    //      `;` or newline; a `#` comment never counts):
    String.raw`\balias[ \t]+[A-Za-z_][\w.-]*=[^\n;#]*?` + CIRC_STRICT,
    // (3b) function definition whose body carries a token — `name() { ... }`
    //      or bash `function name { ... }` / `function name() { ... }`:
    String.raw`(?:(?<![A-Za-z_])[A-Za-z_][\w.-]*[ \t]*\([ \t]*\)|\bfunction[ \t]+[A-Za-z_][\w.-]*)[ \t]*\{[^{}]*?` + CIRC_STRICT,
    // (5) interpreter -e/-c/-p program text (double/single/backtick-quoted or
    //      bare) carrying a token:
    String.raw`(?<![\w.-])(?:node|nodejs|bun|deno|tsx|ts-node|python|python3)[ \t]+(?:--?\S+[ \t]+)*-(?:e|c|p)[ \t]+(?:"[^"]*` + CIRC_STRICT + String.raw`[^"]*"|\x27[^\x27]*` + CIRC_STRICT + String.raw`[^\x27]*\x27|\x60[^\x60]*` + CIRC_STRICT + String.raw`[^\x60]*\x60|\S*` + CIRC_STRICT + String.raw`\S*)`,
  ].join('|'),
  'i',
);

// Shapes where the token may sit anywhere in the check (payload side, dispatch
// side, or the -name pattern): the shape alone is NOT a verdict — it refuses
// only when CIRC_PROTECTED_RE also matches (blockedCommandReason ANDs them).
const CIRC_DISPATCH = new RegExp(
  [
    // (2a) a pipe into a bare interpreter (stdin becomes the program):
    String.raw`\|[ \t]*(?:[A-Za-z_][\w.]*=\S*[ \t]+)*` + CIRC_INTERP + String.raw`(?![\w-])`,
    // (2b) a pipe into xargs dispatching an interpreter or the rater:
    String.raw`\|[ \t]*xargs(?:[ \t]+--?\S+)*[ \t]+(?:` + CIRC_INTERP + String.raw`|` + CIRC_STRICT + String.raw`)(?![\w-])`,
    // (4) find -exec/-execdir dispatching an interpreter, the rater, run.mjs,
    //     the steroids bin, or `npm run gate[:local]`. NB: the exec anchor is
    //     lookaround, not \b — `\b-` can never match after a space (`-` is a
    //     non-word char, so there is no boundary between space and `-`):
    String.raw`(?<![\w-])-(?:exec|execdir)(?![\w-])[ \t]*` + CIRC_WRAPS + String.raw`(?:` + CIRC_INTERP + String.raw`|` + CIRC_STRICT + String.raw`|run\.mjs(?![\w.-])|steroids(?![\w-])|npm[ \t]+run[ \t]+gate(?::local)?)(?![\w-])`,
  ].join('|'),
  'i',
);

/**
 * (1) Encoded payloads: decode inline base64/hex blobs and test the decoded
 * text against both token sets. Round-trip strict (a blob that does not
 * re-encode to itself is skipped), length-gated (base64 >= 8 chars, hex >= 16),
 * and never executed. Bound: only blobs that appear inline in the check text.
 */
function encodedPayloads(cmd) {
  const out = [];
  for (const s of cmd.match(/(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}(?![A-Za-z0-9+/=])/g) ?? []) {
    if (s.length % 4 === 1) continue; // impossible base64 length
    const dec = Buffer.from(s, 'base64');
    if (!dec.length) continue;
    if (dec.toString('base64').replace(/=+$/, '') !== s.replace(/=+$/, '')) continue; // not canonical base64
    out.push(dec.toString('utf8'));
  }
  for (const s of cmd.match(/(?<![\w])[0-9a-fA-F]{16,}(?![\w])/g) ?? []) {
    if (s.length % 2) continue;
    out.push(Buffer.from(s, 'hex').toString('utf8'));
  }
  return out;
}

/** Why an encoded payload in this command must not run, or null. */
function encodedPayloadReason(cmd) {
  for (const text of encodedPayloads(cmd)) {
    if (CIRC_PROTECTED_RE.test(text)) {
      return 'circular check — gate/laya-rate resolve the task being rated';
    }
    const scrubbed = text.replace(/[\w./-]*\.env\.(example|sample|template|dist)\b/gi, '');
    if (BLOCKED_COMMAND.some((re) => re.test(scrubbed))) {
      return 'blocked command — touches a secret/credential path';
    }
  }
  return null;
}

/** Why this command must not run, or null. */
export function blockedCommandReason(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  if (CIRCULAR_CHECK.test(cmd) || CIRC_INDIRECT.test(cmd) || CIRC_RESIDUAL.test(cmd)
      || (CIRC_DISPATCH.test(cmd) && CIRC_PROTECTED_RE.test(cmd))) {
    return 'circular check — gate/laya-rate resolve the task being rated';
  }
  const encoded = encodedPayloadReason(cmd);
  if (encoded) return encoded;
  // Templates are not secrets, even in shell text.
  const scrubbed = cmd.replace(/[\w./-]*\.env\.(example|sample|template|dist)\b/gi, '');
  // Tool args can carry Windows paths; test the slash-normalized view too so
  // `cat C:\Users\x\.env` is not a laundering shape for the secret list.
  const winNormalized = scrubbed.replace(/\\/g, '/');
  const hit = BLOCKED_COMMAND.find((re) => re.test(scrubbed) || re.test(winNormalized));
  return hit ? 'blocked command — touches a secret/credential path' : null;
}

// --- free-text redaction (wave-10 proposal) ---------------------------------
// The worker records a capped tail of the brain's stderr into the tick journal
// and worker state (bin/steroids-worker.mjs brainFailureTail). That text is
// shell/CLI output, so it gets the same secret notion as the two lists above —
// one copy of each, applied globally to every occurrence instead of a verdict.
// Known residual (inherited, pre-existing): a credential file NAME mid-line
// with no directory anchor or trailing slash (".config/gcloud/credentials db")
// evades BLOCKED_COMMAND's credentials/ shape; PROTECTED_PATHS catches the
// ".config/gcloud/" directory it sits in. Closing the residual fully means a
// new BLOCKED_COMMAND shape — a denylist-wave change, pinned by its own test.
const REDACT_RES = [...BLOCKED_COMMAND, ...PROTECTED_PATHS]
  .map((re) => new RegExp(re.source, `${re.flags}g`));
export function redactSecrets(text) {
  if (typeof text !== 'string') return '';
  // Same template exception as blockedCommandReason: .env.example is not a secret.
  const scrubbed = text.replace(/[\w./-]*\.env\.(example|sample|template|dist)\b/gi, '');
  let out = scrubbed;
  for (const re of REDACT_RES) out = out.replace(re, '[redacted]');
  return out;
}
