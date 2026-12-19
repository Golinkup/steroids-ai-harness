// fakes/sleep-brain.mjs — LOOP_AGENT_BRAIN stand-in for the loop-agent wall test.
// loop-agent.mjs spawns LOOP_AGENT_BRAIN with process.execPath (node runs it),
// so this must be a node script, not a shell script. It holds the event loop
// for 60s so a short LOOP_AGENT_TIMEOUT_MS wall can be proven to kill it.
setTimeout(() => {}, 60000);
