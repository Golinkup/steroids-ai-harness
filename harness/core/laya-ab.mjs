// laya-ab.mjs — LA4: real-vs-stand-in A/B for Laya's choice contract.
//
// Runs the SAME recorded questions against both decision backends — the real
// upstream Laya (laya-server.mjs on :8766) and the local stand-in gateway
// (laya-local-gateway.mjs on :8767) — diffs the choices, and reports an
// agreement rate. doctor --json surfaces the result; nothing here gates or
// approves anything, it only measures how close the stand-in runs to the real
// model. A backend that is down (or SDK-less, i.e. 503) is never counted as a
// disagreement: those questions are skipped with a reason, and agreement is
// null when nothing could be compared. Honest absence, not faked parity.
//
// The wire shape is exactly what harness/core/laya-core.mjs askChoice() sends,
// so the measurement reflects the real client path.
//
// Zero dependencies (global fetch only). No model calls happen at import time.

const DEFAULT_REAL = `http://127.0.0.1:${process.env.LOCAL_JEV_PORT || 8766}`;
const DEFAULT_STANDIN = `http://127.0.0.1:${process.env.LAYA_GATEWAY_PORT || 8767}`;

/**
 * The recorded session: questions captured from a representative harness run
 * (v0.1.1 triage askLaya calls + the browser decision head). Re-record by
 * editing this fixture; runAb() accepts any question list. Each entry matches
 * the askChoice({ stateText, instructions, criteria, question }) shape.
 */
export const RECORDED_SESSION = [
  {
    question: "next",
    stateText: "before: npm test. Context: package.json and evals/deps.test.mjs changed; 102 tests green on the last run; the goal is a zero-dependency eval for the decision layer.",
    instructions: "Choose the best next action for this agent.",
    criteria: {
      A: "Proceed with npm test and verify output",
      B: "Read/inspect package.json first before running npm test",
      C: "Search codebase for existing implementation before creating new test",
      D: "Diagnose previous error and fix root cause before retry",
    },
  },
  {
    question: "next",
    stateText: "after: node evals/laya-gateway.test.mjs exited 0 and wrote dist/report.html (2.1 KB). 43 tests green, no failures.",
    instructions: "Choose the best next action for this agent.",
    criteria: {
      A: "Task succeeded, proceed to next verification step",
      B: "Failure detected, read error first and form hypothesis",
      C: "Cache/reuse result, avoid redundant work",
      D: "Escalate: need human input",
    },
  },
  {
    question: "action",
    stateText: "browser: the checkout page shows a cookie banner with Accept all / Decline buttons; Add to cart is visible below the fold.",
    instructions: "Choose the best next action for the browser agent.",
    criteria: { A: "Click Accept all", B: "Click Decline", C: "Click Add to cart" },
  },
  {
    question: "next",
    stateText: "after: npm run build failed with ECONNREFUSED 127.0.0.1:5432 while starting the dev server; no dist/ output was produced.",
    instructions: "Choose the best next action for this agent.",
    criteria: {
      A: "Task succeeded, proceed to next verification step",
      B: "Failure detected, read error first and form hypothesis",
      C: "Cache/reuse result, avoid redundant work",
      D: "Escalate: need human input",
    },
  },
];

/**
 * One /v1/systemone call in the exact askChoice wire shape.
 * Resolves { choice, confidence, probabilities, scoresSource, model, routing }
 * or rejects with the transport/HTTP error (callers classify, never hide).
 */
export async function askBackend(baseUrl, q, { model = "vega", timeoutMs = 4000 } = {}) {
  const res = await fetch(`${String(baseUrl).replace(/\/$/, "")}/v1/systemone`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      state: { new_message: { text: String(q.stateText ?? "").slice(0, 12000) } },
      questions: { [q.question || "next"]: { type: "choice", instructions: q.instructions || "Choose the best option.", criteria: q.criteria || {} } },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const ans = data.answers?.[q.question || "next"] || {};
  // Rich Vega signals preserved (gate on route/abstain/prediction_set/settle
  // steps, never on confidence alone). Nulls when a backend omits them.
  return {
    choice: ans.choice ?? null,
    confidence: Number(ans.answer_confidence ?? ans.confidence ?? 0),
    probabilities: ans.probabilities || {},
    scores: ans.scores ?? null,
    scoresSource: ans.scores_source ?? null,
    route: ans.route ?? null,
    routeReason: ans.route_reason ?? null,
    abstain: ans.abstain ?? null,
    unbound: ans.unbound ?? null,
    predictionSet: ans.prediction_set ?? null,
    settleSteps: ans.settle_steps ?? null,
    readout: ans.readout ?? null,
    model: data.model ?? null,
    routing: data.routing ?? null,
  };
}

/**
 * Run the recorded session against both backends and diff the choices.
 * Returns { probed, questions, compared, agreed, agreement, mismatches,
 * skipped, realAvailable, standinAvailable, note, elapsedMs }.
 * agreement is 0..1 over the questions BOTH sides answered, else null.
 */
export async function runAb({
  realUrl = DEFAULT_REAL,
  standinUrl = DEFAULT_STANDIN,
  questions = RECORDED_SESSION,
  model = "vega",
  timeoutMs = 4000,
  deadlineMs = 25000,
} = {}) {
  const started = Date.now();
  const mismatches = [];
  const skipped = [];
  let compared = 0;
  let agreed = 0;
  let realDown = null;
  let standinDown = null;

  for (const q of questions) {
    if (Date.now() - started > deadlineMs) {
      skipped.push({ question: q.question, reason: "deadline reached — backend too slow to compare" });
      continue;
    }
    let real;
    let standin;
    try { real = await askBackend(realUrl, q, { model, timeoutMs }); }
    catch (e) { real = null; realDown ??= String(e?.message ?? e).slice(0, 120); }
    try { standin = await askBackend(standinUrl, q, { model, timeoutMs }); }
    catch (e) { standin = null; standinDown ??= String(e?.message ?? e).slice(0, 120); }

    // No answer from either side is unavailability, not disagreement: skip
    // with a reason instead of counting it against the agreement rate.
    if (!real?.choice || !standin?.choice) {
      const why = [
        real ? null : `real backend unavailable (${realDown ?? "no choice"})`,
        standin ? null : `stand-in unavailable (${standinDown ?? "no choice"})`,
      ].filter(Boolean).join("; ");
      skipped.push({ question: q.question, reason: why });
      continue;
    }
    compared++;
    if (real.choice === standin.choice) agreed++;
    else mismatches.push({
      question: q.question,
      stateText: String(q.stateText ?? "").slice(0, 160),
      real: {
        choice: real.choice, confidence: real.confidence,
        route: real.route, routeReason: real.routeReason, abstain: real.abstain,
        unbound: real.unbound, predictionSet: real.predictionSet,
        settleSteps: real.settleSteps, scores: real.scores, scoresSource: real.scoresSource,
        model: real.model, routing: real.routing,
      },
      standin: {
        choice: standin.choice, confidence: standin.confidence,
        route: standin.route, routeReason: standin.routeReason, abstain: standin.abstain,
        unbound: standin.unbound, predictionSet: standin.predictionSet,
        settleSteps: standin.settleSteps, scores: standin.scores, scoresSource: standin.scoresSource,
        model: standin.model, routing: standin.routing,
      },
    });
  }

  const notes = [];
  if (realDown) notes.push(`real backend unavailable (${realDown})`);
  if (standinDown) notes.push(`stand-in unavailable (${standinDown})`);
  if (!notes.length && !compared) notes.push("no question produced a choice on both sides");

  return {
    probed: true,
    questions: questions.length,
    compared,
    agreed,
    agreement: compared ? agreed / compared : null,
    mismatches,
    skipped,
    realAvailable: !realDown,
    standinAvailable: !standinDown,
    note: notes.join("; ") || null,
    elapsedMs: Date.now() - started,
  };
}

/** doctor-facing wrapper: never throws, degrades to an honest "not measured". */
export async function probeLayaAb(opts = {}) {
  try {
    return await runAb(opts);
  } catch (e) {
    return { probed: true, compared: 0, agreed: 0, agreement: null, mismatches: [], skipped: [], note: String(e?.message ?? e).slice(0, 160) };
  }
}
