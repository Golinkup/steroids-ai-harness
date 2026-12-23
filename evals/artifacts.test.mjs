// artifacts.test.mjs - per-check artifact semantics for failure rendering.
// WAVE-8: PINS-PLANNED — the artifacts field is not implemented in the real
// verifier (harness/done/verify.mjs renderFailure has no artifacts support);
// this file pins planned rendering semantics against a local copy. The local
// renderFailure was renamed renderFailureWithArtifacts to stop shadowing the
// real one (incompatible signature).
// Pure logic inline: node:test, node:assert, node:fs only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function artifactsOf(check) {
  const raw = check?.artifacts;
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((p) => typeof p === "string" && p.length > 0);
}

function artifactLines(check, exists = () => true) {
  return artifactsOf(check).map((p) =>
    exists(p) ? "artifact: " + p : "missing artifact: " + p);
}

function renderFailureWithArtifacts(report, checks = [], exists) {
  const byId = new Map(checks.map((c) => [c.id, c]));
  const lines = ["FAILED:"];
  for (const r of report?.results ?? []) {
    if (r.status !== "fail") continue;
    lines.push("x " + r.id + " - " + r.detail);
    lines.push(...artifactLines(byId.get(r.id) ?? r, exists));
  }
  return lines.join("\n");
}

export { artifactsOf, artifactLines, renderFailureWithArtifacts };

test("check with artifacts:[path] surfaces those paths in failure rendering", () => {
  const report = { results: [{ id: "vis", status: "fail", detail: "exited 1" }] };
  const checks = [{ id: "vis", artifacts: ["out/report.png", "out/log.txt"] }];
  const out = renderFailureWithArtifacts(report, checks, () => true);
  assert.ok(out.includes("artifact: out/report.png"));
  assert.ok(out.includes("artifact: out/log.txt"));
});

test("check without artifacts renders no artifact lines", () => {
  const report = { results: [
    { id: "a", status: "fail", detail: "exited 1" },
    { id: "b", status: "fail", detail: "exited 2" },
  ] };
  const checks = [{ id: "a" }, { id: "b", artifacts: [] }];
  const out = renderFailureWithArtifacts(report, checks, () => true);
  assert.ok(!out.includes("artifact"));
  assert.deepEqual(artifactLines({ id: "a" }), []);
  assert.deepEqual(artifactLines({ id: "b", artifacts: [] }), []);
});

test("missing artifact file is reported, not silently skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-artifacts-"));
  try {
    fs.writeFileSync(path.join(dir, "present.txt"), "evidence");
    const exists = (p) => fs.existsSync(path.join(dir, p));
    const report = { results: [{ id: "shot", status: "fail", detail: "exited 1" }] };
    const checks = [{ id: "shot", artifacts: ["present.txt", "gone.png"] }];
    const out = renderFailureWithArtifacts(report, checks, exists);
    assert.ok(out.includes("artifact: present.txt"));
    assert.ok(out.includes("missing artifact: gone.png"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("artifacts render only for the failing check, joined by id", () => {
  const report = { results: [
    { id: "bad", status: "fail", detail: "exited 1" },
    { id: "ok", status: "pass", detail: "exited 0" },
  ] };
  const checks = [
    { id: "bad", artifacts: ["bad-evidence.txt"] },
    { id: "ok", artifacts: ["ok-evidence.txt"] },
  ];
  const out = renderFailureWithArtifacts(report, checks, () => true);
  assert.ok(out.includes("bad-evidence.txt"));
  assert.ok(!out.includes("ok-evidence.txt"));
  assert.deepEqual(artifactsOf({ artifacts: "one.txt" }), ["one.txt"]);
});
