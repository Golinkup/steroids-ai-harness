// node-bin.mjs — find a real Node executable.
//
// Inside the OpenCode server process, `process.execPath` is the `opencode`
// binary, not Node. Spawning a .mjs helper with it makes OpenCode's CLI print
// help and exit. Plain `node script.mjs` runs are fine. Resolve once here and
// use NODE everywhere the harness launches another script.

import { basename } from 'node:path';
import { execFileSync } from 'node:child_process';

const looksLikeNode = /node(\.exe)?$/i.test(basename(process.execPath || ''));

function usable(candidate) {
  if (!candidate) return false;
  try {
    execFileSync(candidate, ['--version'], { stdio: 'ignore', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

let resolved = process.execPath;
if (!looksLikeNode) {
  resolved = [
    process.env.STEROIDS_NODE,
    process.env.NODE_BIN,
    'node',
    '/usr/local/bin/node',
    '/opt/homebrew/bin/node',
  ].find(usable) || 'node';
}

export const NODE = resolved;
