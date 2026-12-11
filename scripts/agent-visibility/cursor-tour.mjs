// A82 visible-cursor tour: attaches to EXISTING headed-Chrome (:9335) pages (Room,
// Steroids) + creates Harness/Test-report if missing. Pointer sweeps each screen in
// turn; label names the live agent and shows the newest room line, updated per round.
// Reuse fix over A60: A60 created B1-B4 targets that later died — sweeping dead
// sessions silently. This version re-attaches by URL every start.
import { readFile } from "node:fs/promises";
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Env: CHROME_CDP (default http://127.0.0.1:9335), AGENT_ROOM_LOG (default lanes/agent-room.log).
const CDP = process.env.CHROME_CDP || "http://127.0.0.1:9335";
const ROOM_LOG = process.env.AGENT_ROOM_LOG || "lanes/agent-room.log";
const ver = await (await fetch(`${CDP}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
let id = 0; const pend = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
const send = (method, params = {}, sessionId) => new Promise(res => {
  const i = ++id; pend.set(i, res);
  ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
});

const SCREENS = [
  ["A1 icons + A2 alert-dialog + MAIN room", "http://127.0.0.1:4175/room.html"],
  ["Steroids web (MAIN build surface)", "http://127.0.0.1:4173/"],
  ["Harness 8 tabs (S1 sidebar / S3 assets)", "http://127.0.0.1:4175/"],
  ["Test report (all agents' proof shots)", "http://127.0.0.1:4175/test-report/"],
];
async function ensureTarget(url) {
  const { targetInfos } = (await send("Target.getTargets")).result;
  const hit = targetInfos.find(t => t.type === "page" && (t.url === url || (url !== "http://127.0.0.1:4175/" && t.url.startsWith(url))));
  if (hit) return hit.targetId;
  const t = await send("Target.createTarget", { url });
  return t.result.targetId;
}
async function latestRoomLine() {
  try {
    const txt = await readFile(ROOM_LOG, "utf8");
    const lines = txt.split("\n").filter(Boolean);
    return (lines[lines.length - 1] || "").replace(/\[[^\]]*\]\s*/, "").slice(0, 110);
  } catch { return "room log unreadable"; }
}
const targets = [];
for (const [name, url] of SCREENS) {
  const targetId = await ensureTarget(url);
  const a = await send("Target.attachToTarget", { targetId, flatten: true });
  const sessionId = a.result.sessionId;
  targets.push({ name, targetId, sessionId });
  await send("Runtime.evaluate", { expression: `(()=>{let d=document.getElementById('agent-cursor-label');if(!d){d=document.createElement('div');d.id='agent-cursor-label';d.style.cssText='position:fixed;top:8px;left:8px;z-index:99999;background:#1f6feb;color:#fff;font:600 13px system-ui;padding:6px 12px;border-radius:99px;box-shadow:0 4px 16px #000;max-width:92vw';document.body.appendChild(d)}d.textContent='🖱 ${name} is HERE — watch: '+${JSON.stringify(await latestRoomLine())}})()` }, sessionId).catch(() => {});
  console.log("tab ready:", name, targetId.slice(0, 8));
}
await sleep(2000);
let round = 0;
while (true) {
  round++;
  const latest = await latestRoomLine();
  for (const t of targets) {
    await send("Target.activateTarget", { targetId: t.targetId }).catch(() => {});
    await send("Page.bringToFront", {}, t.sessionId).catch(() => {});
    await send("Runtime.evaluate", { expression: `(()=>{const d=document.getElementById('agent-cursor-label');if(d)d.textContent='🖱 ${t.name} — latest room: '+${JSON.stringify(latest)};window.scrollTo(0,document.body.scrollHeight)})()` }, t.sessionId).catch(() => {});
    for (let i = 0; i <= 10; i++) {
      const x = 120 + i * 110 + (i % 3) * 37, y = 140 + (i % 4) * 130;
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, t.sessionId).catch(() => {});
      await sleep(500);
    }
    console.log(`round ${round} cursor swept ${t.name} | ${latest}`);
  }
}
