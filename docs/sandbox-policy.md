# Steroids sandbox policy

This note states how Steroids sandboxing works for agent tasks:
what may be touched by default, what must never be touched,
and how a deliberate escape from the sandbox is approved.

## Principle: allowlist first, deny-by-default

- Only paths, tools, and network destinations on an explicit
  allowlist are permitted inside the sandbox.
- Everything not allowlisted is refused: deny-by-default.
- A missing or ambiguous rule is treated as a denial.
- The sandbox boundary is the workspace root for the session,
  unless an explicit approval widens it.

## Filesystem allowlist

- Read and write inside the workspace, subject to the denylist.
- Read-only access to explicitly named task inputs.
- Write access only to declared outputs and scratch space.
- Writes outside the workspace are deny-by-default.
- Reaching a path is not permission to mutate it.

## Network allowlist

- Outbound traffic is denied unless the destination is
  allowlisted for the task, such as a named API host.
- Package installs and docs lookup need a listed destination;
  they are not implicit network rights.
- Listening sockets and tunnels need explicit approval.
- If no network allowlist is declared, assume access is off.

## Existing denylist for secret paths

The allowlist never overrides the existing denylist in
harness/denylist.mjs, shared by enforcement and auto-rating.
Protected paths include .env files (except .env.example),
credentials, secrets, private keys, certificates, SSH keys,
and folders such as .ssh/ and .gnupg/.
A denylist hit is a hard stop. Do not copy, rename, encode,
or use indirection to read a protected path.

## Deny-by-default writes outside the workspace

- Editing home config, system files, or other projects
  requires an escape approval.
- Installing system packages is an escape, not a normal step.
- Prefer a workspace-local alternative to widening access.
- Temporary files belong in declared workspace scratch space.

## Explicit escape-approval flow

An escape is any action the allowlist would deny.
1. Stop and state the exact paths or destinations, the
   operation, and why the task cannot fit inside the sandbox.
2. Wait for explicit human approval naming that exact scope;
   silence or a prior approval does not carry over.
3. Stay inside the approved scope for that task only;
   approval never overrides the secret-path denylist.
4. Record what was done outside the workspace for audit.
If approval is refused or unclear, continue in-sandbox or
escalate with the failing check named.

## Enforcement

Blocked actions should state the reason, and when in doubt
the agent asks before acting. That is deny-by-default working
as intended, not a delay to work around.
