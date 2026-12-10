#!/usr/bin/env node
// Refreshes the local cache of the Oracle VM gate status for the OpenCode
// completion-loop plugin. Run manually or from a cron/timer.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const OUT = process.env.HARNESS_GATE_CACHE || path.join(process.env.HOME || '/home/TWIG', 'vm-loop-status.json');
const HOST = process.env.VM_HOST || '';
if (!HOST) {
  // Local-first default: the VM gate is opt-in. No VM_HOST = no SSH attempt;
  // write the same fail-closed cache a failed refresh writes.
  const cache = { ts: new Date().toISOString(), vm: null, ok: false, ageSeconds: 0, stale: true, error: 'VM_HOST not set — local-first mode, VM gate disabled. Set VM_HOST=user@host to enable it.' };
  fs.writeFileSync(OUT, `${JSON.stringify(cache)}\n`);
  console.error(`vm-gate-status: ${cache.error}`);
  process.exit(1);
}
try {
  const raw = execFileSync('ssh', [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
    HOST, 'node /opt/steroids/harness/vm-gate.mjs --status',
  ], { encoding: 'utf8', timeout: 12000 });
  const status = JSON.parse(raw.trim());
  // Just written, so it is fresh by definition. Consumers still recompute the
  // age from `ts`, because a refresh that stops running is exactly the failure
  // this field exists to expose.
  const cache = { ts: new Date().toISOString(), vm: HOST, ok: true, ageSeconds: 0, stale: false, ...status };
  fs.writeFileSync(OUT, `${JSON.stringify(cache, null, 2)}\n`);
  console.log(JSON.stringify(cache));
} catch (e) {
  const cache = { ts: new Date().toISOString(), vm: HOST, ok: false, ageSeconds: 0, stale: true, error: String(e.message).slice(0, 200) };
  fs.writeFileSync(OUT, `${JSON.stringify(cache)}\n`);
  console.error(`vm-gate-status: ${cache.error}`);
  process.exit(1);
}
