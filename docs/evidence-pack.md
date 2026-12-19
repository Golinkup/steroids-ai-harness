# Evidence pack

The evidence pack is the read-only manifest of what a harness run captured.
One command walks the evidence directory, collects every task-bound
`*.evidence.json` record plus each screenshot those records point at, and
prints a JSON object with an entry per file. Each entry carries the absolute
path on the capturing machine, its size in bytes, and its sha256 digest, so
anyone can re-hash a file later and prove it has not changed since capture.

## What goes into the pack

Two kinds of files are listed. First come the evidence records themselves —
the `*.evidence.json` files in the `HARNESS-TASKS` directory under the
harness home. Second come the screenshots: every path in a record's
`screenshots` array is resolved and added next. A path already listed is
skipped, and a file that cannot be read is omitted rather than failing the
run, so the pack never blocks on one bad entry.

## Manifest shape

The output is a small object with a `count` and a `files` array:

```
{
  "count": 2,
  "files": [
    {
      "path": "HARNESS-TASKS/<task>.evidence.json",
      "bytes": 812,
      "sha256": "3b1f4a77c20d9e8ab51c0f6d34a29e07b6c81d5f4a2e90c7b3d1f8a6e54c2091"
    },
    {
      "path": "HARNESS-TASKS/shots/<label>.png",
      "bytes": 40213,
      "sha256": "8ce05b1a9d47f3620a1c8e5b7d349f06c2a810bd3e59f7a4c6b2d0e1f3a5c678"
    }
  ]
}
```

Three fields matter. `path` is absolute so a reviewer on another machine can
map it back to their own checkout. `bytes` is the buffer length as an integer,
matching what `wc -c` reports. `sha256` is 64 lowercase hex characters, the
hex digest of the file's contents.

## Generating a pack

```
node harness/run.mjs evidence pack --json
```

The command only reads: it lists the directory, hashes buffers in memory, and
prints. No task file is written, no check is re-run, and no verdict changes,
which makes the pack safe to produce from any lane, including read-only ones.
The `--json` flag is accepted for symmetry with other commands; the manifest
is printed either way.

## How re-hashing verifies integrity

Integrity rests on the sha256 column. The pack stores
`crypto.createHash("sha256").update(buffer).digest("hex")`, and verifying is
the same computation in reverse: read each listed file, hash its bytes, and
compare the result with the manifest value. A mismatch means the bytes on
disk differ from the bytes that were hashed at capture time — the file was
edited, replaced, or corrupted after the fact. A file that has vanished
breaks verification just as loudly, because it can no longer be hashed at
all. The `bytes` column is the cheap companion check: it catches truncation
and appends even before anyone computes a digest, and it agrees with
`shasum -a 256` and `sha256sum` on the same file.

## What a reviewer checks

A human reads the pack with plain tooling. `jq '.files[] | {path, bytes}'`
gives the inventory, and each screenshot can be opened directly and compared
against the record's claim. The record says which task and session captured
the image, so the reviewer confirms the pack belongs to the run under review
rather than to an older session. Anything odd — a missing digest, a
screenshot that does not match its task, a byte count that looks wrong for an
image — is a reason to reject the run as evidence.

## What CI does with the pack

In automation the pack is the input to a verification step. Run the command,
parse stdout as JSON, then loop over `files`: re-read each path, compute its
sha256, and assert both the digest and the length match the entry. Any
mismatch, missing file, or malformed entry fails the job. The suite ships
that check already — `evidence-pack-verify.test.mjs` asserts the manifest's
shape, then re-hashes every listed file and compares digest and bytes
against the manifest. A passing run therefore means the evidence a reviewer
was shown is byte-for-byte the evidence the harness captured.

## Limits

The pack describes files, not truth. It proves that a screenshot existed and
was not altered; it cannot prove the screenshot shows a passing app. The
capture side supplies that trust separately: a minimum byte size, real PNG or
JPEG magic headers, and a colour-count check on the decoded image, so a blank
file cannot pose as a frame. Concept background lives in
[Learn: Evidence](learn.md#evidence), the CLI surface in
[Reference: evidence](reference.md#evidence), and the hashing helper in
[evidence.mjs](../harness/evidence.mjs).