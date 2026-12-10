// queue-state.mjs — the queue state machine. The rule it enforces:
//
//   A queue item is only removed by Verifier PASS, never by Agent DONE.
//
// States: todo → in_progress → done | parked (done/parked are terminal).
// The agent's claim of completion is the event `agent_done` — and it is a
// NO-OP in every state. Only `verifier_pass` (issued after independently
// executed checks) reaches done. `verifier_fail` puts the task back to todo
// with the error recorded; after maxAttempts real verifier failures, the
// verifier parks it for human review. Nothing else moves anything.

export const TODO = 'todo';
export const IN_PROGRESS = 'in_progress';
export const DONE = 'done';
export const PARKED = 'parked';

export const TERMINAL = new Set([DONE, PARKED]);

export function initialStatus() {
  return { status: TODO, attempts: 0, last_error: null, updated_at: null };
}

// The one and only transition function. Throws on impossible moves instead of
// silently "handling" them — a silent state bug is exactly the false-completion
// disease this machine exists to prevent.
export function transition(status, event, ctx = {}) {
  const maxAttempts = ctx.maxAttempts ?? 3;
  const now = new Date().toISOString();
  const s = { ...status, updated_at: now };

  switch (event.type) {
    case 'pickup':
      // pickup from IN_PROGRESS is crash recovery: a previous run died
      // mid-task. Resume the work WITHOUT resetting the attempt count —
      // stopping must never deadlock the queue.
      if (s.status !== TODO && s.status !== IN_PROGRESS) {
        throw new Error(`pickup requires ${TODO}|${IN_PROGRESS}, got ${s.status}`);
      }
      return { ...s, status: IN_PROGRESS };

    // The point of the whole machine: the agent saying "done" changes nothing.
    case 'agent_done':
      return { ...s };

    case 'verifier_pass':
      if (s.status !== IN_PROGRESS) throw new Error(`verifier_pass requires ${IN_PROGRESS}, got ${s.status}`);
      return { ...s, status: DONE, last_error: null };

    case 'verifier_fail': {
      if (s.status !== IN_PROGRESS) throw new Error(`verifier_fail requires ${IN_PROGRESS}, got ${s.status}`);
      const attempts = s.attempts + 1;
      const error = String(event.error ?? 'unspecified verifier failure').slice(0, 500);
      if (attempts >= maxAttempts) {
        return { ...s, status: PARKED, attempts, last_error: error, parked_reason: 'max verifier failures' };
      }
      return { ...s, status: TODO, attempts, last_error: error }; // back in queue, with the error log
    }

    case 'verifier_park':
      if (s.status !== IN_PROGRESS && s.status !== TODO) {
        throw new Error(`verifier_park requires ${IN_PROGRESS}|${TODO}, got ${s.status}`);
      }
      return { ...s, status: PARKED, last_error: String(event.error ?? s.last_error ?? 'parked by verifier').slice(0, 500) };

    default:
      throw new Error(`unknown event type: ${event.type}`);
  }
}

// Sweep the whole reachable state/event space and assert the three laws:
// 1. done is reachable ONLY through verifier_pass;
// 2. agent_done is a no-op from every state;
// 3. done is terminal — no event moves anything out of it.
export function assertInvariants(maxAttempts = 3) {
  const agentEvents = [{ type: 'agent_done' }];
  const otherEvents = [
    { type: 'pickup' }, { type: 'agent_done' }, { type: 'verifier_pass' },
    { type: 'verifier_fail', error: 'x' }, { type: 'verifier_park', error: 'x' },
  ];
  const seen = new Set([JSON.stringify(initialStatus())]);
  const frontier = [initialStatus()];

  while (frontier.length) {
    const st = frontier.pop();
    if (TERMINAL.has(st.status)) continue;
    // Law 2: agent_done is a no-op anywhere.
    const afterAgent = transition(st, { type: 'agent_done' }, { maxAttempts });
    if (afterAgent.status !== st.status) throw new Error('LAW 2 violated: agent_done changed state');
    for (const ev of otherEvents) {
      let next;
      try { next = transition(st, ev, { maxAttempts }); } catch { continue; } // illegal move from this state
      if (next.status === DONE && ev.type !== 'verifier_pass') {
        throw new Error(`LAW 1 violated: ${ev.type} reached done from ${st.status}`);
      }
      const key = JSON.stringify(next);
      if (!seen.has(key)) { seen.add(key); frontier.push(next); }
    }
  }

  // Law 3: done is terminal — either the move is illegal (throws) or it
  // returns the task still in done.
  for (const ev of otherEvents) {
    let d;
    try {
      d = transition({ ...initialStatus(), status: DONE, attempts: 1 }, ev, { maxAttempts });
    } catch { continue; } // illegal from terminal — exactly as intended
    if (d.status !== DONE) throw new Error(`LAW 3 violated: ${ev.type} moved done`);
  }
  return { statesSeen: seen.size };
}

// IO helpers: status.json lives inside the task directory, so the state is
// visible on disk next to the work — not hidden in runner memory.
import fs from 'node:fs';
import path from 'node:path';

export function loadStatus(taskDir) {
  const file = path.join(taskDir, 'status.json');
  if (!fs.existsSync(file)) return initialStatus();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!TERMINAL.has(raw.status) && ![TODO, IN_PROGRESS].includes(raw.status)) {
    throw new Error(`corrupt status.json in ${taskDir}: unknown status ${raw.status}`);
  }
  return raw;
}

export function saveStatus(taskDir, status) {
  fs.writeFileSync(path.join(taskDir, 'status.json'), JSON.stringify(status, null, 2) + '\n');
}
