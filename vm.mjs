#!/usr/bin/env node
// vm.mjs — one-command CLI for the Oracle VM, so no one has to remember ssh flags.
//
//   node vm.mjs doctor          TCP + host-key + auth checks (read-only, ~5s)
//   node vm.mjs shell [cmd...]  interactive SSH (first run: answer "yes" to the host key)
//   node vm.mjs run "cmd"       run one remote command non-interactively (BatchMode)
//   node vm.mjs status          refresh the harness VM-gate cache (calls vm-gate-status.mjs)
//   node vm.mjs help            this text
//
// Host: VM_HOST env var (same source as vm-gate-status.mjs). Local-first is
// the default: with no VM_HOST set, every remote command refuses to run.
// Fail-closed on purpose: nothing here uses StrictHostKeyChecking=accept-new.
// First-time trust happens only in `shell`, where a human reads the fingerprint
// and answers yes. Everything else uses BatchMode so it can never hang on a prompt.

import process from 'node:process';
import { execFile, execFileSync } from 'node:child_process';

const HOST = process.env.VM_HOST || '';
const GATE_SCRIPT = new URL('vm-gate-status.mjs', import.meta.url).pathname;
const SSH_TIMEOUT = ['-o', 'ConnectTimeout=8'];
// Optional: point at a pre-verified known_hosts file (e.g. /tmp/vm_known_hosts
// whose fingerprint was compared against the recorded one). Unset = ssh defaults.
// Never accept-new; this only supplies an already-verified host key.
const KNOWN_HOSTS = process.env.VM_KNOWN_HOSTS_FILE
  ? ['-o', `UserKnownHostsFile=${process.env.VM_KNOWN_HOSTS_FILE}`]
  : [];

const help = () => {
  console.log(`vm.mjs — access the Oracle VM (${HOST})

  doctor           check TCP/host-key/auth; exit 0 only if non-interactive SSH works
  shell [cmd...]   interactive SSH — first run: compare fingerprint, answer "yes"
  run "cmd"        run a command on the VM without a prompt (automation/gate)
  status           refresh ~/vm-loop-status.json via vm-gate-status.mjs
  help             this text

First time on a new machine:  node vm.mjs shell   (answer "yes", verify auth)
Then automation works:        node vm.mjs run "uptime"
Harness gate:                 node vm.mjs status`);
};

const die = (msg) => { console.error(`vm: ${msg}`); process.exit(1); };
const needHost = () => { if (!HOST) die('VM_HOST is not set — set VM_HOST=user@host to use the VM CLI (local-first is the default)'); };

function sh(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 20000, ...opts }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

async function doctor() {
  needHost();
  console.log(`vm doctor — target ${HOST}`);
  const host = HOST.includes('@') ? HOST.split('@')[1] : HOST;
  const tcp = await sh('nc', ['-z', '-G', '5', host, '22']);
  console.log(`${tcp.code === 0 ? 'PASS' : 'FAIL'}  tcp ${host}:22 — ${tcp.code === 0 ? 'reachable' : 'unreachable'}`);
  const scan = await sh('ssh-keyscan', ['-T', '5', '-t', 'ed25519', host]);
  if (scan.code !== 0) console.log('FAIL  server offered no ed25519 host key');
  else console.log(`PASS  server host key: ${(scan.stdout.split('\n')[0] || '').slice(0, 40)}... (verify with: ssh-keyscan -t ed25519 ${host} | ssh-keygen -lf -)`);
  const auth = await sh('ssh', [...SSH_TIMEOUT, ...KNOWN_HOSTS, '-o', 'BatchMode=yes', HOST, 'true']);
  if (auth.code === 0) {
    console.log('PASS  batch key auth — automation and the harness gate will work');
    return process.exit(0);
  }
  const err = (auth.stderr || '').toLowerCase();
  if (err.includes('host key verification failed') || err.includes('host key is known')) {
    console.log('FAIL  host key not trusted yet');
    die('run once:  node vm.mjs shell   then compare the fingerprint and answer "yes"');
  }
  console.log(`FAIL  auth error: ${(auth.stderr.trim().split('\n').pop() || 'unknown').slice(0, 200)}`);
  die('if it is a key problem, install your key with: ssh-copy-id ' + HOST);
}

function shell(remoteCmd) {
  needHost();
  const args = [...SSH_TIMEOUT, HOST, ...remoteCmd];
  try {
    execFileSync('ssh', args, { stdio: 'inherit' });
  } catch (e) {
    die(`ssh exited ${e.status ?? 1}`);
  }
}

async function run(remoteCmd) {
  needHost();
  const r = await sh('ssh', [...SSH_TIMEOUT, ...KNOWN_HOSTS, '-o', 'BatchMode=yes', HOST, remoteCmd]);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  process.exit(r.code);
}

function status() {
  try {
    execFileSync('node', [GATE_SCRIPT], { stdio: 'inherit' });
  } catch {
    die('vm-gate-status.mjs failed (see output above) — try: node vm.mjs doctor');
  }
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case 'doctor': await doctor(); break;
  case 'shell': shell(rest); break;
  case 'run': {
    const remoteCmd = rest.join(' ').trim();
    if (!remoteCmd) die('usage: node vm.mjs run "<command>"');
    await run(remoteCmd); break;
  }
  case 'status': status(); break;
  case undefined:
  case 'help': default: help(); break;
}