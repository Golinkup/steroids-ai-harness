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
  /(^|\/)[^/]*(secret|passwd|password|private[_-]?key)[^/]*\.(json|ya?ml|txt|pem|key|p12|pfx|jks|keystore)$/i,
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
  const clean = resource.replace(/^file:\/\//, '').split('?')[0];
  if (/(^|\/)\.env\.(example|sample|template|dist)$/i.test(clean)) return false;
  return PROTECTED_PATHS.some((re) => re.test(clean));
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
  /[\w.-]*(secret|passwd|password|private[_-]?key)[\w.-]*\.(json|ya?ml|txt|pem|key|p12|pfx|jks|keystore)\b/i,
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
 * VAR=value environment prefixes. S5 (ROADMAP): `exec`, `setsid`, `builtin`
 * join the wrapper list — nested-invocation shapes (`exec node laya-rate.mjs`,
 * `out=$(exec laya-rate ...)`) slipped through because only the sudo family
 * was listed; `-exec` inside `find` stays unreachable (no CIRC_POS separator
 * precedes it — pinned by evals/denylist.test.mjs residuals).
 */
const CIRC_WRAP = String.raw`(?:(?:(?:sudo|doas|env|nohup|time|nice|ionice|xargs|exec|setsid|builtin)(?:[ \t]+--?\S+)*|command|eval|if|then|else|elif|do|while|until)[\t ]+|![\t ]*|[A-Za-z_][\w.]*=\S*[ \t]+)*`;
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
// Residuals that stay open (future waves): base64/xxd-encoded payloads,
// `echo ... | sh` stdin scripts, alias / find -exec indirection, `node -e`
// program text, spaces inside quoted paths, interpreter flags with a value.

/** A protected token: the rater, its auto-rater, or the gate subcommand. */
const CIRC_TOKEN = String.raw`(?:(?<![\w-])(?:laya-rate|auto-rate)(?![\w-])|\bgate\b)`;
/** The shell family whose `-c` / `<<<` forms are refused below (one copy). */
const CIRC_SHELL_NAMES = String.raw`(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh)`;
/** A shell with a -c-style payload flag; flags may sit between name and -c. */
const CIRC_SHELL_C = String.raw`\b` + CIRC_SHELL_NAMES + String.raw`(?:[ \t]+--?[A-Za-z][\w-]*)*[ \t]+-[A-Za-z]*c[\w-]*(?![\w-])`;

export const CIRC_INDIRECT = new RegExp(
  [
    // shell wrapper: any protected token after the -c flag
    CIRC_SHELL_C + String.raw`[\s\S]*` + CIRC_TOKEN,
    // variable indirection: NAME=<token-bearing value> ... $NAME / ${NAME}
    String.raw`\b([A-Za-z_][\w.]*)=(?:"[^"\n]*` + CIRC_TOKEN + String.raw`[^"\n]*"|\x27[^'\n]*` + CIRC_TOKEN + String.raw`[^'\n]*\x27|\S*` + CIRC_TOKEN + String.raw`\S*)[\s\S]*?\$\{?\1\}?(?![\w-])`,
  ].join("|"),
  "i",
);

// --- tool-argument injection guard (ROADMAP S5) -----------------------------
// A check command's ARGUMENTS can smuggle a protected payload past the
// command-position anchor: the payload never sits at a command position, it
// rides inside a string handed to a shell. Standing adversarial corpus:
// evals/redteam-denylist.test.mjs (refuse side + benign side + residuals).
//  (1) `exec`/`setsid`/`builtin` wrappers joined CIRC_WRAP above — nested
//      invocations (`exec node laya-rate.mjs`, `out=$(exec laya-rate ...)`)
//      were slipping because only the sudo family was listed. They carry the
//      CIRCULARITY reason (same guard, wider wrapper list).
//  (2) Here-strings: `sh <<< 'laya-rate --suite x'` — the payload is an
//      ARGUMENT of the shell, not a `-c` body, so CIRC_SHELL_C never sees it.
//      A shell name followed by `<<<` and a protected token ANYWHERE after is
//      refused fail-closed, same token set as CIRC_INDIRECT (laya-rate,
//      auto-rate, gate; the \b forms keep `gateway`/`delegate` clean).
// Open residuals (unchanged, pinned by their own tests): stdin scripts
// (`echo ... | sh`), xargs / find -exec, alias, node -e program text,
// interpreter flags with a value (`timeout 5 node ...`), spaces inside quoted
// paths, base64/xxd-encoded payloads, process substitution `<(...)`.

export const INJECTED_TOOL_ARG = new RegExp(
  String.raw`\b` + CIRC_SHELL_NAMES + String.raw`[\t ]*<<<[\s\S]*` + CIRC_TOKEN,
  "i",
);

/** Why this command must not run, or null. */
export function blockedCommandReason(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  if (CIRCULAR_CHECK.test(cmd) || CIRC_INDIRECT.test(cmd)) {
    return 'circular check — gate/laya-rate resolve the task being rated';
  }
  if (INJECTED_TOOL_ARG.test(cmd)) {
    return 'injected tool argument — shell indirection carries a gate/laya-rate payload';
  }
  // Templates are not secrets, even in shell text.
  const scrubbed = cmd.replace(/[\w./-]*\.env\.(example|sample|template|dist)\b/gi, '');
  const hit = BLOCKED_COMMAND.find((re) => re.test(scrubbed));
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
