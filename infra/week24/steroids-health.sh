#!/usr/bin/env bash
# steroids-health — one-command 24h-worker health check. Read-only: touches no
# files, spawns no daemons. Usage: bash steroids-health.sh
node -e '
const {execSync}=require("child_process"),fs=require("fs");
const H=process.env.HOME,D=H+"/.local/state/steroids-247";
const sh=c=>execSync(c,{encoding:"utf8"}).trim();
const w=JSON.parse(fs.readFileSync(D+"/worker-state.json","utf8"));
const led=fs.readFileSync(H+"/.harness-completion.jsonl","utf8").split("\n").filter(Boolean)
  .map(s=>{try{return JSON.parse(s)}catch{return null}}).filter(Boolean);
const ar=led.filter(r=>r.source==="auto-rate").pop()||{};
const done=new Set(led.filter(r=>r.source==="auto-rate"&&r.complete===true&&Date.now()-Date.parse(r.ts)<864e5).map(r=>r.taskId)).size;
let feed;
try{
  const j=JSON.parse(sh("node "+H+"/Projects/steroids-ai-harness/bin/steroids-feeder.mjs --status"));
  feed=j.next ? j.next.id+(j.due?" DUE-NOW":" nextAt="+new Date(Date.parse(j.state.lastFedAt)+j.intervalMs).toISOString())
              : "POOL EXHAUSTED ("+j.state.nextIndex+"/"+j.poolSize+" fed, none left)";
}catch(e){feed="feeder --status failed: "+e.message.slice(0,80)}
console.log("worker:      ",sh("systemctl --user is-active steroids-worker"),"NRestarts="+sh("systemctl --user show steroids-worker -p NRestarts --value"));
console.log("deadline:    ",((Date.parse(w.deadlineAt)-Date.now())/36e5).toFixed(1)+"h left ("+w.deadlineAt+")");
console.log("last tick:   ",Math.round((Date.now()-Date.parse(w.lastTick))/1000)+"s ago | task:",w.currentTaskId||"-","| attempts:",JSON.stringify(w.goalAttempts));
console.log("last score:  ",(ar.taskId||"-")+" score="+ar.score,"| goals done in 24h:",done);
console.log("next feed:   ",feed);
'