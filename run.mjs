#!/usr/bin/env node
// run.mjs — stable installed entrypoint.
// The CLI lives in harness/run.mjs. `~/.steroids/harness` points at this repo,
// so callers use `node ~/.steroids/harness/run.mjs ...`.
import './harness/run.mjs';
