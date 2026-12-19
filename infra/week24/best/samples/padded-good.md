# Lease heartbeat (padded-good control)

A lease is a time-boxed claim on a queue item. The claim carries a TTL; while the
worker holds the claim it writes heartbeat rows into the completion ledger
(`source=worker-heartbeat`), and each heartbeat refreshes the expiry. This document
explains the mechanics; the real prose here is concrete, not keyword soup.

## Claim and TTL

`claimItem()` refuses a second claimant while a live claim exists. A claim is live
when `now < expiresAt`. The default TTL is 30 minutes (`LEASE_TTL_MS`). A heartbeat
row with the same taskId pushes `expiresAt` forward by one TTL, so a working worker
never loses its item mid-run.

## Stalled recovery

If a worker dies, heartbeats stop and the claim eventually expires. The tick loop
then recovers the item: status goes back to `todo`, and the failure is recorded so
the lessons layer can count it. Recovery is idempotent — two ticks racing on the
same expired claim cannot both win, because the state transition is compare-and-set
on the previous status.

## Single active slot

Only one item may be `working` at a time. This is deliberate: the verifier runs one
task at a time and the cost budget is per-task. The queue enforces the slot in
`claimItem()` itself, not in the caller, so a buggy feeder cannot double-claim.

## Why heartbeat, not a long TTL

A long TTL would delay recovery after a crash; a short TTL would risk stealing an
item from a slow worker. Heartbeats decouple the two: the TTL can stay short (30
minutes) because a live worker keeps renewing it. If you are tuning these numbers,
tune the TTL first, then the heartbeat interval to about half the TTL.
