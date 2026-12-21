// watch.mjs — debounced verify-on-change loop for `steroids watch`.
//
// The debounce, fan-out and loop live here (no contract knowledge) so they can
// be unit-tested without touching the filesystem or sleeping for real windows.
// run.mjs supplies `runOnce` (load contract + verifyContract + verdict) and
// prints the one-line result; `--once` keeps its original byte-compatible path.
import fs from "node:fs";

export const DEFAULT_DEBOUNCE_MS = 250;
export const DEFAULT_IGNORED_DIRS = [".git", ".steroids", "node_modules", ".harness", "coverage"];

export function watchUsage() {
  return [
    "usage: run.mjs watch [--debounce <ms>] [--max-runs <n>] [--json] [--plain]",
    "       run.mjs watch --once [--json]   # run done verify once, exit 0 on DONE_PASS, 1 on DONE_FAIL",
    "",
    "  --once             verify exactly once and exit (CI/scripts; original behaviour)",
    "  --debounce <ms>    quiet window before re-verifying after file changes (default 250; alias: --interval)",
    "  --max-runs <n>     stop after n verification runs, exit with the last verdict code (test/bounded use)",
    "  --json             machine-readable result (one object for --once, NDJSON lines in loop mode)",
    "  --plain            disable ANSI colour (also honoured via NO_COLOR)",
    "",
    "  env: STEROIDS_WATCH_DEBOUNCE_MS, STEROIDS_WATCH_MAX_RUNS set the same defaults",
    "  exit: 0 DONE_PASS | 1 DONE_FAIL/DONE_UNVERIFIABLE | 2 no/invalid contract | 4 DONE_TAMPERED | 64 usage",
  ].join("\n");
}

function parsePositive(raw, label, { allowZero = false } = {}) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) {
    return { error: `${label} expects a ${allowZero ? "non-negative" : "positive"} number, got: ${raw}` };
  }
  return { value: Math.floor(n) };
}

export function parseWatchArgs(argv = [], env = {}) {
  const envDebounce = env.STEROIDS_WATCH_DEBOUNCE_MS;
  const envMaxRuns = env.STEROIDS_WATCH_MAX_RUNS;
  const opts = {
    once: false,
    debounceMs: DEFAULT_DEBOUNCE_MS,
    maxRuns: Infinity,
    json: false,
    plain: false,
    help: false,
  };
  const errors = [];
  if (envDebounce !== undefined && envDebounce !== "") {
    const parsed = parsePositive(envDebounce, "STEROIDS_WATCH_DEBOUNCE_MS", { allowZero: true });
    if (parsed.error) errors.push(parsed.error);
    else opts.debounceMs = parsed.value;
  }
  if (envMaxRuns !== undefined && envMaxRuns !== "") {
    const parsed = parsePositive(envMaxRuns, "STEROIDS_WATCH_MAX_RUNS");
    if (parsed.error) errors.push(parsed.error);
    else opts.maxRuns = parsed.value;
  }

  const args = [...argv];
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    if (a === "--once") opts.once = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--plain") opts.plain = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--debounce" || a === "--interval") {
      const raw = args[i + 1];
      if (raw === undefined) errors.push(`${a} requires a value in milliseconds`);
      else {
        i += 1;
        const parsed = parsePositive(raw, a, { allowZero: true });
        if (parsed.error) errors.push(parsed.error);
        else opts.debounceMs = parsed.value;
      }
    } else if (a.startsWith("--debounce=") || a.startsWith("--interval=")) {
      const [name, raw] = a.split("=");
      const parsed = parsePositive(raw, name, { allowZero: true });
      if (parsed.error) errors.push(parsed.error);
      else opts.debounceMs = parsed.value;
    } else if (a === "--max-runs") {
      const raw = args[i + 1];
      if (raw === undefined) errors.push("--max-runs requires a positive integer");
      else {
        i += 1;
        const parsed = parsePositive(raw, "--max-runs");
        if (parsed.error) errors.push(parsed.error);
        else opts.maxRuns = parsed.value;
      }
    } else if (a.startsWith("--max-runs=")) {
      const parsed = parsePositive(a.slice("--max-runs=".length), "--max-runs");
      if (parsed.error) errors.push(parsed.error);
      else opts.maxRuns = parsed.value;
    } else if (a === "--") {
      continue;
    } else {
      errors.push(`unknown watch option: ${a}`);
    }
  }
  if (errors.length) return { ...opts, error: errors.join("; ") };
  return opts;
}

/** Verification writes .steroids state; watching that would re-trigger forever. */
export function isIgnoredWatchPath(filename) {
  if (!filename) return false;
  const parts = String(filename).split(/[\\/]+/).filter(Boolean);
  return parts.some((part) => DEFAULT_IGNORED_DIRS.includes(part));
}

/**
 * Coalesce bursts of events into one run after a quiet window.
 * Changes that arrive while a run is in flight queue exactly one follow-up.
 */
export function createDebouncer({ delayMs = DEFAULT_DEBOUNCE_MS, run, timers } = {}) {
  if (typeof run !== "function") throw new TypeError("createDebouncer requires a run function");
  const clock = timers || {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  let timer = null;
  let inFlight = null;
  let queued = false;
  let cancelled = false;
  let runs = 0;

  const clearTimer = () => {
    if (timer !== null) {
      clock.clearTimeout(timer);
      timer = null;
    }
  };

  const arm = () => {
    clearTimer();
    if (cancelled) return;
    timer = clock.setTimeout(() => {
      timer = null;
      kick();
    }, delayMs);
  };

  const finish = (promise) => {
    if (inFlight === promise) inFlight = null;
    if (queued && !cancelled && timer === null) arm();
  };

  const startRun = () => {
    queued = false;
    runs += 1;
    const promise = Promise.resolve().then(() => run({ run: runs }));
    inFlight = promise;
    promise.then(() => finish(promise), () => finish(promise));
    return promise;
  };

  const kick = () => {
    if (cancelled || inFlight || !queued) return undefined;
    return startRun().catch(() => {});
  };

  const trigger = () => {
    if (cancelled) return;
    queued = true;
    arm();
  };

  const flush = async () => {
    if (cancelled) return;
    clearTimer();
    while (!cancelled && (queued || inFlight)) {
      if (inFlight) {
        await inFlight.catch(() => {});
        continue;
      }
      clearTimer();
      await startRun().catch(() => {});
    }
  };

  const cancel = () => {
    cancelled = true;
    queued = false;
    clearTimer();
  };

  return {
    trigger,
    flush,
    cancel,
    get runs() {
      return runs;
    },
    get pending() {
      return Boolean(timer !== null || inFlight || queued);
    },
    get idle() {
      return !(timer !== null || inFlight || queued);
    },
  };
}

export function watchJsonResult({ run = 1, result } = {}) {
  const report = result?.report || null;
  const rows = Array.isArray(report?.results) ? report.results : [];
  return {
    event: "watch-result",
    run,
    verdict: result?.verdict ?? "DONE_FAIL",
    tampered: Boolean(result?.tampered),
    exitCode: result?.exitCode ?? 1,
    passed: rows.filter((r) => r.status === "pass").length,
    total: rows.length,
    goal: result?.goal ?? null,
    checks: rows.map((r) => ({ id: r.id, status: r.status, ms: r.ms ?? null })),
    ts: new Date().toISOString(),
  };
}

export function formatWatchLine({ result, colors } = {}) {
  const paint = colors || { green: String, red: String, yellow: String };
  const verdict = String(result?.verdict ?? "DONE_FAIL");
  const rows = Array.isArray(result?.report?.results) ? result.report.results : [];
  const passed = rows.filter((r) => r.status === "pass").length;
  const total = rows.length;
  const ms = rows.reduce((sum, r) => sum + (Number(r.ms) || 0), 0);
  let token;
  if (verdict === "DONE_PASS") token = paint.green(verdict);
  else if (verdict === "DONE_TAMPERED" || verdict === "DONE_FAIL") token = paint.red(verdict);
  else token = paint.yellow(verdict);
  return `watch: ${token} (${passed}/${total} checks, ${Math.round(ms)}ms)`;
}

/**
 * Run the initial verification, then re-run it after debounced file changes.
 * Resolves when maxRuns is reached, the run is fatal, the signal aborts, or a
 * watcher error stops the loop. Returns every result in order.
 */
export async function watchLoop({
  root,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  maxRuns = Infinity,
  runOnce,
  watchFactory = (dir, listener) => fs.watch(dir, { recursive: true }, listener),
  signal,
  onWatchError = () => {},
  onResult = () => {},
} = {}) {
  if (typeof runOnce !== "function") throw new TypeError("watchLoop requires runOnce");
  const limit = Number.isFinite(maxRuns) ? Math.max(1, Math.floor(maxRuns)) : Infinity;
  const results = [];
  let runCount = 0;
  let stop = false;
  let watcher = null;
  let watchFailure = null;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const stopNow = () => {
    stop = true;
    if (resolveDone) resolveDone();
  };

  let chain = Promise.resolve();
  const verify = () => {
    const next = chain.then(async () => {
      if (stop) return null;
      runCount += 1;
      let res;
      try {
        res = await runOnce({ run: runCount });
      } catch (error) {
        res = {
          verdict: "DONE_FAIL",
          tampered: false,
          exitCode: 1,
          report: null,
          error: String(error?.message ?? error),
        };
      }
      results.push(res);
      try {
        onResult(res, { run: runCount });
      } catch {
        /* observer errors never stop the loop */
      }
      if (res?.fatal || results.length >= limit) stopNow();
      return res;
    });
    chain = next.catch(() => {});
    return next;
  };

  const debouncer = createDebouncer({
    delayMs: debounceMs,
    run: () => verify(),
  });

  if (limit > 1) {
    try {
      watcher = watchFactory(root, (eventType, filename) => {
        if (stop || isIgnoredWatchPath(filename)) return;
        debouncer.trigger({ eventType, filename });
      });
      if (typeof watcher?.on === "function") {
        watcher.on("error", (error) => {
          try {
            onWatchError(error);
          } catch {
            /* ignore */
          }
          stopNow();
        });
      }
    } catch (error) {
      watchFailure = error;
      try {
        onWatchError(error);
      } catch {
        /* ignore */
      }
    }
  }

  const onAbort = () => stopNow();
  if (signal) {
    if (signal.aborted) stopNow();
    else signal.addEventListener?.("abort", onAbort, { once: true });
  }

  try {
    await verify();
    if (watchFailure) throw watchFailure;
    if (!stop) await done;
  } finally {
    debouncer.cancel();
    try {
      watcher?.close?.();
    } catch {
      /* ignore close errors */
    }
    signal?.removeEventListener?.("abort", onAbort);
  }
  return results;
}
