// gate-core.mjs — shared gate text / state for harness and Cline
import { importLib } from '../paths.mjs';
import { formatAge, GATE_TTL_MS, readGateCache } from '../gate-cache.mjs';

export { formatAge, GATE_TTL_MS, readGateCache };

// ../../.. consumer: evals/ sits at the repo root here and in ~/ on a host. paths.mjs
// resolves it from its own location, so this works from either layout.
const { activeState: activeStateFromScore } = await importLib('evals/harness-score.mjs');

// Reuse the single source of truth for active state.
export function activeState(sessionID = null) {
  return activeStateFromScore(sessionID);
}

/**
 * B8: exact age of the cached gate verdict. When the 15-minute TTL has
 * elapsed (or the cache is missing/forged/unsigned) the gate fails closed and
 * the caller gets the exact stale age so the message is actionable instead of
 * a vague "stale". Accepts a readGateCache() result, a raw cache row, a file
 * path, or nothing (reads GATE_FILE).
 */
export function staleCacheAge(cacheOrFile = null, { now = Date.now() } = {}) {
  let cache;
  if (typeof cacheOrFile === 'string') cache = readGateCache(cacheOrFile);
  else if (cacheOrFile && typeof cacheOrFile === 'object') cache = cacheOrFile;
  else cache = readGateCache();

  const state = cache?.state ?? null;
  const missing = cache?.missing === true || !state;
  const future = cache?.future === true;
  const forged = cache?.forged === true;
  const unsigned = cache?.unsigned === true;
  const unverifiable = cache?.unverifiable === true;
  const stale = cache?.stale === true || missing;

  let ageSeconds = Number.isFinite(Number(cache?.ageSeconds)) && cache?.ageSeconds !== null
    ? Number(cache.ageSeconds)
    : null;
  if (ageSeconds === null && state) {
    const written = Date.parse(state.ts ?? '');
    if (Number.isFinite(written)) {
      ageSeconds = Math.max(0, Math.round((Number(now) - written) / 1000));
    }
  }
  const age = ageSeconds === null ? 'unknown' : formatAge(ageSeconds);
  const ttlSeconds = Math.round(GATE_TTL_MS / 1000);
  const ttl = formatAge(ttlSeconds);

  let reason = 'fresh';
  if (missing) reason = 'missing';
  else if (state?.ok === false) reason = 'refresh-failed';
  else if (future) reason = 'future-timestamp';
  else if (forged) reason = 'invalid-hmac';
  else if (unsigned) reason = 'unsigned';
  else if (unverifiable) reason = 'unverifiable-signature';
  else if (stale) reason = 'stale';

  const text = stale
    ? `STALE CACHE ${age} old (TTL ${ttl}${reason !== 'stale' ? `, ${reason}` : ''}) — gate fails closed, cached verdict is NOT trusted`
    : `cache fresh ${age} old (TTL ${ttl})`;

  return {
    stale,
    missing,
    future,
    forged,
    unsigned,
    unverifiable,
    ageSeconds,
    age,
    ttlSeconds,
    ttlMs: GATE_TTL_MS,
    ttl,
    reason,
    text,
    cache,
  };
}

/** One-line stale-cache message with the exact age; fresh caches say so too. */
export function describeStaleCache(cacheOrFile = null, options = {}) {
  return staleCacheAge(cacheOrFile, options).text;
}

/** Alias used by gate text consumers that want structured info. */
export const gateCacheStatus = staleCacheAge;

export function gateText(sessionID = null, options = {}) {
  const state = activeState(sessionID);
  let text;
  if (!state.active) text = 'NO HARNESS TASK ACTIVE';
  else {
    const { score, threshold, below } = state;
    text = `GATE ${below ? 'CLOSED' : 'OPEN'} ${score}/${threshold} ${below ? '-> 1' : 'complete'}`;
  }
  const cacheArg = options && typeof options === 'object'
    ? (options.cacheOrFile ?? options.cache ?? options.file ?? null)
    : null;
  if (cacheArg) {
    const info = staleCacheAge(cacheArg);
    if (info.stale) text += ` | STALE CACHE ${info.age} old (TTL ${info.ttl}) — ${info.reason}: cached verdict NOT trusted`;
  }
  return text;
}

export function describeGate(sessionID = null, cacheOrFile = null) {
  const state = activeState(sessionID);
  let text;
  if (!state.active) text = 'Gate inactive';
  else text = `Task ${state.task.id}: ${state.score}/${state.threshold} ${state.below ? 'below' : 'at/above'} threshold`;
  if (cacheOrFile) {
    const info = staleCacheAge(cacheOrFile);
    if (info.stale) text += ` | STALE CACHE ${info.age} old (TTL ${info.ttl}) — ${info.reason}`;
  }
  return text;
}
