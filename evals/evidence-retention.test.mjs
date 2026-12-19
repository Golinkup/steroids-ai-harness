// evidence-retention.test.mjs - pure retention (prune) logic for evidence artifacts.
// WAVE-8: PINS-PLANNED — no repo module imports the export; pins planned prune logic.
// Pure logic inline: node:test + node:assert only, no filesystem.
// Spec: prune keeps the newest N (unpinned) artifacts, pinned artifacts are
// never pruned, and a dry-run reports what would be removed without removing it.
import test from "node:test";
import assert from "node:assert/strict";

function timestampOf(artifact) {
  const raw = artifact?.ts ?? artifact?.createdAt ?? artifact?.timestamp ?? artifact?.mtime ?? 0;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

function nameOf(artifact) {
  return String(artifact?.id ?? artifact?.name ?? artifact?.path ?? "");
}

function compareNewestFirst(a, b) {
  const byTime = timestampOf(b) - timestampOf(a);
  if (byTime !== 0) return byTime;
  return nameOf(b).localeCompare(nameOf(a));
}

/**
 * Plan/apply evidence retention. Pure: never mutates the input array.
 * @param {Array<{id?:string,name?:string,path?:string,ts?:number,createdAt?:string,pinned?:boolean}>} artifacts
 * @param {{keep?:number,dryRun?:boolean}} [options]
 * @returns {{keep:number,dryRun:boolean,kept:Array,wouldRemove:Array,removed:Array}}
 *   kept/wouldRemove/removed preserve input order. Pinned artifacts are
 *   always kept and do not consume one of the `keep` slots. In dry-run
 *   mode `kept` is the full input, `removed` is empty, and `wouldRemove`
 *   lists exactly what a real run would remove.
 */
function retentionPrune(artifacts, { keep = 3, dryRun = false } = {}) {
  const list = Array.isArray(artifacts) ? [...artifacts] : [];
  const limit = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : 0;

  const unpinnedNewestFirst = list.filter((a) => !a?.pinned).sort(compareNewestFirst);
  const pruneSet = new Set(unpinnedNewestFirst.slice(limit));

  const wouldRemove = list.filter((a) => pruneSet.has(a));
  const survivors = list.filter((a) => !pruneSet.has(a));

  return {
    keep: limit,
    dryRun: Boolean(dryRun),
    kept: dryRun ? list : survivors,
    wouldRemove,
    removed: dryRun ? [] : wouldRemove,
  };
}

function formatRetentionReport(plan) {
  const lines = [];
  if (plan.dryRun) {
    for (const a of plan.wouldRemove) lines.push(`dry-run: would remove ${nameOf(a)}`);
    if (plan.wouldRemove.length === 0) lines.push("dry-run: would remove nothing");
  } else {
    for (const a of plan.removed) lines.push(`removed ${nameOf(a)}`);
    if (plan.removed.length === 0) lines.push("removed nothing");
  }
  for (const a of plan.kept) lines.push(`keep ${nameOf(a)}`);
  return lines.join("\n");
}

export { retentionPrune, formatRetentionReport, timestampOf };

const art = (id, ts, pinned = false) => ({ id, ts, ...(pinned ? { pinned: true } : {}) });
const ids = (list) => list.map((a) => a.id);

test("retention prune keeps the newest N artifacts and prunes older ones", () => {
  const artifacts = [art("oldest", 1), art("newest", 4), art("middle", 2), art("second", 3)];
  const plan = retentionPrune(artifacts, { keep: 2 });
  assert.deepEqual(ids(plan.kept).sort(), ["newest", "second"]);
  assert.deepEqual(ids(plan.removed).sort(), ["middle", "oldest"]);
  assert.deepEqual(ids(plan.wouldRemove).sort(), ["middle", "oldest"]);
  assert.equal(plan.dryRun, false);
});

test("retention never prunes pinned artifacts, even when they are oldest", () => {
  const artifacts = [
    art("pinned-old", 1, true),
    art("old", 2),
    art("newer", 3),
    art("newest", 4),
    art("pinned-new", 5, true),
  ];
  const plan = retentionPrune(artifacts, { keep: 1 });
  // Newest unpinned ("newest") kept; both pinned survive regardless of age.
  assert.deepEqual(ids(plan.kept).sort(), ["newest", "pinned-new", "pinned-old"]);
  assert.deepEqual(ids(plan.removed).sort(), ["newer", "old"]);
  assert.ok(!ids(plan.removed).includes("pinned-old"));
  assert.ok(!ids(plan.removed).includes("pinned-new"));
});

test("retention dry-run reports what would be removed without removing it", () => {
  const artifacts = [art("a", 10), art("b", 20), art("c", 30), art("pinned", 1, true)];
  const before = structuredClone(artifacts);
  const plan = retentionPrune(artifacts, { keep: 1, dryRun: true });

  assert.equal(plan.dryRun, true);
  assert.deepEqual(ids(plan.wouldRemove).sort(), ["a", "b"]);
  assert.deepEqual(plan.removed, []);
  assert.deepEqual(plan.kept, artifacts);
  assert.deepEqual(artifacts, before); // input untouched

  const report = formatRetentionReport(plan);
  assert.ok(report.includes("dry-run: would remove a"));
  assert.ok(report.includes("dry-run: would remove b"));
  assert.ok(!report.includes("dry-run: would remove c"));
  assert.ok(!report.includes("dry-run: would remove pinned"));
});

test("retention prune is pure: a real run does not mutate its input", () => {
  const artifacts = [art("a", 1), art("b", 2), art("c", 3)];
  const plan = retentionPrune(artifacts, { keep: 1 });
  assert.deepEqual(ids(artifacts), ["a", "b", "c"]);
  assert.deepEqual(ids(plan.kept), ["c"]);
  assert.deepEqual(ids(plan.removed), ["a", "b"]);
  assert.match(formatRetentionReport(plan), /removed a/);
});

test("retention handles keep >= count, keep 0, and ISO timestamps", () => {
  const artifacts = [
    { id: "jan", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "mar", createdAt: "2026-03-01T00:00:00.000Z" },
    { id: "feb", createdAt: "2026-02-01T00:00:00.000Z", pinned: true },
  ];
  assert.deepEqual(retentionPrune(artifacts, { keep: 99 }).removed, []);
  assert.deepEqual(ids(retentionPrune(artifacts, { keep: 99 }).kept), ["jan", "mar", "feb"]);

  const zero = retentionPrune(artifacts, { keep: 0 });
  assert.deepEqual(ids(zero.kept), ["feb"]); // pinned survives even keep: 0
  assert.deepEqual(ids(zero.removed).sort(), ["jan", "mar"]);

  const one = retentionPrune(artifacts, { keep: 1 });
  assert.deepEqual(ids(one.kept).sort(), ["feb", "mar"]);
  assert.deepEqual(ids(one.removed), ["jan"]);
});
