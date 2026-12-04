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
  /(^|[\s="'\/])\.env(\.[\w-]+)?\b/i,
  /\.ssh\b/i,
  /\.gnupg\b/i,
  /(^|[\s="'\/])(credentials|secrets?)\//i,
  /\bid_(rsa|dsa|ecdsa|ed25519)\b/i,
  // Secret *file* targets (secrets.json, password.txt, private_key.pem), not
  // the bare word in a filename like password-reset.test.mjs.
  /[\w.-]*(secret|passwd|password|private[_-]?key)[\w.-]*\.(json|ya?ml|txt|pem|key|p12|pfx|jks|keystore)\b/i,
  /\.netrc\b/i,
  /\.git-credentials\b/i,
];

export const CIRCULAR_CHECK = /\brun\.mjs\s+gate\b|\blaya-rate(?:\.mjs)?\b/;

/** Why this command must not run, or null. */
export function blockedCommandReason(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  if (CIRCULAR_CHECK.test(cmd)) {
    return 'circular check — gate/laya-rate resolve the task being rated';
  }
  // Templates are not secrets, even in shell text.
  const scrubbed = cmd.replace(/[\w./-]*\.env\.(example|sample|template|dist)\b/gi, '');
  const hit = BLOCKED_COMMAND.find((re) => re.test(scrubbed));
  return hit ? 'blocked command — touches a secret/credential path' : null;
}
