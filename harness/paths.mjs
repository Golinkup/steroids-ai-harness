// paths.mjs — one resolver for the harness files that live OUTSIDE harness/.
//
// On a host these files sit at ~/.steroids/harness/X.mjs and reach their siblings
// (evals/, laya-rate.mjs, vm-gate-status.mjs) in ~/ with "../../". In this repo the
// same files sit under harness/ with those siblings at the repo root, so the very same
// "../../" import resolves to a different place. Rather than fork the source, resolve
// once here and let both layouts work.
//
// Search order:
//   1. $HARNESS_LIB      — explicit override (a repo root, or a ~)
//   2. <repo>/<rel>     — <this file's parent-of-parent>, i.e. the repo layout
//   3. $HOME/<rel>      — the host layout
//
// Note the repo candidate is tried first on purpose: on a host it does not exist
// (~/.steroids/evals/), so the look-through falls out to ~/evals/ as it should.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const HOME = process.env.HOME || "/home/TWIG";
export const HERE = path.dirname(new URL(import.meta.url).pathname);
const LIB = process.env.HARNESS_LIB;

const candidates = (rel) => [
  LIB && path.join(LIB, rel),
  path.join(HERE, "..", rel),
  path.join(HOME, rel),
].filter(Boolean);

/** Absolute path to a sibling file, or null if it exists nowhere. */
export function findLib(rel) {
  return candidates(rel).find((p) => fs.existsSync(p)) || null;
}

/** Absolute path to a sibling file, throwing a message that says how to fix it. */
export function resolveLib(rel) {
  const hit = findLib(rel);
  if (!hit) {
    throw new Error(`harness/paths.mjs: cannot find ${rel} — set HARNESS_LIB to the directory that holds it`);
  }
  return hit;
}

/** Import a sibling file (named exports), never a bare relative specifier. */
export async function importLib(rel) {
  return import(pathToFileURL(resolveLib(rel)).href);
}