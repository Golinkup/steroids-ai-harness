#!/usr/bin/env node
// compare-harnesses.mjs — thin CLI wrapper (the runner lives in evals/).
import { runCli } from "../evals/compare-harnesses.mjs";

const code = await runCli(process.argv.slice(2));
process.exitCode = code;
