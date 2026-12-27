// loop-checkpoint.mjs — worktree snapshots for `done loop` (roadmap L6) plus
// the isolated lane copies/diff adoption used by parallel lanes (L1).
//
// A checkpoint is a git-stash-style copy of the working tree (everything except
// .steroids state, .git history and node_modules) stored under
// .steroids/loop/checkpoints/attempt-<n>/tree with a meta.json beside it.
// Restoring removes worktree files not in the snapshot and copies the snapshot
// back, leaving .steroids/.git/node_modules untouched.
//
// node: builtins only (evals/deps.test.mjs discipline).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { stateDir } from "./contract.mjs";

export const EXCLUDED_DIRS = new Set([".git", ".steroids", "node_modules"]);

const relPosix = (root, abs) => path.relative(root, abs).split(path.sep).join("/");

function hashFile(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Content hash of every worktree file/symlink, excluding state/history/deps. */
export function hashWorktree(root) {
  const out = new Map();
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (EXCLUDED_DIRS.has(ent.name)) continue;
      const full = path.join(abs, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      try {
        if (ent.isSymbolicLink()) out.set(r, `link:${fs.readlinkSync(full)}`);
        else if (ent.isDirectory()) walk(full, r);
        else if (ent.isFile()) out.set(r, hashFile(full));
        else out.set(r, "other");
      } catch {
        out.set(r, "unreadable");
      }
    }
  };
  walk(path.resolve(root), "");
  return out;
}

function safeResolve(root, rel) {
  const rootAbs = path.resolve(root);
  const target = path.resolve(rootAbs, rel);
  if (target !== rootAbs && !target.startsWith(rootAbs + path.sep)) {
    throw new Error(`refusing path outside worktree: ${rel}`);
  }
  return target;
}

function assertContainedSymlink(src, linkPath) {
  const srcReal = fs.realpathSync(src);
  let target = null;
  try {
    target = fs.realpathSync(linkPath);
  } catch {
    // dangling link: cannot prove its target stays inside
  }
  if (!target || !(target === srcReal || target.startsWith(srcReal + path.sep))) {
    throw new Error(
      `refusing symlink "${path.relative(src, linkPath)}" — its target escapes the worktree`,
    );
  }
}

/**
 * Copy the worktree to dst, excluding .git/.steroids/node_modules and refusing
 * symlinks whose target escapes src. If src has node_modules, dst gets a
 * symlink back to it so contract checks resolve deps without copying them.
 */
export function copyWorktree(src, dst) {
  const srcAbs = path.resolve(src);
  const dstAbs = path.resolve(dst);
  if (srcAbs === dstAbs) throw new Error("refusing to copy a worktree onto itself");
  fs.rmSync(dstAbs, { recursive: true, force: true });
  fs.mkdirSync(dstAbs, { recursive: true });
  const walk = (from, to) => {
    for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
      if (EXCLUDED_DIRS.has(ent.name)) continue;
      const srcPath = path.join(from, ent.name);
      if (path.resolve(srcPath) === dstAbs) continue; // dst nested inside src
      const dstPath = path.join(to, ent.name);
      const st = fs.lstatSync(srcPath);
      if (st.isSymbolicLink()) {
        assertContainedSymlink(srcAbs, srcPath);
        fs.symlinkSync(fs.readlinkSync(srcPath), dstPath);
      } else if (st.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        walk(srcPath, dstPath);
      } else if (st.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  };
  walk(srcAbs, dstAbs);
  const nm = path.join(srcAbs, "node_modules");
  if (fs.existsSync(nm) && !fs.existsSync(path.join(dstAbs, "node_modules"))) {
    fs.symlinkSync(nm, path.join(dstAbs, "node_modules"), "dir");
  }
  return dstAbs;
}

export function diffHashes(before, after) {
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [rel, hash] of after) {
    if (!before.has(rel)) added.push(rel);
    else if (before.get(rel) !== hash) modified.push(rel);
  }
  for (const rel of before.keys()) if (!after.has(rel)) deleted.push(rel);
  added.sort();
  modified.sort();
  deleted.sort();
  return { added, modified, deleted };
}

function copyNode(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    const target = fs.readlinkSync(src);
    fs.rmSync(dst, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.symlinkSync(target, dst);
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      if (EXCLUDED_DIRS.has(ent.name)) continue;
      copyNode(path.join(src, ent.name), path.join(dst, ent.name));
    }
    return;
  }
  if (st.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

/** Copy everything inside src into an existing dst without clearing excluded dirs. */
export function copyTreeContents(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(ent.name)) continue;
    copyNode(path.join(src, ent.name), path.join(dst, ent.name));
  }
}

/** Clear worktree paths outside the excluded state/history/deps directories. */
export function clearWorktree(root) {
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(ent.name)) continue;
    fs.rmSync(path.join(root, ent.name), { recursive: true, force: true });
  }
}

/**
 * Adopt the changes in fromDir (relative to baseline) into toDir. Added and
 * modified files copy over; deletions remove only files that still match the
 * baseline hash (a concurrent human edit is never removed). Protected paths
 * (e.g. steroids.contract.json) are skipped and reported.
 */
export function applyWorktreeDiff({ fromDir, toDir, baseline, protect = [] }) {
  const after = hashWorktree(fromDir);
  const diff = diffHashes(baseline, after);
  const protectedSet = new Set(protect);
  const skipped = [];
  const applied = { added: [], modified: [], deleted: [] };

  for (const rel of [...diff.added, ...diff.modified]) {
    if (protectedSet.has(rel)) {
      skipped.push(rel);
      continue;
    }
    const src = safeResolve(fromDir, rel);
    const dst = safeResolve(toDir, rel);
    if (fs.lstatSync(src).isSymbolicLink()) {
      try {
        assertContainedSymlink(path.resolve(fromDir), src);
      } catch {
        skipped.push(rel);
        continue;
      }
    }
    copyNode(src, dst);
    if (diff.added.includes(rel)) applied.added.push(rel);
    else applied.modified.push(rel);
  }

  for (const rel of diff.deleted) {
    if (protectedSet.has(rel)) {
      skipped.push(rel);
      continue;
    }
    const dst = safeResolve(toDir, rel);
    const current = hashWorktree(toDir).get(rel);
    if (current !== baseline.get(rel)) {
      skipped.push(rel);
      continue;
    }
    fs.rmSync(dst, { recursive: true, force: true });
    applied.deleted.push(rel);
  }

  return { diff, applied, skipped };
}

export function checkpointsRoot(root) {
  return path.join(stateDir(root), "loop", "checkpoints");
}

export function checkpointDir(root, attempt) {
  return path.join(checkpointsRoot(root), `attempt-${attempt}`);
}

/** Snapshot the worktree after an attempt. Returns metadata about the snapshot. */
export function snapshotWorktree(root, attempt, meta = {}) {
  const dir = checkpointDir(root, attempt);
  fs.rmSync(dir, { recursive: true, force: true });
  const tree = path.join(dir, "tree");
  fs.mkdirSync(dir, { recursive: true });
  copyWorktree(root, tree);
  const hashes = hashWorktree(tree);
  const record = {
    attempt: Number(attempt),
    ts: new Date().toISOString(),
    files: hashes.size,
    ...meta,
  };
  fs.writeFileSync(path.join(dir, "meta.json"), `${JSON.stringify(record, null, 2)}\n`);
  return { dir, tree, meta: record };
}

/** Highest attempt number with a checkpoint tree, or 0. */
export function latestCheckpointAttempt(root) {
  let best = 0;
  let entries;
  try {
    entries = fs.readdirSync(checkpointsRoot(root), { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const m = /^attempt-(\d+)$/.exec(ent.name);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > best && fs.existsSync(path.join(checkpointsRoot(root), ent.name, "tree"))) best = n;
  }
  return best;
}

/** Restore a checkpoint into root. Returns meta plus count of restored files. */
export function restoreCheckpoint(root, attempt) {
  const n = Number(attempt);
  if (!Number.isInteger(n) || n < 1) throw new Error(`invalid checkpoint attempt: ${attempt}`);
  const dir = checkpointDir(root, n);
  const tree = path.join(dir, "tree");
  if (!fs.existsSync(tree)) throw new Error(`no checkpoint for attempt ${n} under ${checkpointsRoot(root)}`);
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
  } catch {
    // older/hand-made snapshot without meta still restores its tree
  }
  clearWorktree(root);
  copyTreeContents(tree, root);
  const restored = hashWorktree(root).size;
  return { attempt: n, dir, meta, restored };
}

/** Resolve `--rollback` value: true/"last" -> latest, number -> that attempt. */
export function resolveRollbackAttempt(root, value) {
  const raw = value === true || value === undefined || value === "" || value === "true" || value === "last"
    ? latestCheckpointAttempt(root)
    : Number(value);
  if (!Number.isInteger(raw) || raw < 1) return null;
  return fs.existsSync(path.join(checkpointDir(root, raw), "tree")) ? raw : null;
}

export function checkpointRelative(root, attempt) {
  return relPosix(root, checkpointDir(root, attempt));
}
