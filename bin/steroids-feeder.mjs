#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { NODE } from "../node-bin.mjs";
import { pacedIntervalMs } from "../scripts/cost-meter.mjs";

// steroids-feeder.mjs — paces real goals into the 24h worker's queue.
// The worker brain drains a fixed backlog in ~1-3 min per task, so a dumped
// backlog leaves the other ~23h idle-armed (observed 2026-12-17: day3 10/10
// done in ~21 min, then tick action=none). This resident feeder feeds ONE
// curated goal (queue-day4-N) only when no day4 item is in flight AND at
// least FEEDER_INTERVAL_MS has passed since the last feed, spreading the
// pool across the worker window. Pool exhaustion exits 0 (service stops).
// State on disk (~/.local/state/steroids-247/feeder-state.json) so a restart
// resumes instead of re-feeding. Item sessions are FAKE unique ids — never a
// live chat session, whose HARNESS-TASKS file a claimed item would hijack.
//
//   node bin/steroids-feeder.mjs            resident (systemd entrypoint)
//   node bin/steroids-feeder.mjs --status   read-only state + next goal
//   node bin/steroids-feeder.mjs --dry-run  same, no lock, no disk writes
//
// Env: FEEDER_INTERVAL_MS (default 5100000 = 85 min; 114 goals span ~6.2 days
// first-to-last feed; the 24h worker window renews in-process at each
// deadline; 0 = no pace floor — the inflight gate is the only pacer, which
// is what K worker lanes need), FEEDER_POLL_MS (60000).
// WORKER_SELF_FEED=0 disables maybeSelfFeed() (worker opt-out).
// FREEQUEUE_MAX_ACTIVE (default 3) caps how many in-flight items block a
// feed — same env as the queue's K-slot claim cap (PERF-SCALE §2a item 7).
// This module is also imported by steroids-worker.mjs: the worker calls
// maybeSelfFeed() on idle ticks so the 24h worker is its own goal source
// (single authority — the standalone service is the manual fallback).

const HOME = process.env.HOME || "/home/twigrapper";
const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.resolve(HERE, "..");
const QUEUE_MJS = path.join(HERE, "steroids-queue.mjs");
const STATE_DIR = path.join(HOME, ".local/state/steroids-247");
const STATE_FILE = path.join(STATE_DIR, "feeder-state.json");
const LOCK = path.join(STATE_DIR, "feeder.lock");
const QUEUE_FILE = path.join(STATE_DIR, "queue.json");
// 0 is a legal value: "no pace floor — the inflight gate (and the NIM proxy's
// own RPM pace) is the only pacer", which is what K worker lanes need
// (PERF-SCALE §2 rank 1c/2a). Unset/garbage keeps the 85-min default.
const RAW_INTERVAL_MS = Number(process.env.FEEDER_INTERVAL_MS);
const INTERVAL_MS = Number.isFinite(RAW_INTERVAL_MS) && RAW_INTERVAL_MS >= 0 ? RAW_INTERVAL_MS : 5100000;
// K-slot feed gate (PERF-SCALE §2a item 7): feed while fewer than
// FREEQUEUE_MAX_ACTIVE items are in flight (default 3 = lane budget) instead
// of "never while anything is in flight". Same env as the queue's claim cap,
// so one knob paces both sides.
const RAW_MAX_INFLIGHT = Number(process.env.FREEQUEUE_MAX_ACTIVE);
const MAX_INFLIGHT = Number.isFinite(RAW_MAX_INFLIGHT) && RAW_MAX_INFLIGHT >= 1 ? Math.floor(RAW_MAX_INFLIGHT) : 3;
const POLL_MS = Number(process.env.FEEDER_POLL_MS) || 60000;
const LOCK_STALE_MS = 30 * 60 * 1000;
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- curated pool: single-file goals the brain reliably finishes, each with
// executed cmd: checks. Ids are queue-day4-1..N in pool order. ---
const D = (rel) => `${REPO}/docs/${rel}`;
const E = (rel) => `${REPO}/evals/${rel}`;
const docChecks = (file, ...words) => [
  `cmd: test $(wc -l < ${file}) -ge 40`,
  `cmd: ${words.map((w) => `grep -qi ${w} ${file}`).join(" && ")}`,
];
const testChecks = (file, word) => [
  `cmd: node --test ${file}`,
  `cmd: grep -qi ${word} ${file}`,
];
const POOL_RAW = [
  ["Create docs/gate-cache.md: explain the harness gate cache — verdict stored with timestamp, 15-minute staleness window, fails closed when stale or missing, task fingerprint binding, and how to force a fresh verdict by re-rating. At least 40 lines; include gate cache, stale, fails closed, fingerprint.",
    docChecks(D("gate-cache.md"), "gate", "stale", "fingerprint")],
  ["Create evals/gate-cache.test.mjs (node:test) testing pure gate-cache semantics inline: a fresh verdict within the window is used, a stale verdict fails closed, and a verdict for a different fingerprint is rejected. At least 3 tests; must pass with node --test.",
    testChecks(E("gate-cache.test.mjs"), "gate")],
  ["Create docs/fingerprint.md: explain task fingerprinting in Steroids — sha256 over goal + checks + workdir + policy, what approval pins, tamper detection on the task file and pin sidecar, and why prose/goal edits after approval are detected. At least 40 lines; include fingerprint, sha256, pin, tamper.",
    docChecks(D("fingerprint.md"), "fingerprint", "sha256", "tamper")],
  ["Create evals/task-fingerprint.test.mjs (node:test) testing a pure fingerprint helper inline: identical inputs give identical hashes, changing any check changes the hash, changing goal word order changes the hash, and hash is 64 hex chars. At least 3 tests; must pass with node --test.",
    testChecks(E("task-fingerprint.test.mjs"), "fingerprint")],
  ["Create docs/lease-heartbeat.md: explain queue leases in Steroids — 30-minute claim TTL, worker heartbeat rows (source=worker-heartbeat) in the completion ledger refreshing the lease, stalled-claim recovery, and the single active slot rule. At least 40 lines; include lease, heartbeat, TTL, stalled.",
    docChecks(D("lease-heartbeat.md"), "lease", "heartbeat", "stalled")],
  ["Create evals/lease-ttl.test.mjs (node:test) testing pure lease semantics inline: a claim inside TTL is live, a claim past TTL with no heartbeat is recoverable, a heartbeat row refreshes expiry, and a fresh claim blocks a second claimant. At least 3 tests; must pass with node --test.",
    testChecks(E("lease-ttl.test.mjs"), "lease")],
  ["Create docs/brain-adapter.md: document scripts/brain.mjs — how a one-shot opencode CLI call becomes the chat envelope loop-agent expects, provider/model from env only, 429 backoff, fail-closed on error with output absent, and timeouts. At least 40 lines; include brain, envelope, 429, fail-closed.",
    docChecks(D("brain-adapter.md"), "brain", "envelope", "429")],
  ["Create evals/fresh-window.test.mjs (node:test) testing pure deadline-window logic inline: an expired deadline starts a fresh window, a live deadline is kept unchanged, a missing deadline defaults to start plus budget, and budget is 86400000 ms for 24h. At least 3 tests; must pass with node --test.",
    testChecks(E("fresh-window.test.mjs"), "deadline")],
  ["Create docs/denylist.md: document the Steroids denylist — which paths are protected (secrets, env files, credentials), read vs write actions, exit 2 semantics of run.mjs check, and why the gate itself relies on it. At least 40 lines; include denylist, secret, protected, exit 2 style wording (protected path).",
    docChecks(D("denylist.md"), "denylist", "protected", "secret")],
  ["Create evals/denylist.test.mjs (node:test) testing pure protected-path logic inline: .env paths are blocked for write, credential paths are blocked, normal source paths are allowed, and read of a normal path is allowed. At least 3 tests; must pass with node --test.",
    testChecks(E("denylist.test.mjs"), "protected")],
  ["Create docs/hook-adapters.md: guide to Steroids done-hook adapters beyond Claude — the CLI-agnostic stop decision, structured JSON allow/block output, install plan per agent (OpenCode/Claude/Cline), and tampered-contract blocking. At least 40 lines; include hook, adapter, structured JSON (json), Claude.",
    docChecks(D("hook-adapters.md"), "hook", "adapter", "json")],
  ["Create docs/evidence-pack.md: explain the evidence pack manifest — every evidence record and screenshot listed with path, bytes and sha256, how re-hashing verifies integrity, and how a reviewer/CI consumes the pack. At least 40 lines; include evidence pack, sha256, manifest, bytes.",
    docChecks(D("evidence-pack.md"), "evidence", "sha256", "manifest")],
  ["Create evals/evidence-record.test.mjs (node:test) testing pure evidence-record validation semantics inline: matching task id passes, task mismatch fails, evidence predating the pin fails, and missing screenshot fails. At least 3 tests; must pass with node --test.",
    testChecks(E("evidence-record.test.mjs"), "evidence")],
  ["Create docs/watch-mode.md: explain steroids watch verify-on-change — debounced re-verification that prints DONE_PASS/DONE_FAIL, --once mode for scripting/CI, exit codes, and why watch must not co-run with the 24h worker verify. At least 40 lines; include watch, DONE_PASS, once, debounce (or debounced).",
    docChecks(D("watch-mode.md"), "watch", "DONE_PASS", "once")],
  ["Create docs/permissions.md: explain Steroids permissions direction beyond the static denylist — allow/deny/ask rule concepts, deny-by-default for secrets, tool matchers, and recording violations instead of silently dropping calls. At least 40 lines; include permissions, deny-by-default, allow, ask.",
    docChecks(D("permissions.md"), "permissions", "deny-by-default", "allow")],
  ["Create docs/tool-allowlist.md: explain per-contract tool allowlists — in-list tools pass, out-of-list calls are recorded as violations never dropped, deny-by-default with no list, and audit-layer enforcement. At least 40 lines; include tool allowlist (allowlist), violation, deny-by-default.",
    docChecks(D("tool-allowlist.md"), "allowlist", "violation", "deny-by-default")],
  ["Create evals/queue-lock.test.mjs (node:test) testing pure lock semantics inline: O_EXCL acquire succeeds once, a live holder blocks a second acquire, a dead holder is taken over, and a stale holder past the stale window is taken over. At least 3 tests; must pass with node --test.",
    testChecks(E("queue-lock.test.mjs"), "lock")],
  ["Create docs/feeder.md: document bin/steroids-feeder.mjs — why a paced goal feeder exists (backlog drains in minutes, worker would idle), the one-in-flight plus interval rule, feeder state/lock files, --dry-run/--status modes, systemd unit, and how to extend the pool. At least 40 lines; include feeder, interval, dry-run, pool.",
    docChecks(D("feeder.md"), "feeder", "interval", "pool")],
// --- extension pool (2026-12-17): appended so the worker has goals past the
  // first pool's exhaustion; same single-file, cmd:-checked style. ---
  ["Create evals/auto-rate.test.mjs (node:test) testing pure auto-rate guard semantics inline: a prose check is waiting-human not zero, a gate/laya-rate check entry is rejected as circular, and a task with no runnable checks is not rated. At least 3 tests; must pass with node --test.",
    testChecks(E("auto-rate.test.mjs"), "rate")],
  ["Create evals/queue-tick.test.mjs (node:test) testing pure queue-tick decision logic inline: claimed items return working, an expired claim with no heartbeat recovers, and a finished item is done. At least 3 tests; must pass with node --test.",
    testChecks(E("queue-tick.test.mjs"), "tick")],
  ["Create evals/loop-reply.test.mjs (node:test) testing pure loop-reply parsing inline: a fenced json files map parses, surrounding prose is dropped, and an array-shaped files value is rejected. At least 3 tests; must pass with node --test.",
    testChecks(E("loop-reply.test.mjs"), "files")],
  ["Create evals/brain-adapter.test.mjs (node:test) testing pure brain text extraction inline: the last text part is taken, non-JSON lines are ignored, and empty output yields empty text. At least 3 tests; must pass with node --test.",
    testChecks(E("brain-adapter.test.mjs"), "brain")],
  ["Create docs/queue-law.md: how the queue enforces one-at-a-time ordering — FIFO claim, 30-minute lease TTL, worker heartbeats, stalled recovery and auto-repin cap, and the single-active-slot rule. At least 40 lines; include FIFO, lease, TTL, auto-repin.",
    docChecks(D("queue-law.md"), "fifo", "lease", "auto-repin")],
  ["Create docs/loop-runbook.md: operational guide for Steroids done loop runs — max-round caps, budget bounds, feedback injection of previous failures, and honesty rules for claiming DONE. At least 40 lines; include loop, round, budget, feedback.",
    docChecks(D("loop-runbook.md"), "loop", "round", "budget")],
  ["Create docs/learn.md: learning guide for new Steroids users — the done-contract idea, first check, reading a verdict, the verify-before-done rule, and where the docs live. At least 40 lines; include verify, contract, verdict, DONE_PASS.",
    docChecks(D("learn.md"), "verify", "contract", "DONE_PASS")],
  ["Create docs/advanced.md: advanced Steroids usage — evidence packs, done badge tokens, lane runs, graph checkpoints, MCP tool discovery, and the memory layers. At least 40 lines; include evidence, badge, lane, checkpoint.",
    docChecks(D("advanced.md"), "evidence", "badge", "checkpoint")],
  ["Create docs/index.md: documentation index for Steroids — one line per doc file, the 24h worker runbook, the triage guide, and the feeder design note. At least 40 lines; include runbook, triage, feeder.",
    docChecks(D("index.md"), "runbook", "triage", "feeder")],
];

// Week-24 catalog (2026-12-18, owner word): 95 cmd-checked single-file goals,
// generated from week24/gen-goals.mjs (GOALS.md). Explicit ids day5-1..day11-11.
const WEEK = [
 [
  "day5-1",
  "Create docs/queue-cli.md: CLI reference for bin/steroids-queue.mjs — every subcommand (add, approve, claim, tick, seal, repin, pin, backlog, status, list), its flags, exit codes, and how auto-approve/pin interact. Complements docs/queue-law.md (leases/law) by documenting the command surface. Do not edit queue-law.md. At least 40 lines; include: -qi, approve, tick, repin. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md) -ge 40",
   "cmd: grep -qi queue /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md && grep -qi approve /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md && grep -qi tick /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md && grep -qi repin /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/queue-cli.md"
  ]
 ],
 [
  "day5-2",
  "Create docs/browser-agent.md: module reference for harness/browser-agent.mjs — ask(), buildDecisionInput() (1-based criteria, maxOptions cap, DONE option), decide() action/element/label shape, action timeout, and how the Vega gate (route/abstain/confidence) wraps replies. Cross-reference docs/vega-gating-audit.md for the gating audit instead of repeating it. At least 40 lines; include: -qi, vega, abstain, criteria. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md) -ge 40",
   "cmd: grep -qi browser /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md && grep -qi vega /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md && grep -qi abstain /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md && grep -qi criteria /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/browser-agent.md"
  ]
 ],
 [
  "day5-3",
  "Create docs/auto-rate.md: document harness/auto-rate.mjs — rateTask execution, TAP output, why gate/laya-rate checks are rejected as circular, why prose checks are waiting-human not zero, and how ledger rows record executed provenance. At least 40 lines; include: -qi, tap, circular, ledger. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md) -ge 40",
   "cmd: grep -qi rate /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md && grep -qi tap /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md && grep -qi circular /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md && grep -qi ledger /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/auto-rate.md"
  ]
 ],
 [
  "day5-4",
  "Create docs/doctor.md: document harness/doctor.mjs — the checks it runs (core files, gate cache freshness, MCP tools, node version), ready vs degraded verdicts, --json schema, and exit codes (0 ready, 1 degraded). At least 40 lines; include: -qi, ready, degraded, verdict. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md) -ge 40",
   "cmd: grep -qi doctor /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md && grep -qi ready /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md && grep -qi degraded /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md && grep -qi verdict /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/doctor.md"
  ]
 ],
 [
  "day5-5",
  "Create docs/work-loop.md: module reference for scripts/work-loop.mjs — one-run-per-claim execution, round/attempt caps, wall-clock and cost budget guards, verifier integration, and feedback injection of previous failures. Complements docs/loop-runbook.md (operations) and docs/24h-worker-runbook.md (service); do not edit those. At least 40 lines; include: -qi, round, verifier, budget. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md) -ge 40",
   "cmd: grep -qi loop /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md && grep -qi round /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md && grep -qi verifier /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md && grep -qi budget /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/work-loop.md"
  ]
 ],
 [
  "day5-6",
  "Create docs/plugin-completion-loop.md: document harness/plugins/completion-loop.js — gatePasses() fail-closed logic, the NOT VERIFIED latch, drain-behind-gate ordering, buildLessons injection into context, and the quiet context output rules. At least 40 lines; include: -qi, gate, drain, lesson. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md) -ge 40",
   "cmd: grep -qi plugin /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md && grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md && grep -qi drain /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md && grep -qi lesson /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-completion-loop.md"
  ]
 ],
 [
  "day5-7",
  "Create docs/mcp-resources.md: document the MCP surface — mcp/resources.mjs resource catalog and MCPPrompts, steroids-mcp.mjs stdio server, tool names/shapes (steroids_memory_* and friends), and how agents discover them. CLINE-PLUGIN.md covers the Cline port; do not duplicate it. At least 40 lines; include: -qi, resource, prompt, tool. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md) -ge 40",
   "cmd: grep -qi mcp /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md && grep -qi resource /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md && grep -qi prompt /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md && grep -qi tool /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-resources.md"
  ]
 ],
 [
  "day5-8",
  "Create docs/sim-ledger.md: document sim-ledger.mjs — SIM ledger rows, problem records, resolution flow, and how the gate/status surface open SIM problems. At least 40 lines; include: -qi, ledger, problem, row. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md) -ge 40",
   "cmd: grep -qi sim /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md && grep -qi ledger /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md && grep -qi problem /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md && grep -qi row /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/sim-ledger.md"
  ]
 ],
 [
  "day5-9",
  "Create docs/laya-gateway.md: document laya-local-gateway.mjs — /health honesty about the SDK, /v1/systemone and /v1/vision routes, structured 503s in no-SDK mode so the harness falls back, bad-JSON 400s, and stand-in labelling. At least 40 lines; include: -qi, gateway, health, 503. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md) -ge 40",
   "cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md && grep -qi gateway /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md && grep -qi health /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md && grep -qi 503 /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/laya-gateway.md"
  ]
 ],
 [
  "day5-11",
  "Create docs/visual-compare.md: document visual-compare.mjs — image comparison modes, pixel/parity computation, what counts as a real match, and how results feed evidence honesty rules. At least 40 lines; include: -qi, pixel, parity, diff. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md) -ge 40",
   "cmd: grep -qi compare /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md && grep -qi pixel /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md && grep -qi parity /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md && grep -qi diff /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/visual-compare.md"
  ]
 ],
 [
  "day5-12",
  "Create docs/queue-state-machine.md: document scripts/queue-state.mjs — the task state machine (todo → claimed → working → verifier_pass → done / parked), which events are legal from each state, that done is reachable ONLY through verifier_pass, agent_done is a no-op, and done is terminal. At least 40 lines; include: -qi, verifier_pass, parked, terminal. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md) -ge 40",
   "cmd: grep -qi state /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md && grep -qi verifier_pass /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md && grep -qi parked /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md && grep -qi terminal /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/queue-state-machine.md"
  ]
 ],
 [
  "day5-13",
  "Create docs/rules.md: document harness/core/rules-core.mjs — CORE_RULES (invariant half) vs rules-domain.md (domain half read fresh per call), rulesSnippet() composition, and why the split exists (improvement loops may edit only the domain half). At least 40 lines; include: -qi, domain, snippet. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md) -ge 40",
   "cmd: grep -qi rules /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md && grep -qi domain /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md && grep -qi snippet /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/rules.md"
  ]
 ],
 [
  "day5-14",
  "Create docs/done-verify.md: module reference for harness/done/verify.mjs — check execution, retry with recorded attempts, weak-check warnings, backoff, artifacts rendering, and exit codes (0 DONE_PASS, 1 DONE_FAIL, 3 DONE_UNVERIFIABLE, 4 DONE_TAMPERED, 2 no contract). At least 40 lines; include: -qi, retry, weak, exit. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md) -ge 40",
   "cmd: grep -qi verify /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md && grep -qi retry /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md && grep -qi weak /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md && grep -qi exit /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/done-verify.md"
  ]
 ],
 [
  "day6-1",
  "Create docs/done-cli.md: module reference for harness/done/cli.mjs — init/verify/status/lock/unlock/install/reset subcommand wiring, flag handling, and the ESCALATED status output naming failing checks plus the smallest human step. At least 40 lines; include: -qi, init, lock, status. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md) -ge 40",
   "cmd: grep -qi done /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md && grep -qi init /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md && grep -qi lock /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md && grep -qi status /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/done-cli.md"
  ]
 ],
 [
  "day6-2",
  "Create docs/done-explain.md: document harness/done/explain.mjs — how it explains the last done block (failing checks, output tails, stage ladder) and when to reach for it after a DONE_FAIL. At least 40 lines; include: -qi, verdict, failure. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md) -ge 40",
   "cmd: grep -qi explain /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md && grep -qi verdict /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md && grep -qi failure /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/done-explain.md"
  ]
 ],
 [
  "day6-3",
  "Create docs/plugin-laya-advisor.md: document harness/plugins/laya-advisor.js — when the Laya advisor hook fires, the below-60% mute rule, what it injects, and why it never dumps memory recall. At least 40 lines; include: -qi, advisor, hook, mute. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md) -ge 40",
   "cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md && grep -qi advisor /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md && grep -qi hook /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md && grep -qi mute /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-advisor.md"
  ]
 ],
 [
  "day6-4",
  "Create docs/plugin-laya-reasoner.md: document harness/plugins/laya-reasoner.js — the reasoning prompt shape, how Laya suggestions are surfaced to the agent, and its failure modes. At least 40 lines; include: -qi, laya, prompt. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md) -ge 40",
   "cmd: grep -qi reasoner /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md && grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md && grep -qi prompt /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-laya-reasoner.md"
  ]
 ],
 [
  "day6-5",
  "Create docs/plugins-index.md: one section per shipped plugin (completion-loop, context-hygiene, enforcement, laya-advisor, laya-reasoner, observability) — purpose, hook events, config — plus the harness/plugins ↔ plugins/opencode mirror relationship and the drift risk between the two copies (their completion-loop.js already differ slightly). At least 40 lines; include: -qi, mirror, opencode. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md) -ge 40",
   "cmd: grep -qi plugin /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md && grep -qi mirror /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md && grep -qi opencode /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/plugins-index.md"
  ]
 ],
 [
  "day6-6",
  "Create docs/standard-tool.md: document harness/tools/standard-tool.mjs — the idempotent/annotated/versioned tool wrapper, schema declaration, agent-readable errors, and how tools enter the MCP surface. At least 40 lines; include: -qi, schema, annotation, version. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md) -ge 40",
   "cmd: grep -qi tool /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md && grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md && grep -qi annotation /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md && grep -qi version /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/standard-tool.md"
  ]
 ],
 [
  "day6-7",
  "Create docs/evidence.md: module reference for harness/evidence.mjs — evidence record lifecycle, task/session binding, re-validation of current files (byte changes detected), imageProofs fabrication rules, and parity computation. Angle: records and lifecycle — the manifest/pack angle belongs to the separate evidence-pack doc; do not duplicate it. At least 40 lines; include: -qi, record, session, parity. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md) -ge 40",
   "cmd: grep -qi evidence /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md && grep -qi record /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md && grep -qi session /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md && grep -qi parity /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/evidence.md"
  ]
 ],
 [
  "day6-8",
  "Create docs/lessons.md: document harness/lessons.mjs — mineGateFails/recordGateFail/readJsonl, buildLessons scoping by taskId, and how repeated identical failures render as BLOCKED (counts, not vibes). At least 40 lines; include: -qi, gate, blocked, mine. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md) -ge 40",
   "cmd: grep -qi lessons /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md && grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md && grep -qi blocked /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md && grep -qi mine /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/lessons.md"
  ]
 ],
 [
  "day6-10",
  "Create docs/probe.md: document harness/probe.mjs — what a probe captures (runs, outputs), where probe results land, and how probes feed gate/lessons inputs. At least 40 lines; include: -qi, capture, run. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md) -ge 40",
   "cmd: grep -qi probe /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md && grep -qi capture /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md && grep -qi run /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/probe.md"
  ]
 ],
 [
  "day6-11",
  "Create docs/ctx-shim.md: document harness/ctx-shim.mjs — the context shim's role between agent sessions and harness state, what it injects, and its boundaries. At least 40 lines; include: -qi, shim, session. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md) -ge 40",
   "cmd: grep -qi context /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md && grep -qi shim /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md && grep -qi session /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/ctx-shim.md"
  ]
 ],
 [
  "day6-12",
  "Create docs/error-chain.md: document harness/core/error-chain.mjs — per-session error tracking (recordToolResult), lastErrorFile/Time/Count state, and how it enforces the never-stack-an-error rule. At least 40 lines; include: -qi, chain, diagnose. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md) -ge 40",
   "cmd: grep -qi error /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md && grep -qi chain /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md && grep -qi diagnose /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/error-chain.md"
  ]
 ],
 [
  "day6-13",
  "Create docs/payload-shape.md: document harness/core/payload-shape.mjs — the payload shapes it validates/normalizes, why they exist, and their failure behaviour. At least 40 lines; include: -qi, shape, validate. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md) -ge 40",
   "cmd: grep -qi payload /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md && grep -qi shape /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md && grep -qi validate /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/payload-shape.md"
  ]
 ],
 [
  "day6-14",
  "Create docs/gate-core.md: document harness/core/gate-core.mjs — activeState() reuse of evals/harness-score.mjs, GATE OPEN/CLOSED text construction, describeGate, and the 15-minute TTL constant. Angle: gate text/state — cache semantics live in docs/gate-cache.md; do not duplicate it. At least 40 lines; include: -qi, threshold, active. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md) -ge 40",
   "cmd: grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md && grep -qi threshold /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md && grep -qi active /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/gate-core.md"
  ]
 ],
 [
  "day7-1",
  "Create docs/laya-core.md: document harness/core/laya-core.mjs — the shared Laya router client (harness/OpenCode/Cline), ensureServer() boot-with-timeout behaviour, /v1/systemone usage, and the ~/.laya-checkins.jsonl checkin log. At least 40 lines; include: -qi, router, checkin, server. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md) -ge 40",
   "cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md && grep -qi router /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md && grep -qi checkin /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md && grep -qi server /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/laya-core.md"
  ]
 ],
 [
  "day7-2",
  "Create docs/clm-rate.md: document clm-rate.mjs — CLM head ranking of candidates, input/output shapes, and its place in the evaluation ladder (Tier 3 compute per docs/inventory-2026-12-11.md). At least 40 lines; include: -qi, rank, head, score. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md) -ge 40",
   "cmd: grep -qi clm /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md && grep -qi rank /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md && grep -qi head /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md && grep -qi score /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/clm-rate.md"
  ]
 ],
 [
  "day7-3",
  "Create docs/clm-trajectory.md: document clm-trajectory.py — trajectory encoding, the fake-embedder wiring used in tests, and why a missing encoder exits 3 unverifiable instead of faking a ranking. At least 40 lines; include: -qi, trajectory, embed, rank. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md) -ge 40",
   "cmd: grep -qi clm /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md && grep -qi trajectory /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md && grep -qi embed /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md && grep -qi rank /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/clm-trajectory.md"
  ]
 ],
 [
  "day7-4",
  "Create docs/gate-explain.md: document the root gate-explain.mjs tool — what it explains about a gate verdict, its inputs, and how it differs from harness/done/explain.mjs. At least 40 lines; include: -qi, explain, verdict. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md) -ge 40",
   "cmd: grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md && grep -qi explain /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md && grep -qi verdict /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/gate-explain.md"
  ]
 ],
 [
  "day7-5",
  "Create docs/harness-shot.md: document harness-shot.mjs — screenshot capture for harness sessions, size/viewport handling, output paths, and how shots become evidence. At least 40 lines; include: -qi, capture, render. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md) -ge 40",
   "cmd: grep -qi shot /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md && grep -qi capture /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md && grep -qi render /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/harness-shot.md"
  ]
 ],
 [
  "day7-6",
  "Create docs/laya-server.md: document laya-server.mjs and laya-server-fitted.mjs — what each serves, model/weights expectations, and when to use the fitted variant. At least 40 lines; include: -qi, model, weights. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md) -ge 40",
   "cmd: grep -qi server /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md && grep -qi model /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md && grep -qi weights /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/laya-server.md"
  ]
 ],
 [
  "day7-7",
  "Create docs/vm-tools.md: document vm.mjs and vm-gate-status.mjs — Oracle VM interaction, gate cache refresh, VM_HOST opt-in (local-first), and VM_UNKNOWN/VM_PASS labelling. At least 40 lines; include: -qi, gate, cache, refresh. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md) -ge 40",
   "cmd: grep -qi vm /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md && grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md && grep -qi cache /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md && grep -qi refresh /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/vm-tools.md"
  ]
 ],
 [
  "day7-8",
  "Create docs/create-demo-gif.md: document create-demo-gif.mjs — scene/frame composition for the demo GIF, its inputs, and how to regenerate README demo assets. At least 40 lines; include: -qi, frame, scene. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md) -ge 40",
   "cmd: grep -qi gif /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md && grep -qi frame /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md && grep -qi scene /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/create-demo-gif.md"
  ]
 ],
 [
  "day7-9",
  "Create docs/system1.md: document scripts/system1-loop.sh and scripts/system1-up.sh — what System-1 loops do here, launch/retry behaviour, and operational cautions. At least 40 lines; include: -qi, loop, launch. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md) -ge 40",
   "cmd: grep -qi system1 /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md && grep -qi loop /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md && grep -qi launch /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/system1.md"
  ]
 ],
 [
  "day7-10",
  "Create docs/agent-visibility.md: document scripts/agent-visibility/ — the agent room tail view (room.html) and cursor tour (cursor-tour.mjs) over live agent screens, when to use them, and their read-only nature. At least 40 lines; include: -qi, cursor, tour. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md) -ge 40",
   "cmd: grep -qi visibility /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md && grep -qi cursor /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md && grep -qi tour /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/agent-visibility.md"
  ]
 ],
 [
  "day7-11",
  "Create docs/contract-schema.md: consolidate the done-contract schema — every field of steroids.contract.json, the five check kinds (run/file/web/http/json) with their options, normalization limits, and lock/tamper semantics. README has a summary table; this doc is the single-source reference. At least 40 lines; include: -qi, check, schema, lock. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md) -ge 40",
   "cmd: grep -qi contract /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md && grep -qi check /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md && grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md && grep -qi lock /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/contract-schema.md"
  ]
 ],
 [
  "day7-12",
  "Create docs/completions.md: document shell completions — which shells are supported, where completions live, how to install them per shell, and what commands they cover (steroids, done, gate). At least 40 lines; include: -qi, shell, install. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md) -ge 40",
   "cmd: grep -qi completion /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md && grep -qi shell /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md && grep -qi install /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/completions.md"
  ]
 ],
 [
  "day7-13",
  "Create docs/cli-flags.md: exhaustive flag inventory extracted from harness/run.mjs source — every top-level command and every flag it accepts, with defaults and exit codes. This is a source audit: every entry must trace to real code in run.mjs, not to docs/reference.md prose. Effort L: may exceed one window; prioritize the command groups docs.test.mjs lists (done, gate, status, evidence, check, lessons, context, memory, probe, eval, sessions, pin, graph, resume, server, tools, browser, craft, compare, skill, doctor, mcp:capabilities, mcp:inspect). At least 40 lines; include: -qi, flag, exit. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md) -ge 40",
   "cmd: grep -qi command /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md && grep -qi flag /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md && grep -qi exit /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/cli-flags.md"
  ]
 ],
 [
  "day7-14",
  "Create docs/module-map.md: inventory table of every source module in harness/ (incl. core/, done/, plugins/, tools/), scripts/, bin/, mcp/ and root *.mjs — one row each: purpose, approx lines, which evals/*.test.mjs cover it (or NONE), which docs/*.md document it (or NONE). Built by listing files and grepping test imports, NOT from memory. Effort L. At least 40 lines; include: -qi, test, coverage. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md) -ge 40",
   "cmd: grep -qi module /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md && grep -qi test /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md && grep -qi coverage /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/module-map.md"
  ]
 ],
 [
  "day8-1",
  "Create docs/eval-matrix.md: matrix of every evals/ file (tests and helper scripts) — what behaviour each covers, which npm script group runs it (package.json test:* targets), and the coverage gaps that remain (modules with no test). Verify by reading test names, not guessing. Effort L. At least 40 lines; include: -qi, test, gap, coverage. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md) -ge 40",
   "cmd: grep -qi eval /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md && grep -qi test /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md && grep -qi gap /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md && grep -qi coverage /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/eval-matrix.md"
  ]
 ],
 [
  "day8-2",
  "Create docs/done-presets.md: document the done init presets (node, nextjs, python-uv, rust) — every check each preset expands, the condition system (if/if_any/unless/script) that keeps presets honest, and which checks get stripped before writing. At least 40 lines; include: -qi, node, rust. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md) -ge 40",
   "cmd: grep -qi preset /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md && grep -qi node /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md && grep -qi rust /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/done-presets.md"
  ]
 ],
 [
  "day8-3",
  "Create docs/judges.md: document the evaluation judges — code evaluators, calibrated LLM judge, agent-as-a-judge (executed-evidence scoring), and how they combine into eval scores. Angle: how judging works internally; eval-cli.test.mjs already covers CLI exit paths. Effort L. At least 40 lines; include: -qi, score, calibration, abc. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md) -ge 40",
   "cmd: grep -qi judge /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md && grep -qi score /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md && grep -qi calibration /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md && grep -qi abc /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/judges.md"
  ]
 ],
 [
  "day8-4",
  "Create evals/error-chain.test.mjs (node:test) testing error-chain semantics: a failed tool result increments errorCount and records lastErrorFile, a success does not stack on the previous error, per-session state is isolated, and file extraction from tool input works. At least 3 top-level test() calls; must pass node --test. Module mkdirs $HOME/.steroids/harness/state at import — set process.env.HOME to a temp dir BEFORE importing, or test the pure recordToolResult/errorCount semantics inline. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/error-chain.test.mjs",
   "cmd: grep -qi error /home/twigrapper/Projects/steroids-ai-harness/evals/error-chain.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/error-chain.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/error-chain.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/error-chain.test.mjs"
  ]
 ],
 [
  "day8-5",
  "Create evals/payload-shape.test.mjs (node:test) testing payload-shape validation: a well-formed payload passes, a missing required field is rejected, wrong-typed fields are rejected, and normalization is idempotent. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/payload-shape.test.mjs",
   "cmd: grep -qi payload /home/twigrapper/Projects/steroids-ai-harness/evals/payload-shape.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/payload-shape.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/payload-shape.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/payload-shape.test.mjs"
  ]
 ],
 [
  "day8-6",
  "Create evals/gate-core.test.mjs (node:test) testing gate text/state semantics inline: below-threshold renders GATE CLOSED, at/above renders OPEN, an inactive session yields the NO HARNESS TASK ACTIVE form, and the TTL constant is 15 minutes. At least 3 top-level test() calls; must pass node --test. gate-core imports evals/harness-score.mjs via paths.mjs — prefer testing the pure text/state semantics inline (GATE OPEN/CLOSED shape, threshold comparison, TTL constant) rather than importing. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/gate-core.test.mjs",
   "cmd: grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/evals/gate-core.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/gate-core.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/gate-core.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/gate-core.test.mjs"
  ]
 ],
 [
  "day8-7",
  "Create evals/laya-core.test.mjs (node:test) testing laya-core pure logic inline: checkin rows serialize as JSONL with the expected fields, valid option letters parse to choices, invalid/empty replies yield abstain-shaped results, and confidence gating accepts/rejects at the boundary. At least 3 top-level test() calls; must pass node --test. NEVER call ensureServer() (it spawns a detached server) and never make network calls — test pure helpers inline (checkin row formatting, answer/confidence parsing, option-letter validation). At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-core.test.mjs",
   "cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/evals/laya-core.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-core.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-core.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/laya-core.test.mjs"
  ]
 ],
 [
  "day8-8",
  "Create evals/done-explain.test.mjs (node:test) testing explain formatting: a failing check names the check and shows an output tail, a passing verdict explains success, and a missing/absent last block is reported honestly instead of throwing. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/done-explain.test.mjs",
   "cmd: grep -qi explain /home/twigrapper/Projects/steroids-ai-harness/evals/done-explain.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/done-explain.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/done-explain.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/done-explain.test.mjs"
  ]
 ],
 [
  "day8-9",
  "Create evals/ctx-shim.test.mjs (node:test) testing ctx-shim semantics inline: context assembly includes the active-task facts it promises, omits them when no task is active, and never leaks secret-looking values. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/ctx-shim.test.mjs",
   "cmd: grep -qi context /home/twigrapper/Projects/steroids-ai-harness/evals/ctx-shim.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/ctx-shim.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/ctx-shim.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/ctx-shim.test.mjs"
  ]
 ],
 [
  "day8-10",
  "Create evals/probe.test.mjs (node:test) testing probe result semantics inline: a probe records command + exit status, failing probes are retained (not dropped), and probe output is capped/truncated as the source does. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/probe.test.mjs",
   "cmd: grep -qi probe /home/twigrapper/Projects/steroids-ai-harness/evals/probe.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/probe.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/probe.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/probe.test.mjs"
  ]
 ],
 [
  "day8-11",
  "Create evals/queue-once.test.mjs (node:test) testing queue-once decision logic inline: a single-shot claim/verify/run decision returns the right action for each queue state (idle, active item, finished item), and never claims twice in one run. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/queue-once.test.mjs",
   "cmd: grep -qi queue /home/twigrapper/Projects/steroids-ai-harness/evals/queue-once.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/queue-once.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/queue-once.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/queue-once.test.mjs"
  ]
 ],
 [
  "day8-12",
  "Create evals/paths.test.mjs (node:test) testing harness/paths.mjs resolution: importLib resolves repo-relative modules from a different cwd, resolved paths are absolute and inside the repo, and a missing module yields a clear error. At least 3 top-level test() calls; must pass node --test. Use a temp HOME where needed; do not write outside the temp dir. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/paths.test.mjs",
   "cmd: grep -qi path /home/twigrapper/Projects/steroids-ai-harness/evals/paths.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/paths.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/paths.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/paths.test.mjs"
  ]
 ],
 [
  "day8-14",
  "Create evals/cline-watcher.test.mjs (node:test) testing cline-watcher semantics inline: the watcher detects the events it promises (task start/finish), ignores unrelated lines, and never double-reports one event. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/cline-watcher.test.mjs",
   "cmd: grep -qi cline /home/twigrapper/Projects/steroids-ai-harness/evals/cline-watcher.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/cline-watcher.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/cline-watcher.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/cline-watcher.test.mjs"
  ]
 ],
 [
  "day9-1",
  "Create evals/enforcement.test.mjs (node:test) testing the enforcement plugin inline: denied actions produce a recorded violation, allowed actions pass through silently, and the plugin never silently drops a call without recording. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/enforcement.test.mjs",
   "cmd: grep -qi violation /home/twigrapper/Projects/steroids-ai-harness/evals/enforcement.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/enforcement.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/enforcement.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/enforcement.test.mjs"
  ]
 ],
 [
  "day9-2",
  "Create evals/observability.test.mjs (node:test) testing the observability plugin inline: events are appended as JSONL rows with the expected fields, malformed events are skipped not fatal, and ordering is preserved. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/observability.test.mjs",
   "cmd: grep -qi audit /home/twigrapper/Projects/steroids-ai-harness/evals/observability.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/observability.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/observability.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/observability.test.mjs"
  ]
 ],
 [
  "day9-3",
  "Create evals/laya-advisor.test.mjs (node:test) testing laya-advisor logic inline: suggestions below the confidence mute threshold are suppressed, above-threshold suggestions are surfaced, and a failing/absent Laya yields no suggestion (never a fabricated one). At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-advisor.test.mjs",
   "cmd: grep -qi advisor /home/twigrapper/Projects/steroids-ai-harness/evals/laya-advisor.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-advisor.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-advisor.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/laya-advisor.test.mjs"
  ]
 ],
 [
  "day9-4",
  "Create evals/laya-reasoner.test.mjs (node:test) testing laya-reasoner prompt/response handling inline: the prompt includes the task facts it promises, a well-formed reply maps to a suggestion, and a malformed reply degrades gracefully. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-reasoner.test.mjs",
   "cmd: grep -qi reasoner /home/twigrapper/Projects/steroids-ai-harness/evals/laya-reasoner.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-reasoner.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-reasoner.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/laya-reasoner.test.mjs"
  ]
 ],
 [
  "day9-5",
  "Create evals/gate-explain.test.mjs (node:test) testing gate-explain formatting inline: a CLOSED verdict explains why (score below threshold), an OPEN verdict explains completion, and a missing cache/stale verdict is reported as unknown-fail rather than pass. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/gate-explain.test.mjs",
   "cmd: grep -qi explain /home/twigrapper/Projects/steroids-ai-harness/evals/gate-explain.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/gate-explain.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/gate-explain.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/gate-explain.test.mjs"
  ]
 ],
 [
  "day9-6",
  "Create evals/harness-shot.test.mjs (node:test) testing harness-shot pure logic inline: size specs (WxH lists) parse correctly, bad specs are rejected, and output path construction is deterministic. At least 3 top-level test() calls; must pass node --test. Do NOT capture real screenshots — test pure arg/size/output-path logic inline only. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/harness-shot.test.mjs",
   "cmd: grep -qi shot /home/twigrapper/Projects/steroids-ai-harness/evals/harness-shot.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/harness-shot.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/harness-shot.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/harness-shot.test.mjs"
  ]
 ],
 [
  "day9-7",
  "Create evals/clm-rate.test.mjs (node:test) testing CLM rating logic inline: candidate ranking orders by score, ties break deterministically, and empty candidate lists yield an empty ranking instead of throwing. At least 3 top-level test() calls; must pass node --test. Do NOT execute clm-rate or spawn any server — inline pure ranking/scoring logic only. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/clm-rate.test.mjs",
   "cmd: grep -qi rate /home/twigrapper/Projects/steroids-ai-harness/evals/clm-rate.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/clm-rate.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/clm-rate.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/clm-rate.test.mjs"
  ]
 ],
 [
  "day9-9",
  "Create evals/laya-server.test.mjs (node:test) testing laya-server pure logic inline: route decisions map known paths to handlers and unknown paths to 404-shaped results, and response bodies carry the fields clients expect. At least 3 top-level test() calls; must pass node --test. Do NOT bind ports or spawn servers — test pure request/response shaping or route-decision logic inline. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-server.test.mjs",
   "cmd: grep -qi server /home/twigrapper/Projects/steroids-ai-harness/evals/laya-server.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-server.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-server.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/laya-server.test.mjs"
  ]
 ],
 [
  "day9-10",
  "Create evals/sim-ledger.test.mjs (node:test) testing SIM ledger semantics inline (temp dirs only): appending rows preserves order, problem records resolve exactly once, and reading an empty ledger yields no problems instead of throwing. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/sim-ledger.test.mjs",
   "cmd: grep -qi ledger /home/twigrapper/Projects/steroids-ai-harness/evals/sim-ledger.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/sim-ledger.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/sim-ledger.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/sim-ledger.test.mjs"
  ]
 ],
 [
  "day9-11",
  "Create evals/visual-compare.test.mjs (node:test) testing comparison logic inline: identical inputs report a match, differing inputs report the diff region/count, and degenerate inputs (missing file, empty buffer) fail honestly. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/visual-compare.test.mjs",
   "cmd: grep -qi compare /home/twigrapper/Projects/steroids-ai-harness/evals/visual-compare.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/visual-compare.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/visual-compare.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/visual-compare.test.mjs"
  ]
 ],
 [
  "day9-12",
  "Create evals/vm-tools.test.mjs (node:test) testing VM gate tooling inline: an unreachable VM yields VM_UNKNOWN (never a pass), a fresh cache within TTL is used, and a stale cache fails closed. At least 3 top-level test() calls; must pass node --test. No network/VM calls — inline label/cache semantics only. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/vm-tools.test.mjs",
   "cmd: grep -qi gate /home/twigrapper/Projects/steroids-ai-harness/evals/vm-tools.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/vm-tools.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/vm-tools.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/vm-tools.test.mjs"
  ]
 ],
 [
  "day9-13",
  "Create evals/memory-recall.test.mjs (node:test) testing memory-recall formatting inline (temp HOME): recalled items render in the expected shape, empty memory yields an empty (not error) result, and oversized recalls are capped. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/memory-recall.test.mjs",
   "cmd: grep -qi recall /home/twigrapper/Projects/steroids-ai-harness/evals/memory-recall.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/memory-recall.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/memory-recall.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/memory-recall.test.mjs"
  ]
 ],
 [
  "day9-14",
  "Create evals/create-demo-gif.test.mjs (node:test) testing demo-GIF composition inline: the scene list matches the four early-exit scenes, frame ordering is deterministic, and an unknown scene name is rejected. At least 3 top-level test() calls; must pass node --test. Do NOT render a real GIF — test frame/scene composition logic inline. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/create-demo-gif.test.mjs",
   "cmd: grep -qi frame /home/twigrapper/Projects/steroids-ai-harness/evals/create-demo-gif.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/create-demo-gif.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/create-demo-gif.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/create-demo-gif.test.mjs"
  ]
 ],
 [
  "day10-1",
  "Create evals/mcp-resources.test.mjs (node:test) testing the MCP resource catalog: every listed resource has a URI and a title, resource content is fetchable and non-empty for a known URI, and an unknown URI yields a clear error. At least 3 top-level test() calls; must pass node --test. mcp-core.test.mjs already covers MCPPrompts/prompts-get and ServerRegistry/ToolDiscovery/StandardTool — this file must target the RESOURCE catalog shape only (resources/list entries, URI shapes, content types), not re-test what mcp-core covers. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/mcp-resources.test.mjs",
   "cmd: grep -qi resource /home/twigrapper/Projects/steroids-ai-harness/evals/mcp-resources.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/mcp-resources.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/mcp-resources.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/mcp-resources.test.mjs"
  ]
 ],
 [
  "day10-2",
  "Create evals/browser-agent.test.mjs (node:test) testing decide() Vega gating inline: a gated singleton choice with route=auto and sufficient confidence is applied, an abstain reply yields an error action (choice never applied), a classic/no-route reply is rejected as vega-gated, and low confidence falls back. At least 3 top-level test() calls; must pass node --test. browser-wait.test.mjs covers pageReady/waitForPage/buildDecisionInput — this file must target decide() gating only (acceptVegaChoice integration: route/abstain/confidence/unbound), inline, with NO network or Vega calls. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/browser-agent.test.mjs",
   "cmd: grep -qi decide /home/twigrapper/Projects/steroids-ai-harness/evals/browser-agent.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/browser-agent.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/browser-agent.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/browser-agent.test.mjs"
  ]
 ],
 [
  "day10-3",
  "Create evals/rules-core.test.mjs (node:test) testing rules-core: rulesSnippet() without domain returns CORE_RULES only, with domain appends the DOMAIN RULES block, the one-task-at-a-time and secrets rules are present in CORE_RULES, and a missing rules-domain.md degrades to empty (not throw). At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/rules-core.test.mjs",
   "cmd: grep -qi rules /home/twigrapper/Projects/steroids-ai-harness/evals/rules-core.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/rules-core.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/rules-core.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/rules-core.test.mjs"
  ]
 ],
 [
  "day10-4",
  "Create evals/package-scripts.test.mjs (node:test): read package.json (read-only) and assert every npm script that references a repo file points at a file that exists (parse each script string for .mjs/.js/.json paths), and that the bin entries resolve. No script may be executed. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/package-scripts.test.mjs",
   "cmd: grep -qi script /home/twigrapper/Projects/steroids-ai-harness/evals/package-scripts.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/package-scripts.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/package-scripts.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/package-scripts.test.mjs"
  ]
 ],
 [
  "day10-5",
  "Create evals/recipes.test.mjs (node:test): every examples/recipes/*.json parses as JSON, carries the fields the README recipe format promises (goal plus checks or equivalent), and no recipe contains absolute /home paths. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/recipes.test.mjs",
   "cmd: grep -qi recipe /home/twigrapper/Projects/steroids-ai-harness/evals/recipes.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/recipes.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/recipes.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/recipes.test.mjs"
  ]
 ],
 [
  "day10-6",
  "Create evals/agent-doc-commands.test.mjs (node:test): extract every `run.mjs <cmd>` command reference from agents/steroids.md and README.md (read-only) and assert each is a real top-level command in harness/run.mjs source — doc-drift detection. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/agent-doc-commands.test.mjs",
   "cmd: grep -qi command /home/twigrapper/Projects/steroids-ai-harness/evals/agent-doc-commands.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/agent-doc-commands.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/agent-doc-commands.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/agent-doc-commands.test.mjs"
  ]
 ],
 [
  "day10-7",
  "Create docs/graph-commands.md: deep-dive on the graph command family — init/plan/step/run/resume/checkpoint/state with their real flags from run.mjs source, session-id rules (ses_ prefix), and checkpoint schema basics. Complements the short reference.md entry. At least 40 lines; include: -qi, plan, checkpoint. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md) -ge 40",
   "cmd: grep -qi graph /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md && grep -qi plan /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md && grep -qi checkpoint /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/graph-commands.md"
  ]
 ],
 [
  "day10-8",
  "Create docs/memory-commands.md: deep-dive on memory record/retrieve/consolidate/stats — the four layers (working/episodic/semantic/procedural), record shapes, and retrieval behaviour, from source. Complements reference.md and ADVANCED.md concepts. At least 40 lines; include: -qi, record, retrieve. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md) -ge 40",
   "cmd: grep -qi memory /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md && grep -qi record /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md && grep -qi retrieve /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/memory-commands.md"
  ]
 ],
 [
  "day10-9",
  "Create docs/tools-commands.md: deep-dive on the progressive tool-discovery surface — search_tools/get_schema/call flow, catalog/stats/meta output, and the token-saving rationale, from source. At least 40 lines; include: -qi, search, catalog. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md) -ge 40",
   "cmd: grep -qi tools /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md && grep -qi search /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md && grep -qi catalog /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/tools-commands.md"
  ]
 ],
 [
  "day10-10",
  "Create docs/eval-commands.md: deep-dive on eval run/abc/code/llm-judge/agent-judge — suites, profile evidence rules, honest exit 3 paths, and the pilot suite, from source. Do not duplicate docs/judges.md internals. At least 40 lines; include: -qi, suite, judge. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md) -ge 40",
   "cmd: grep -qi eval /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md && grep -qi suite /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md && grep -qi judge /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/eval-commands.md"
  ]
 ],
 [
  "day10-11",
  "Create docs/server-commands.md: deep-dive on server list/connect/disconnect/auto — stdio client lifecycle, registry state, and failure handling, from source. At least 40 lines; include: -qi, connect, registry. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md) -ge 40",
   "cmd: grep -qi server /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md && grep -qi connect /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md && grep -qi registry /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/server-commands.md"
  ]
 ],
 [
  "day10-12",
  "Create docs/mcp-commands.md: document mcp:capabilities and mcp:inspect output shapes and how they relate to the steroids-mcp stdio server. Short but real: every claim traceable to source. At least 40 lines; include: -qi, capabilities, inspect. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md) -ge 40",
   "cmd: grep -qi mcp /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md && grep -qi capabilities /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md && grep -qi inspect /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/mcp-commands.md"
  ]
 ],
 [
  "day10-13",
  "Create docs/core-graph-engine.md: module reference for harness/core/graph-engine.mjs — state machine construction, node/edge semantics, step execution, and how checkpoints attach. Module-API angle only; do not re-explain LangGraph-style concepts from ADVANCED.md. TIER 3 — lowest-value docs: graph-checkpoint.test.mjs and ADVANCED.md already cover this ground conceptually; this doc is a module-API reference only. At least 40 lines; include: -qi, state, node. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md) -ge 40",
   "cmd: grep -qi graph /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md && grep -qi state /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md && grep -qi node /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-graph-engine.md"
  ]
 ],
 [
  "day10-14",
  "Create docs/core-memory.md: module reference for harness/core/memory.mjs — the four layers' record shapes, record()/retrieve() contracts, type validation, and context-window behaviour for working memory. TIER 3 — module-API angle only; concepts live in ADVANCED.md. At least 40 lines; include: -qi, episodic, semantic. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md) -ge 40",
   "cmd: grep -qi memory /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md && grep -qi episodic /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md && grep -qi semantic /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-memory.md"
  ]
 ],
 [
  "day11-1",
  "Create docs/core-retrieval.md: module reference for harness/core/retrieval.mjs — retrieval scoring/ranking, tolerance for sparse records (missing tags/payload/steps), and how results feed context injection. TIER 3 — module-API angle only. At least 40 lines; include: -qi, recall, score. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md) -ge 40",
   "cmd: grep -qi retrieval /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md && grep -qi recall /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md && grep -qi score /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-retrieval.md"
  ]
 ],
 [
  "day11-2",
  "Create docs/core-consolidation.md: module reference for harness/core/consolidation.mjs — mergeSimilarFacts behaviour, pattern extraction guarantees (never [object Object]), and consolidation triggers. TIER 3 — module-API angle only. At least 40 lines; include: -qi, merge, fact. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md) -ge 40",
   "cmd: grep -qi consolidation /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md && grep -qi merge /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md && grep -qi fact /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-consolidation.md"
  ]
 ],
 [
  "day11-3",
  "Create docs/core-checkpoint.md: module reference for harness/core/checkpoint.mjs — checkpoint schema validation, path-traversal-safe id handling, getLatest tie-breaking, and migrateState guarantees. TIER 3 — module-API angle only. At least 40 lines; include: -qi, schema, migrate. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md) -ge 40",
   "cmd: grep -qi checkpoint /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md && grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md && grep -qi migrate /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-checkpoint.md"
  ]
 ],
 [
  "day11-4",
  "Create docs/core-human-in-loop.md: module reference for harness/core/human-in-loop.mjs — HumanInLoop/humanApprovalNode semantics, plan approval states (unapproved/rejected/approved), and deny-by-default with no approval record. TIER 3 — module-API angle only; plan-mode.test.mjs covers behaviour. At least 40 lines; include: -qi, plan, human. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md) -ge 40",
   "cmd: grep -qi approval /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md && grep -qi plan /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md && grep -qi human /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-human-in-loop.md"
  ]
 ],
 [
  "day11-5",
  "Create docs/core-orchestrator.md: module reference for harness/core/orchestrator-core.mjs — the structured packet shape (no goal, no raw output, secrets scrubbed), sanitizeName redaction, acceptVegaChoice contract, and decideNextAction guarantees (never done/approve). TIER 3 — orchestrator-core.test.mjs covers behaviour; module-API angle only. At least 40 lines; include: -qi, packet, decide. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md) -ge 40",
   "cmd: grep -qi orchestrator /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md && grep -qi packet /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md && grep -qi decide /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-orchestrator.md"
  ]
 ],
 [
  "day11-6",
  "Create docs/core-tool-discovery.md: module reference for harness/core/tool-discovery.mjs — the 3-layer progressive discovery (search → schema → call), caching, and idempotentHint handling. TIER 3 — mcp-core.test.mjs covers behaviour; module-API angle only. At least 40 lines; include: -qi, progressive, schema. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md) -ge 40",
   "cmd: grep -qi discovery /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md && grep -qi progressive /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md && grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-tool-discovery.md"
  ]
 ],
 [
  "day11-7",
  "Create docs/core-server-registry.md: module reference for harness/core/server-registry.mjs — stdio client creation, connect cleanup (no half-open records), concurrent ensureConnected single-spawn, and per-tool rate limiting. TIER 3 — mcp-core.test.mjs covers behaviour; module-API angle only. At least 40 lines; include: -qi, registry, stdio. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md) -ge 40",
   "cmd: grep -qi server /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md && grep -qi registry /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md && grep -qi stdio /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-server-registry.md"
  ]
 ],
 [
  "day11-8",
  "Create docs/core-state-schema.md: module reference for harness/core/state-schema.mjs — state shape validation (session id rules), migration guarantees (plan/approvals/memory/session identity preserved), and schema versioning. TIER 3 — graph-checkpoint.test.mjs covers migrateState; module-API angle only. At least 40 lines; include: -qi, state, migrate. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md) -ge 40",
   "cmd: grep -qi schema /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md && grep -qi state /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md && grep -qi migrate /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-state-schema.md"
  ]
 ],
 [
  "day11-9",
  "Create docs/core-calibration.md: module reference for harness/core/calibration-core.mjs — scenarioPackets construction (deterministic labels, no goal text, no secrets), packetFromCheckResults, and scoreRow abstain/review rejection. TIER 3 — vega-calibration.test.mjs covers behaviour; module-API angle only. At least 40 lines; include: -qi, scenario, score. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md) -ge 40",
   "cmd: grep -qi calibration /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md && grep -qi scenario /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md && grep -qi score /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-calibration.md"
  ]
 ],
 [
  "day11-10",
  "Create docs/core-vision.md: module reference for harness/core/vision-core.mjs — captionImage flow through the gateway, vision cache location/keys, and stand-in labelling honesty. TIER 3 — captionImage is covered (conditionally skipped) by laya-gateway.test.mjs; keep this doc to the module's cache/labelling behaviour. At least 40 lines; include: -qi, caption, cache. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md) -ge 40",
   "cmd: grep -qi vision /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md && grep -qi caption /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md && grep -qi cache /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/core-vision.md"
  ]
 ],
 [
  "day11-11",
  "Create evals/shell-scripts.test.mjs (node:test): run `bash -n` (syntax-only, no execution) on every .sh file in the repo (setup-laya-upstream.sh, setup-system1.sh, infra/vm-audit.sh, scripts/system1-loop.sh, scripts/system1-up.sh, etc.) and assert all parse. At least 3 top-level test() calls; must pass node --test. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/shell-scripts.test.mjs",
   "cmd: grep -qi bash /home/twigrapper/Projects/steroids-ai-harness/evals/shell-scripts.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/shell-scripts.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/shell-scripts.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/shell-scripts.test.mjs"
  ]
 ],
 [
  "day5-10",
  "Create docs/laya-rate.md: document laya-rate.mjs — how answers are rated, confidence handling, abstain/review rejection, and why this script is never itself used as a gate check (circularity). Documentation only: the checks for this goal must not execute laya-rate. At least 40 lines; include: -qi, rate, confidence, abstain. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md) -ge 40",
   "cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md && grep -qi rate /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md && grep -qi confidence /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md && grep -qi abstain /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/laya-rate.md"
  ]
 ],
 [
  "day9-8",
  "Create evals/laya-rate.test.mjs (node:test) testing laya-rate answer handling inline: a valid choice letter maps to the right option, an invalid letter yields abstain/review, and low confidence routes to the deterministic fallback. At least 3 top-level test() calls; must pass node --test. Do NOT execute laya-rate or spawn a server (its checks would be circular) — inline answer-parsing/fallback logic only. At least 3 top-level test() calls; must pass node --test; include: -qi. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs",
   "cmd: grep -qi laya /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/laya-rate.test.mjs"
  ]
 ],
 [
  "day12-1",
  "Create evals/steroids-mcp.test.mjs (node:test) testing the steroids-mcp.mjs stdio MCP server's protocol surface — spawn the server as a child process, feed it newline-delimited JSON-RPC requests on stdin, and assert: initialize returns serverInfo.name 'steroids-ai-harness'; tools/list returns the 7 steroids_memory_* tools, each with name and description; ping returns an empty result; an unknown method returns JSON-RPC error -32601. Read-only protocol tests only: never call tools/call (it touches memory state), no network, no LLM. If the server does not exit when stdin closes, close/kill the child after reading the expected responses. evals/mcp-resources.test.mjs covers the resource catalog and mcp-core.test.mjs covers ServerRegistry/ToolDiscovery/StandardTool/MCPPrompts — this file targets the stdio wire behavior only. At least 3 top-level test() calls; must pass node --test; include: mcp. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/steroids-mcp.test.mjs",
   "cmd: grep -qi mcp /home/twigrapper/Projects/steroids-ai-harness/evals/steroids-mcp.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/steroids-mcp.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/steroids-mcp.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/steroids-mcp.test.mjs"
  ]
 ],
 [
  "day12-2",
  "Create docs/vm-gate.md: module reference for vm.mjs and vm-gate-status.mjs — the five subcommands (doctor, shell, run, status, help), the local-first rule (with no VM_HOST every remote path refuses with exit 1, no ssh is ever attempted), why nothing uses StrictHostKeyChecking=accept-new (first-time trust happens only in the interactive shell, where a human reads the fingerprint), BatchMode automation and the VM_KNOWN_HOSTS_FILE override, and how vm-gate-status.mjs writes the fail-closed vm-loop-status.json cache (ts/ok/stale/ageSeconds fields) that the completion-loop plugin consumes. Distinguish from docs/vega-gating-audit.md (the gating audit) — do not edit that file. Use relative paths in the doc, never absolute /home/ paths. At least 40 lines; include: vm, fail-closed, ssh, cache. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/vm-gate.md) -ge 40",
   "cmd: grep -qi vm /home/twigrapper/Projects/steroids-ai-harness/docs/vm-gate.md && grep -qi fail-closed /home/twigrapper/Projects/steroids-ai-harness/docs/vm-gate.md && grep -qi ssh /home/twigrapper/Projects/steroids-ai-harness/docs/vm-gate.md && grep -qi cache /home/twigrapper/Projects/steroids-ai-harness/docs/vm-gate.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/vm-gate.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/vm-gate.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/vm-gate.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/vm-gate.md"
  ]
 ],
 [
  "day12-3",
  "Create evals/vm-cli.test.mjs (node:test) testing vm.mjs's local-first semantics by spawning the CLI with VM_HOST forced empty: help exits 0 and prints the doctor/run/status subcommands; run with no command exits non-zero with a usage line; run \"echo hi\" with no VM_HOST exits non-zero stating VM_HOST is not set (the refusal happens before any ssh); status with no VM_HOST exits non-zero and writes a fail-closed cache JSON (ok:false, stale:true) — point HARNESS_GATE_CACHE at a fresh os.tmpdir() path so nothing outside the temp dir is touched. No network, no LLM, no writes outside the temp cache. At least 3 top-level test() calls; must pass node --test; include: vm. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/vm-cli.test.mjs",
   "cmd: grep -qi vm /home/twigrapper/Projects/steroids-ai-harness/evals/vm-cli.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/vm-cli.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/vm-cli.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/vm-cli.test.mjs"
  ]
 ],
 [
  "day12-4",
  "Create docs/claude-context-hook.md: module reference for harness/done/claude-context.mjs — the Claude Code SessionStart/UserPromptSubmit context hook: the stdin JSON protocol (hook_event_name vs hookEventName spellings), the one-JSON-object stdout contract (hookSpecificOutput.additionalContext, echoing hookEventName), the 9,000-char cap with explicit truncation, the fail-open rule (any error means print nothing and exit 0 — a context hook must never block a prompt), why SessionStart uses the full context pack while UserPromptSubmit uses the fast local short form (the measured ~16s Vega round-trip is not worth paying on every prompt), and how this differs from the done Stop hook. Use relative paths in the doc, never absolute /home/ paths. At least 40 lines; include: claude, context, fail-open, hook. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/claude-context-hook.md) -ge 40",
   "cmd: grep -qi claude /home/twigrapper/Projects/steroids-ai-harness/docs/claude-context-hook.md && grep -qi context /home/twigrapper/Projects/steroids-ai-harness/docs/claude-context-hook.md && grep -qi fail-open /home/twigrapper/Projects/steroids-ai-harness/docs/claude-context-hook.md && grep -qi hook /home/twigrapper/Projects/steroids-ai-harness/docs/claude-context-hook.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/claude-context-hook.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/claude-context-hook.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/claude-context-hook.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/claude-context-hook.md"
  ]
 ],
 [
  "day12-5",
  "Create evals/claude-context-hook.test.mjs (node:test) testing harness/done/claude-context.mjs on the UserPromptSubmit path only: spawn the hook with {\"hookEventName\":\"UserPromptSubmit\"} on stdin and assert exit 0 and that stdout is either empty or exactly one JSON object whose hookSpecificOutput.hookEventName echoes the event and whose additionalContext stays within the 9,000-char cap; repeat with the legacy snake_case hook_event_name spelling; assert the short-form context carries the harness context banner. NEVER send SessionStart or unknown events in tests — those paths spawn the full context pack (subprocess, possible advisory calls); this file must stay LLM-free. At least 3 top-level test() calls; must pass node --test; include: context. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/claude-context-hook.test.mjs",
   "cmd: grep -qi context /home/twigrapper/Projects/steroids-ai-harness/evals/claude-context-hook.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/claude-context-hook.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/claude-context-hook.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/claude-context-hook.test.mjs"
  ]
 ],
 [
  "day12-6",
  "Create docs/craft.md: command reference for the run.mjs craft family as implemented in harness/run.mjs — the three steps (REA characterization of the target artifact, the craft-anything visual-parity compare loop, the CRSI-style SIM record written for memory), every flag (--target, --build, --artifact, --craft, --sizes, --label, --threshold, --problem, --why, --predicted, --session) with defaults, the exit-64 usage path, and the best-effort degradation rules (a missing REA analysis provider is a reported limitation, never a hard failure; parity and SIM still run). This is a source trace of the craft case branch, not a copy of docs/reference.md prose — do not edit reference.md. Use relative paths, never absolute /home/ paths. At least 40 lines; include: craft, rea, sim, parity. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/craft.md) -ge 40",
   "cmd: grep -qi craft /home/twigrapper/Projects/steroids-ai-harness/docs/craft.md && grep -qi rea /home/twigrapper/Projects/steroids-ai-harness/docs/craft.md && grep -qi sim /home/twigrapper/Projects/steroids-ai-harness/docs/craft.md && grep -qi parity /home/twigrapper/Projects/steroids-ai-harness/docs/craft.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/craft.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/craft.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/craft.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/craft.md"
  ]
 ],
 [
  "day12-7",
  "Create evals/done-json-check.test.mjs (node:test) testing the runtime behavior of the done contract's json check type (runJson/jsonGet in harness/done/verify.mjs), using the same verifyContract-in-a-temp-project pattern as evals/done-contract.test.mjs: a dot-path equals assertion passes on match and fails on mismatch with a clear detail; exists and contains semantics; the gt/gte/lt/lte comparison boundaries; a nested array path like results[0].id resolves; and a check command that prints non-JSON fails with an honest error instead of crashing. Check commands are trivial node -e printers — no LLM, no network; ledger/latest.json writes stay inside the mkdtemp project dir. evals/done-contract.test.mjs covers json-type normalize validation — this file covers execution only. At least 3 top-level test() calls; must pass node --test; include: json. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/done-json-check.test.mjs",
   "cmd: grep -qi json /home/twigrapper/Projects/steroids-ai-harness/evals/done-json-check.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/done-json-check.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/done-json-check.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/done-json-check.test.mjs"
  ]
 ],
 [
  "day12-8",
  "Create evals/pool-integrity.test.mjs (node:test) statically auditing the live feeder pool in bin/steroids-feeder.mjs (read-only, no queue mutation): parse the WEEK array the same way week24/load-week.mjs does (from 'const WEEK = ' to its closing bracket) and assert every entry is [id, goal, checks] with a non-empty checks array where every check starts with 'cmd: '; ids are unique and match /^(?:day\\d+-\\d+|gap-\\d+)$/; every check string passes blockedCommandReason imported from harness/denylist.mjs (returns null — no circular or secret-touching commands in the pool; that failure class killed day5-10/day9-8 in wave-2); and each goal's checks reference at most one distinct target file path. If an entry fails an assertion, name the offending id and check in the assert message — report the defect, never weaken the audit to make it pass. At least 3 top-level test() calls; must pass node --test; include: pool. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/pool-integrity.test.mjs",
   "cmd: grep -qi pool /home/twigrapper/Projects/steroids-ai-harness/evals/pool-integrity.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/pool-integrity.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/pool-integrity.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/pool-integrity.test.mjs"
  ]
 ],
 [
  "day12-9",
  "Create evals/denylist-adversarial.test.mjs (node:test): an adversarial corpus for blockedCommandReason imported from the live harness/denylist.mjs — quote/separator-prefixed .env variants, ~-prefixed .ssh/.gnupg/.aws/credentials/.git-credentials/.netrc targets, private_key.pem and id_rsa key files, secrets/ and credentials/ directory arguments, and case-shifted spellings, all refused with the secret reason; plus an allow-list of benign commands (normal source reads, the word secret as a grep pattern argument, .env.example template scrubbing) that must pass. Before pinning an expectation, verify the variant against the BLOCKED_COMMAND patterns in the module source: anything the module does not block belongs in the allow-list, not the refuse-list — an over-broad corpus is a false failure. evals/denylist.test.mjs pins the circularity guard and basic secret cases; this file adds the adversarial depth (ROADMAP S5). Import only — no writes, no subprocess. At least 3 top-level test() calls; must pass node --test; include: denylist. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/denylist-adversarial.test.mjs",
   "cmd: grep -qi denylist /home/twigrapper/Projects/steroids-ai-harness/evals/denylist-adversarial.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/denylist-adversarial.test.mjs) -ge 3",
   "cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' /home/twigrapper/Projects/steroids-ai-harness/evals/denylist-adversarial.test.mjs",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/mutation-pin.mjs /home/twigrapper/Projects/steroids-ai-harness/evals/denylist-adversarial.test.mjs"
  ]
 ],
 [
  "day12-10",
  "Create docs/fitted-orchestrator.md: pipeline guide for the fitted-orchestrator eval — how fit-orchestrator-policy.py fits a policy from real queue rows (built by evals/build-orchestrator-rows.mjs), what evals/fitted-orchestrator/ holds (calibration.json, fit-report.json, gate.json, gate-fixed.json, manifest.json), how gate-fitted-policy.mjs runs the production acceptVegaChoice gate over held-out packets against base (8766) and fitted (8792) servers reporting acceptRate/rejectReasons/agreement, and how laya-server-fitted.mjs + serve-fitted-policy.py serve the fitted policy on its own port without touching the shared 8766 vega server. Measurement-only framing: nothing in this pipeline writes task state or approves done. Read the sources; do NOT run the pipeline or any server. The internal evals/fitted-orchestrator/README.md stays as-is — this doc is the user-facing entry point. Use relative paths, never absolute /home/ paths. At least 40 lines; include: fitted, calibration, policy, 8792. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/fitted-orchestrator.md) -ge 40",
   "cmd: grep -qi fitted /home/twigrapper/Projects/steroids-ai-harness/docs/fitted-orchestrator.md && grep -qi calibration /home/twigrapper/Projects/steroids-ai-harness/docs/fitted-orchestrator.md && grep -qi policy /home/twigrapper/Projects/steroids-ai-harness/docs/fitted-orchestrator.md && grep -qi 8792 /home/twigrapper/Projects/steroids-ai-harness/docs/fitted-orchestrator.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/fitted-orchestrator.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/fitted-orchestrator.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/fitted-orchestrator.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/fitted-orchestrator.md"
  ]
 ],
 [
  "day12-11",
  "Create docs/engine-parity.md: methodology doc for evals/engine-parity.mjs — the head-to-head of live Vega (8766) vs the classic English encoder (8790) on production orchestrator traffic: the structured vs natural packet classes, how the deterministic label for natural packets is computed from shadow counters (never hand-written), why acceptVegaChoice is imported read-only so both engines face the literal production predicate, the sequential-request design, and the measurement-only guarantees (no task state, never approves done, never restarts or re-points a server). Document the design by reading the source; do NOT execute the measurement (it needs live servers). Use relative paths, never absolute /home/ paths. At least 40 lines; include: parity, packet, vega, deterministic. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/engine-parity.md) -ge 40",
   "cmd: grep -qi parity /home/twigrapper/Projects/steroids-ai-harness/docs/engine-parity.md && grep -qi packet /home/twigrapper/Projects/steroids-ai-harness/docs/engine-parity.md && grep -qi vega /home/twigrapper/Projects/steroids-ai-harness/docs/engine-parity.md && grep -qi deterministic /home/twigrapper/Projects/steroids-ai-harness/docs/engine-parity.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/engine-parity.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/engine-parity.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/engine-parity.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/engine-parity.md"
  ]
 ],
 [
  "day12-12",
  "Create docs/loop-agent.md: module reference for scripts/loop-agent.mjs — the done-loop driver's protocol: how it invokes the brain (LOOP_AGENT_BRAIN), parses the reply envelope, refuses replies that try to rewrite the contract or escape the task directory, feeds the previous verifier failure back into the next retry, and derives its wall-clock bound from BRAIN_TIMEOUT_MS (the wave-3 invariant: wall >= 3*timeout + backoff margin). Distinguish from docs/loop-runbook.md (operations) and the root LOOPING.md (concept) — do not edit either; this file is the module protocol reference that evals/loop-agent.test.mjs pins. Use relative paths, never absolute /home/ paths. At least 40 lines; include: loop, reply, retry, envelope. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/loop-agent.md) -ge 40",
   "cmd: grep -qi loop /home/twigrapper/Projects/steroids-ai-harness/docs/loop-agent.md && grep -qi reply /home/twigrapper/Projects/steroids-ai-harness/docs/loop-agent.md && grep -qi retry /home/twigrapper/Projects/steroids-ai-harness/docs/loop-agent.md && grep -qi envelope /home/twigrapper/Projects/steroids-ai-harness/docs/loop-agent.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/loop-agent.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/loop-agent.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/loop-agent.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/loop-agent.md"
  ]
 ],
 [
  "gap-1",
  "Create docs/queue-seal.md: module reference for scripts/queue-seal.mjs — sealTaskInputs/resealTaskInputs/sealedInputs/restoreSealedInputs/isSealed/dropStaleSeals, the seal format (a copy and a hash of every file in the task directory at pickup, kept under <queue>/sealed/<task>/), the inputs_restored log when changed inputs are put back before the verifier reads, re-sealing when a contract is sharpened mid-flight, and stale-seal dropping. Complements docs/queue-law.md (the law of the queue) by documenting the seal module API; do not edit queue-law.md. Use relative paths, never absolute /home/ paths. At least 40 lines; include: -qi, seal, restore, sealed. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/queue-seal.md) -ge 40",
   "cmd: grep -qi seal /home/twigrapper/Projects/steroids-ai-harness/docs/queue-seal.md && grep -qi restore /home/twigrapper/Projects/steroids-ai-harness/docs/queue-seal.md && grep -qi sealed /home/twigrapper/Projects/steroids-ai-harness/docs/queue-seal.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/queue-seal.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/queue-seal.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/queue-seal.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/queue-seal.md"
  ]
 ],
 [
  "gap-2",
  "Create docs/runner-lock.md: module reference for scripts/runner-lock.mjs — acquire/heartbeat/release, the { pid, at } lock file, DEFAULT_MAX_AGE_MS (30-minute) staleness, stale-lock takeover so a crashed runner can never block the queue, and holder-only heartbeating; why exactly one runner may own a queue at a time. docs/queue-law.md documents the queue law and does not cover the runner lock — do not duplicate it. Use relative paths, never absolute /home/ paths. At least 40 lines; include: -qi, lock, stale, heartbeat. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/runner-lock.md) -ge 40",
   "cmd: grep -qi lock /home/twigrapper/Projects/steroids-ai-harness/docs/runner-lock.md && grep -qi stale /home/twigrapper/Projects/steroids-ai-harness/docs/runner-lock.md && grep -qi heartbeat /home/twigrapper/Projects/steroids-ai-harness/docs/runner-lock.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/runner-lock.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/quality-check.mjs --gate 30 /home/twigrapper/Projects/steroids-ai-harness/docs/runner-lock.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/structural-check.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/runner-lock.md",
   "cmd: node /home/twigrapper/Projects/steroids-ai-harness/scripts/quality/check-doc-links.mjs /home/twigrapper/Projects/steroids-ai-harness/docs/runner-lock.md"
  ]
 ],
 [
  "day14-1",
  "Create evals/contract-file.test.mjs: validate the SHIPPED steroids.contract.json against the normalizer from harness/done/contract.mjs (read-only import) — angle: the real artifact stays schema-valid as the code evolves. done-contract.test.mjs covers the normalizer itself; keep this file-artifact-focused. At least 3 top-level test() calls; must pass node --test; include: contract. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/contract-file.test.mjs",
   "cmd: grep -qi contract /home/twigrapper/Projects/steroids-ai-harness/evals/contract-file.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/contract-file.test.mjs) -ge 3"
  ]
 ],
 [
  "day14-2",
  "Create evals/harness-score.test.mjs: test harness-score.mjs activeState/scoring shape (used by gate-core and the context-hygiene plugin) — no test covers it directly today. Temp dirs only. At least 3 top-level test() calls; must pass node --test; include: score. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/harness-score.test.mjs",
   "cmd: grep -qi score /home/twigrapper/Projects/steroids-ai-harness/evals/harness-score.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/harness-score.test.mjs) -ge 3"
  ]
 ],
 [
  "day14-3",
  "Create evals/agent-judge.test.mjs: test agent-as-a-judge internals inline — executed-evidence verdict parsing, agreement scoring shapes, and honest handling of missing evidence. No LLM calls. eval-cli.test.mjs covers the CLI exit paths; target judge prompt/verdict-parsing internals only. At least 3 top-level test() calls; must pass node --test; include: judge. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/agent-judge.test.mjs",
   "cmd: grep -qi judge /home/twigrapper/Projects/steroids-ai-harness/evals/agent-judge.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/agent-judge.test.mjs) -ge 3"
  ]
 ],
 [
  "day14-4",
  "Create evals/code-evaluators.test.mjs: test code-evaluator shapes — pass/fail/unverifiable classification, JUnit-adjacent edge handling, and score aggregation. Inline, no subprocesses. At least 3 top-level test() calls; must pass node --test; include: evaluator. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/code-evaluators.test.mjs",
   "cmd: grep -qi evaluator /home/twigrapper/Projects/steroids-ai-harness/evals/code-evaluators.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/code-evaluators.test.mjs) -ge 3"
  ]
 ],
 [
  "day14-5",
  "Create evals/llm-judge.test.mjs: test llm-judge response parsing inline — well-formed verdicts map to scores, malformed verdicts yield honest failures (never silent success). No LLM calls. At least 3 top-level test() calls; must pass node --test; include: judge. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/llm-judge.test.mjs",
   "cmd: grep -qi judge /home/twigrapper/Projects/steroids-ai-harness/evals/llm-judge.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/llm-judge.test.mjs) -ge 3"
  ]
 ],
 [
  "day14-6",
  "Create evals/pilot-tasks.test.mjs: test pilot task definitions — every task carries goal+checks, ids are unique, and pre-registered criteria are present. Read-only shape checks. At least 3 top-level test() calls; must pass node --test; include: pilot. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/pilot-tasks.test.mjs",
   "cmd: grep -qi pilot /home/twigrapper/Projects/steroids-ai-harness/evals/pilot-tasks.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/pilot-tasks.test.mjs) -ge 3"
  ]
 ],
 [
  "day14-7",
  "Create evals/harness-eval.test.mjs: test harness-eval aggregation/report shaping inline — score rollups, missing-result handling, and report field completeness.. Target pure aggregation/report-shaping logic only; eval-cli.test.mjs covers CLI behaviour. At least 3 top-level test() calls; must pass node --test; include: eval. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/harness-eval.test.mjs",
   "cmd: grep -qi eval /home/twigrapper/Projects/steroids-ai-harness/evals/harness-eval.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/harness-eval.test.mjs) -ge 3"
  ]
 ],
 [
  "day14-8",
  "Create evals/build-orchestrator-rows.test.mjs: test orchestrator-rows building — row shape from inputs, deterministic ordering, and empty-input handling. Read-only/inline. At least 3 top-level test() calls; must pass node --test; include: rows. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/build-orchestrator-rows.test.mjs",
   "cmd: grep -qi rows /home/twigrapper/Projects/steroids-ai-harness/evals/build-orchestrator-rows.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/build-orchestrator-rows.test.mjs) -ge 3"
  ]
 ],
 [
  "day14-9",
  "Create evals/demo-targets.test.mjs: assert the demo/target sources parse — node --check on examples/targets/demo.mjs and examples/early-exit/demo.mjs, ast.parse on examples/targets/python-app/*.py. Syntax-only: node --check for JS; for Python use ast.parse via `python3 -c` (NO bytecode writes). Do not execute the demos. At least 3 top-level test() calls; must pass node --test; include: demo. (CHECK-CONTRACT)",
  [
   "cmd: node --test /home/twigrapper/Projects/steroids-ai-harness/evals/demo-targets.test.mjs",
   "cmd: grep -qi demo /home/twigrapper/Projects/steroids-ai-harness/evals/demo-targets.test.mjs",
   "cmd: test $(grep -c '^test(' /home/twigrapper/Projects/steroids-ai-harness/evals/demo-targets.test.mjs) -ge 3"
  ]
 ],
 [
  "day13-1",
  "Create docs/memory-recall.md for memory-recall.mjs. At least 40 lines; include: recall, memory. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/memory-recall.md) -ge 40",
   "cmd: grep -qi recall /home/twigrapper/Projects/steroids-ai-harness/docs/memory-recall.md && grep -qi memory /home/twigrapper/Projects/steroids-ai-harness/docs/memory-recall.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/memory-recall.md"
  ]
 ],
 [
  "day13-2",
  "Create docs/queue-once.md for harness/queue-once.mjs. At least 40 lines; include: queue, once. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/queue-once.md) -ge 40",
   "cmd: grep -qi queue /home/twigrapper/Projects/steroids-ai-harness/docs/queue-once.md && grep -qi once /home/twigrapper/Projects/steroids-ai-harness/docs/queue-once.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/queue-once.md"
  ]
 ],
 [
  "day13-3",
  "Create docs/paths.md for harness/paths.mjs. At least 40 lines; include: path, resolve. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/paths.md) -ge 40",
   "cmd: grep -qi path /home/twigrapper/Projects/steroids-ai-harness/docs/paths.md && grep -qi resolve /home/twigrapper/Projects/steroids-ai-harness/docs/paths.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/paths.md"
  ]
 ],
 [
  "day13-4",
  "Create docs/cline-watcher.md for harness/cline-watcher.mjs. CLINE-PLUGIN.md covers the Cline port guide — do not duplicate it. At least 40 lines; include: cline, watcher. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/cline-watcher.md) -ge 40",
   "cmd: grep -qi cline /home/twigrapper/Projects/steroids-ai-harness/docs/cline-watcher.md && grep -qi watcher /home/twigrapper/Projects/steroids-ai-harness/docs/cline-watcher.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/cline-watcher.md"
  ]
 ],
 [
  "day13-5",
  "Create docs/plugin-context-hygiene.md for the 32-line context-hygiene plugin. The plugins-index doc already summarizes it — keep this file distinct. At least 40 lines; include: context, hygiene. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-context-hygiene.md) -ge 40",
   "cmd: grep -qi context /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-context-hygiene.md && grep -qi hygiene /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-context-hygiene.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-context-hygiene.md"
  ]
 ],
 [
  "day13-6",
  "Create docs/plugin-enforcement.md for the 45-line enforcement plugin. At least 40 lines; include: enforcement, violation. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-enforcement.md) -ge 40",
   "cmd: grep -qi enforcement /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-enforcement.md && grep -qi violation /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-enforcement.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-enforcement.md"
  ]
 ],
 [
  "day13-7",
  "Create docs/plugin-observability.md for the 55-line observability plugin. At least 40 lines; include: observability, audit. (CHECK-CONTRACT)",
  [
   "cmd: test $(wc -l < /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-observability.md) -ge 40",
   "cmd: grep -qi observability /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-observability.md && grep -qi audit /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-observability.md",
   "cmd: ! grep -q /home/ /home/twigrapper/Projects/steroids-ai-harness/docs/plugin-observability.md"
  ]
 ]
];;;;;;;

// Unsupsplied pool goals whose target already exists on disk — dropped so the
// brain never overwrites a good doc and no goal passes without work.
const DROP = new Set([18,21,22,23,24,25]);
// v2 quality-ceiling checks (2026-12-18, week24/best/QUALITY-CEILING.md):
// appended at POOL-build time to every UNFED goal; fed/approved items are
// skipped by id so their tamper-pinned fingerprints never change. Doc goals
// get the soup/structure/link gates; test goals get the negative-marker +
// mutation pins. Marked entries are skipped on rebuild (idempotent).
const FED_IDS = new Set((() => {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).fed?.map((f) => f.id) ?? []; }
  catch { return []; }
})());
const withV2 = (id, checks) => {
  if (FED_IDS.has(id) || checks.some((c) => c.includes("scripts/quality/"))) return checks;
  const m = String(checks[0]).match(/<\s*(\/[^\s>]+)>/) || String(checks[0]).match(/(\/[^\s'"]+\.(?:md|mjs))/);
  const p = m && m[1];
  if (!p) return checks;
  return String(checks[0]).includes("wc -l")
    ? [...checks,
        `cmd: node ${REPO}/scripts/quality/quality-check.mjs --gate 30 ${p}`,
        `cmd: node ${REPO}/scripts/quality/structural-check.mjs ${p}`,
        `cmd: node ${REPO}/scripts/quality/check-doc-links.mjs ${p}`]
    : [...checks,
        `cmd: grep -qE 'assert\\.(notEqual|throws|rejects)\\(|!==|\\bfalse\\b|\\bnull\\b' ${p}`,
        `cmd: node ${REPO}/scripts/quality/mutation-pin.mjs ${p}`];
};
const POOL = [
  ...POOL_RAW.filter((_, i) => !DROP.has(i + 1)).map(([goal, checks], i) => {
    const id = `queue-day4-${i + 1}`;
    return { id, goal, checks: withV2(id, checks) };
  }),
  ...WEEK.map(([id, goal, checks]) => ({ id, goal, checks: withV2(id, checks) })),
];

// --- state (disk checkpoint; restart resumes, never re-feeds) ---
function freshState() {
  return { version: 1, startedAt: nowIso(), nextIndex: 0, fed: [], lastFedAt: null };
}
function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!s || s.version !== 1 || !Number.isInteger(s.nextIndex)) return freshState();
    return { ...freshState(), ...s };
  } catch { return freshState(); }
}
function saveState(s) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  fs.renameSync(tmp, STATE_FILE);
}
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || !pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};
function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx" });
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let h = null;
      try { h = JSON.parse(fs.readFileSync(LOCK, "utf8")); } catch { /* recoverable */ }
      const live = h && (h.pid === process.pid || (pidAlive(h.pid) && Date.now() - h.at <= LOCK_STALE_MS));
      if (live) return false;
      try { fs.unlinkSync(LOCK); } catch { /* lost race: retry */ }
    }
  }
  return false;
}
function heartbeat() {
  try {
    const h = JSON.parse(fs.readFileSync(LOCK, "utf8"));
    if (h?.pid !== process.pid) return false;
    fs.writeFileSync(LOCK, JSON.stringify({ ...h, at: Date.now() }));
    return true;
  } catch { return false; }
}
function releaseLock() {
  try {
    const h = JSON.parse(fs.readFileSync(LOCK, "utf8"));
    if (h?.pid === process.pid) fs.unlinkSync(LOCK);
  } catch { /* already gone */ }
}

// K-lane self-feed serialization (PERF-SCALE §2a, wave-12): maybeSelfFeed is
// a read-modify-write of feeder-state.json (nextIndex). K lanes tick
// concurrently; unserialized, two idle lanes can both feed POOL[N] and skip
// POOL[N+1] (goal loss). Short O_EXCL lock with dead-pid/stale recovery
// (pattern: steroids-queue.mjs withLock) — separate from feeder.lock, which
// is the standalone feeder's lifetime lock.
const SELF_LOCK = path.join(STATE_DIR, "feeder-self.lock");
const selfLockSleep = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { /* no SAB: spin anyway */ }
};
function withSelfLock(fn, { tries = 150, waitMs = 20, staleMs = 60000 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const fd = fs.openSync(SELF_LOCK, "wx");
      try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      try { return fn(); } finally { try { fs.unlinkSync(SELF_LOCK); } catch { /* already gone */ } }
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(SELF_LOCK);
        const owner = Number(fs.readFileSync(SELF_LOCK, "utf8"));
        if ((owner && !pidAlive(owner)) || Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(SELF_LOCK);
          continue;
        }
      } catch { /* lock vanished between open and stat: retry */ }
      selfLockSleep(waitMs);
    }
  }
  return null; // lock busy: skip this feed, retry on the next tick
}

// --- queue introspection + feeding (single queue authority: the CLI) ---
function readQueueItems() {
  try { return JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8")).items || []; }
  catch { return []; }
}
const INFLIGHT = new Set(["proposed", "pending", "active"]);
function day4Inflight(items) {
  // Any in-flight queue item blocks the next feed, whatever its day prefix:
  // week-24 goals (day5+) must not be fed while a day4 item is still running.
  return items.filter((i) => INFLIGHT.has(i.status));
}
function runQueue(args) {
  const r = spawnSync(NODE, [QUEUE_MJS, ...args], { cwd: REPO, encoding: "utf8", timeout: 60000 });
  return { status: r.status, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
}
function feedOne(item, index) {
  const existing = readQueueItems().find((i) => i.id === item.id);
  if (!existing) {
    const add = runQueue(["add", item.goal, "--checks", ...item.checks,
      "--session", `ses_feeder_${item.id.replaceAll("-", "_")}`, "--id", item.id, "--workdir", REPO]);
    if (add.status !== 0) return { ok: false, stage: "add", detail: add.out.slice(0, 300) };
  }
  const cur = readQueueItems().find((i) => i.id === item.id);
  if (cur?.status === "proposed") {
    const appr = runQueue(["approve", item.id, "--auto"]);
    if (appr.status !== 0) return { ok: false, stage: "approve", detail: appr.out.slice(0, 300) };
  }
  return { ok: true, index };
}
// wave-21 (FEATURE-AMBITION #10): budget-aware pacing. The worker persists
// its spend state (costUsd — an ESTIMATE, see scripts/cost-meter.mjs — plus
// maxCostUsd cap and window bounds) into worker-state.json; the feeder reads
// it read-only and stretches the feed interval when the PROJECTED window
// spend would exceed maxCostUsd * share. Cap off / worker state missing or
// unreadable / under budget => effectiveIntervalMs() === INTERVAL_MS, i.e.
// byte-identical pacing to today. Over budget it stretches linearly with the
// projection, capped at 10x (pacedIntervalMs); it never shortens and never
// parks (parking is the worker's cost cap's job, not the feeder's).
const WORKER_STATE_FILE = process.env.WORKER_STATE_DIR
  ? path.join(process.env.WORKER_STATE_DIR, "worker-state.json")
  : path.join(STATE_DIR, "worker-state.json");
function readWorkerBudget() {
  try {
    const s = JSON.parse(fs.readFileSync(WORKER_STATE_FILE, "utf8"));
    const started = Date.parse(s.startedAt);
    const deadline = Date.parse(s.deadlineAt);
    return {
      costUsd: Number(s.costUsd) || 0,
      maxCostUsd: Number(s.maxCostUsd) || 0,
      windowMs: Number.isFinite(started) && Number.isFinite(deadline) ? Math.max(1, deadline - started) : 0,
      elapsedMs: Number.isFinite(started) ? Math.max(1, Date.now() - started) : 0,
    };
  } catch { return { costUsd: 0, maxCostUsd: 0, windowMs: 0, elapsedMs: 0 }; }
}
function effectiveIntervalMs(state) {
  const b = readWorkerBudget();
  return pacedIntervalMs({ costUsd: b.costUsd, maxCostUsd: b.maxCostUsd,
    baseIntervalMs: INTERVAL_MS, windowMs: b.windowMs, elapsedMs: b.elapsedMs });
}

const isDue = (state) =>
  !state.lastFedAt || Date.now() - Date.parse(state.lastFedAt) >= effectiveIntervalMs(state);

function statusReport() {
  const state = readState();
  const items = readQueueItems();
  const next = POOL[state.nextIndex] || null;
  return {
    state, poolSize: POOL.length, intervalMs: INTERVAL_MS,
    effectiveIntervalMs: effectiveIntervalMs(state), budget: readWorkerBudget(),
    inflight: day4Inflight(items).map((i) => `${i.id}:${i.status}`),
    due: isDue(state),
    next: next ? { id: next.id, goal: next.goal.slice(0, 120) } : null,
  };
}

// Worker-native entry point: feed the next pool goal iff fewer than
// MAX_INFLIGHT items are in flight and the pacing interval has elapsed.
// Returns a small verdict object; never throws for ordinary queue states
// (feed errors are reported, and the index does not advance so the next tick
// retries). K-lane safe: the feed itself runs under withSelfLock and
// re-checks the gate against fresh state inside it, so concurrent lanes can
// never advance nextIndex past the same pool entry.
export function maybeSelfFeed() {
  if (process.env.WORKER_SELF_FEED === "0") return { fed: false, reason: "disabled" };
  const state = readState();
  const item = POOL[state.nextIndex];
  if (!item) return { fed: false, reason: "pool-exhausted" };
  const inflight = day4Inflight(readQueueItems());
  if (inflight.length >= MAX_INFLIGHT) return { fed: false, reason: "inflight", id: inflight[0].id };
  if (!isDue(state)) {
    return { fed: false, reason: "pace", id: item.id,
      nextAt: new Date(Date.parse(state.lastFedAt) + effectiveIntervalMs(state)).toISOString() };
  }
  const out = withSelfLock(() => {
    const s = readState();
    const it = POOL[s.nextIndex];
    if (!it) return { fed: false, reason: "pool-exhausted" };
    const live = day4Inflight(readQueueItems());
    if (live.length >= MAX_INFLIGHT) return { fed: false, reason: "inflight", id: live[0].id };
    if (!isDue(s)) {
      return { fed: false, reason: "pace", id: it.id,
        nextAt: new Date(Date.parse(s.lastFedAt) + effectiveIntervalMs(s)).toISOString() };
    }
    const r = feedOne(it, s.nextIndex);
    if (!r.ok) return { fed: false, reason: "feed-error", stage: r.stage, id: it.id, detail: r.detail };
    const at = nowIso();
    s.fed.push({ id: it.id, at });
    s.nextIndex += 1;
    s.lastFedAt = at;
    saveState(s);
    return { fed: true, id: it.id };
  });
  return out ?? { fed: false, reason: "feed-lock-busy" };
}
export { POOL, statusReport };

async function mainFeeder() {
const mode = process.argv[2] || "";
if (mode === "--dry-run" || mode === "--status") {
  console.log(JSON.stringify({ event: mode === "--dry-run" ? "dry-run" : "status", ...statusReport() }));
  process.exit(0);
}
if (mode) { console.error(`usage: steroids-feeder.mjs [--dry-run|--status]`); process.exit(64); }

if (!acquireLock()) {
  console.log(JSON.stringify({ event: "lock-held", at: nowIso() }));
  process.exit(0);
}
const stop = () => { saveState(readStateSafe()); releaseLock(); process.exit(0); };
function readStateSafe() { try { return readState(); } catch { return freshState(); } }
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

let state = readState();
console.log(JSON.stringify({ event: "start", at: nowIso(), nextIndex: state.nextIndex, poolSize: POOL.length, intervalMs: INTERVAL_MS }));
for (;;) {
  heartbeat();
  if (state.nextIndex >= POOL.length) {
    console.log(JSON.stringify({ event: "pool-exhausted", at: nowIso(), fed: state.fed.map((f) => f.id) }));
    saveState(state);
    releaseLock();
    process.exit(0);
  }
  const inflight = day4Inflight(readQueueItems());
  if (inflight.length < MAX_INFLIGHT && isDue(state)) {
    const item = POOL[state.nextIndex];
    const r = feedOne(item, state.nextIndex);
    if (!r.ok) {
      console.log(JSON.stringify({ event: "feed-error", at: nowIso(), id: item.id, stage: r.stage, detail: r.detail }));
    } else {
      state.fed.push({ id: item.id, at: nowIso() });
      state.nextIndex += 1;
      state.lastFedAt = nowIso();
      saveState(state);
      console.log(JSON.stringify({ event: "fed", at: nowIso(), id: item.id, nextIndex: state.nextIndex }));
    }
  }
  await sleep(POLL_MS);
}
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  mainFeeder().catch((err) => {
    console.error(`steroids-feeder: ${String(err?.message || err)}`);
    process.exit(1);
  });
}
