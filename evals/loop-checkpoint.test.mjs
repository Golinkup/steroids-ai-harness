// loop-checkpoint.test.mjs — L6 worktree snapshots and the L1 lane-copy /
// diff-adoption mechanics. All hermetic: every test works inside a mkdtemp.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  hashWorktree, copyWorktree, diffHashes, applyWorktreeDiff,
  snapshotWorktree, restoreCheckpoint, latestCheckpointAttempt,
  resolveRollbackAttempt, checkpointsRoot, clearWorktree,
} from "../harness/done/loop-checkpoint.mjs";

function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-ckpt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const write = (root, rel, content) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
};

test("hashWorktree hashes the worktree but never state, history or deps", (t) => {
  const dir = rig(t);
  write(dir, "a.txt", "A");
  write(dir, "nested/b.txt", "B");
  write(dir, ".steroids/ledger.jsonl", "{}");
  write(dir, ".git/HEAD", "ref");
  write(dir, "node_modules/dep/index.js", "x");

  const hashes = hashWorktree(dir);
  assert.deepEqual([...hashes.keys()].sort(), ["a.txt", "nested/b.txt"]);
  assert.notEqual(hashes.get("a.txt"), hashes.get("nested/b.txt"));
});

test("copyWorktree copies worktree files, skips excluded dirs, symlinks node_modules back", (t) => {
  const dir = rig(t);
  write(dir, "keep.txt", "K");
  write(dir, ".steroids/state.json", "S");
  fs.mkdirSync(path.join(dir, "node_modules/dep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules/dep/index.js"), "D");

  const dst = path.join(dir, "copy-target");
  copyWorktree(dir, dst);
  assert.equal(fs.readFileSync(path.join(dst, "keep.txt"), "utf8"), "K");
  assert.ok(!fs.existsSync(path.join(dst, ".steroids")), "state is not copied");
  assert.ok(fs.lstatSync(path.join(dst, "node_modules")).isSymbolicLink(), "deps are symlinked, not copied");
  assert.equal(fs.readFileSync(path.join(dst, "node_modules/dep/index.js"), "utf8"), "D");
});

test("copyWorktree refuses a symlink whose target escapes the source", (t) => {
  const dir = rig(t);
  write(dir, "a.txt", "A");
  fs.symlinkSync("/etc/passwd", path.join(dir, "escape"));
  assert.throws(() => copyWorktree(dir, path.join(dir, "dst")), /escapes the worktree/);
});

test("diffHashes reports added, modified and deleted paths", () => {
  const before = new Map([["same.txt", "1"], ["mod.txt", "2"], ["gone.txt", "3"]]);
  const after = new Map([["same.txt", "1"], ["mod.txt", "9"], ["new.txt", "4"]]);
  const diff = diffHashes(before, after);
  assert.deepEqual(diff.added, ["new.txt"]);
  assert.deepEqual(diff.modified, ["mod.txt"]);
  assert.deepEqual(diff.deleted, ["gone.txt"]);
});

test("applyWorktreeDiff adopts lane changes, protects the contract, never removes human edits", (t) => {
  const dir = rig(t);
  const root = path.join(dir, "root");
  const lane = path.join(dir, "lane");
  write(root, "contract-ish.txt", "orig");
  write(root, "doomed.txt", "delete me");
  write(root, "human.txt", "hands off");
  write(root, "steroids.contract.json", '{"goal":"x"}');
  const baseline = hashWorktree(root);

  // A human edits human.txt after the baseline; the lane deletes it anyway.
  write(root, "human.txt", "human edited mid-lane");

  write(lane, "contract-ish.txt", "lane version");
  write(lane, "brand-new.txt", "added by lane");
  write(lane, "steroids.contract.json", '{"goal":"weakened"}');
  // doomed.txt and human.txt are absent from the lane: the lane deleted them.

  const adoption = applyWorktreeDiff({ fromDir: lane, toDir: root, baseline, protect: ["steroids.contract.json"] });
  assert.deepEqual(adoption.applied.added, ["brand-new.txt"]);
  assert.deepEqual(adoption.applied.modified, ["contract-ish.txt"]);
  assert.deepEqual(adoption.applied.deleted, ["doomed.txt"], "uncontested deletion is adopted");
  assert.deepEqual(adoption.skipped, ["steroids.contract.json", "human.txt"], "protected path + human-edited deletion");
  assert.equal(fs.readFileSync(path.join(root, "contract-ish.txt"), "utf8"), "lane version");
  assert.equal(fs.readFileSync(path.join(root, "steroids.contract.json"), "utf8"), '{"goal":"x"}', "protected file untouched");
  assert.ok(!fs.existsSync(path.join(root, "doomed.txt")));
  assert.equal(fs.readFileSync(path.join(root, "human.txt"), "utf8"), "human edited mid-lane", "a concurrent human edit is never removed");
});

test("snapshot + restore round-trips the worktree and leaves .steroids alone", (t) => {
  const dir = rig(t);
  write(dir, "a.txt", "original");
  write(dir, "nested/b.txt", "B");
  write(dir, ".steroids/ledger.jsonl", '{"keep":true}\n');

  const snap = snapshotWorktree(dir, 2, { verdict: "DONE_FAIL", costUsd: 0.5 });
  assert.equal(snap.meta.attempt, 2);
  assert.equal(snap.meta.verdict, "DONE_FAIL");
  assert.ok(fs.existsSync(path.join(snap.dir, "tree", "a.txt")));
  assert.ok(fs.existsSync(path.join(snap.dir, "meta.json")));

  // Later attempts wreck the tree…
  fs.writeFileSync(path.join(dir, "a.txt"), "corrupted");
  fs.rmSync(path.join(dir, "nested"), { recursive: true, force: true });
  write(dir, "junk.txt", "bad attempt");

  const restored = restoreCheckpoint(dir, 2);
  assert.equal(restored.attempt, 2);
  assert.equal(restored.meta.verdict, "DONE_FAIL");
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "original", "file restored");
  assert.equal(fs.readFileSync(path.join(dir, "nested/b.txt"), "utf8"), "B", "deleted file restored");
  assert.ok(!fs.existsSync(path.join(dir, "junk.txt")), "post-snapshot junk removed");
  assert.equal(fs.readFileSync(path.join(dir, ".steroids/ledger.jsonl"), "utf8"), '{"keep":true}\n', "state untouched");
});

test("latestCheckpointAttempt and resolveRollbackAttempt find usable snapshots", (t) => {
  const dir = rig(t);
  write(dir, "a.txt", "A");
  assert.equal(latestCheckpointAttempt(dir), 0);
  assert.equal(resolveRollbackAttempt(dir, true), null);
  assert.equal(resolveRollbackAttempt(dir, 1), null);

  snapshotWorktree(dir, 1);
  snapshotWorktree(dir, 3);
  fs.mkdirSync(path.join(checkpointsRoot(dir), "attempt-9"), { recursive: true }); // no tree/ → unusable
  assert.equal(latestCheckpointAttempt(dir), 3);
  assert.equal(resolveRollbackAttempt(dir, true), 3);
  assert.equal(resolveRollbackAttempt(dir, "last"), 3);
  assert.equal(resolveRollbackAttempt(dir, 1), 1);
  assert.equal(resolveRollbackAttempt(dir, 9), null);
  assert.equal(resolveRollbackAttempt(dir, "abc"), null);
});

test("clearWorktree removes everything except state, history and deps", (t) => {
  const dir = rig(t);
  write(dir, "gone.txt", "x");
  write(dir, ".steroids/ledger.jsonl", "y");
  write(dir, "node_modules/dep/x.js", "z");
  clearWorktree(dir);
  assert.ok(!fs.existsSync(path.join(dir, "gone.txt")));
  assert.equal(fs.readFileSync(path.join(dir, ".steroids/ledger.jsonl"), "utf8"), "y");
  assert.equal(fs.readFileSync(path.join(dir, "node_modules/dep/x.js"), "utf8"), "z");
});