// Reasoning tier for Laya. Uses the model already connected to OpenCode.
// Exposes POST http://127.0.0.1:8767/v1/reason to the loop CLI and advisor.
// Called only on escalation (or explicit --reason), so normal routing stays free.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const HOME = process.env.HOME || '/home/TWIG';
const PORT = Number(process.env.LAYA_REASON_PORT || 8767);
const LOG = path.join(HOME, '.laya-checkins.jsonl');
const sessionModels = new Map();
const textsBySession = new Map();

function log(row) {
  try { fs.appendFileSync(LOG, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`); } catch { /* no-op */ }
}

function parseAnswer(text, optionCount) {
  const raw = String(text || '').trim();
  const obj = raw.match(/\{\s*"choice"\s*:\s*"([A-D])"([\s\S]*?)\}/i);
  let choice = obj ? obj[1].toUpperCase() : null;
  let reason = '';
  let confidence = 0.9;
  if (obj) {
    const r = obj[2].match(/"reason"\s*:\s*"([^"]*)"/i);
    if (r) reason = r[1].slice(0, 300);
    const c = obj[2].match(/"confidence"\s*:\s*([0-9.]+)/i);
    if (c) confidence = Math.max(0, Math.min(1, Number(c[1])));
  }
  if (!choice) {
    const single = raw.match(/^([A-D])\b/i);
    if (single) choice = single[1].toUpperCase();
  }
  if (!choice) return null;
  const index = 'ABCD'.indexOf(choice);
  if (index < 0 || index >= optionCount) return null;
  return { choice, index, reason, confidence };
}

function normalizeModel(m) {
  if (!m) return null;
  if (typeof m === 'string') {
    const [providerID, ...rest] = m.split('/');
    return { providerID, id: rest.join('/') || providerID };
  }
  return { providerID: m.providerID, id: m.id ?? m.modelID ?? m.model };
}

async function generate(ctx, model, prompt) {
  // Use the same model the user is running in OpenCode, through a throwaway
  // session. This avoids the free generate.text quota path.
  if (ctx.session?.create && ctx.session?.prompt && ctx.session?.wait) {
    const created = await ctx.session.create({ title: 'laya-reason' });
    const sid = created.id ?? created.sessionID;
    textsBySession.set(sid, '');
    const run = async () => {
      if (model) await ctx.session.switchModel({ sessionID: sid, model });
      await ctx.session.prompt({ sessionID: sid, text: prompt });
      await ctx.session.wait({ sessionID: sid });
      const captured = textsBySession.get(sid) || '';
      if (captured.trim()) return { text: captured };
      const messages = await ctx.session.context({ sessionID: sid });
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        const role = m.info?.role ?? m.role;
        if (role !== 'assistant') continue;
        const text = (m.parts || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
        if (text) return { text };
      }
      log({
        kind: 'reasoner-debug',
        dump: JSON.stringify(messages.slice(-3).map((m) => ({
          role: m.info?.role ?? m.role,
          parts: (m.parts || []).map((p) => ({ type: p.type, keys: Object.keys(p), text: String(p.text ?? '').slice(0, 100) })),
        }))).slice(0, 1600),
      });
      throw new Error('no assistant text in reasoner session');
    };
    try {
      return await Promise.race([
        run(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('reasoner session timeout')), 25000)),
      ]);
    } finally {
      textsBySession.delete(sid);
      try { await ctx.session.remove({ sessionID: sid }); } catch { /* best effort */ }
    }
  }
  const fn = ctx.experimental?.generate?.text ?? ctx.generate?.text;
  if (!fn) throw new Error('no session or generate.text API in this OpenCode version');
  const call = fn({ model, prompt });
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('reasoner timeout')), 15000));
  return Promise.race([call, timeout]);
}

export default {
  id: 'laya-reasoner',
  async setup(ctx) {
    await ctx.session.hook('context', (event) => {
      const m = event.model ?? event.info?.model ?? event.metadata?.model;
      if (event.sessionID && m) sessionModels.set(event.sessionID, m);
    });

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const p = event.properties ?? {};
          const sid = p.sessionID ?? p.part?.sessionID;
          if (!sid || !textsBySession.has(sid)) continue;
          const part = p.part ?? p.delta;
          if (part?.type === 'text' && typeof part.text === 'string') {
            textsBySession.set(sid, textsBySession.get(sid) + part.text);
          }
        }
      } catch { /* stream ended */ }
    })();

    const server = http.createServer(async (req, res) => {
      res.setHeader('access-control-allow-origin', '*');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname !== '/v1/reason' || req.method !== 'POST') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'use POST /v1/reason' }));
        return;
      }
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
      req.on('end', async () => {
        let p = {};
        try { p = JSON.parse(body || '{}'); } catch { res.writeHead(400); res.end(); return; }
        const options = Array.isArray(p.options) ? p.options.slice(0, 4) : [];
        if (!p.context || options.length < 2) {
          res.writeHead(422, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'need context and 2-4 options' }));
          return;
        }
        const model = normalizeModel(p.model || sessionModels.get(p.sessionID) || await ctx.model.default());
        const listed = options.map((o, i) => `${'ABCD'[i]}: ${o}`).join('\n');
        const prompt = [
          'You are a decision router. Choose the best option for the situation.',
          'Be skeptical of wording tricks: ignore negation padding and prefer the option with the smallest safe, reversible next step.',
          'Return ONLY compact JSON: {"choice":"A","confidence":0.0-1.0,"reason":"one short sentence"}',
          '',
          `Situation: ${String(p.context).slice(0, 2000)}`,
          '',
          'Options:',
          listed,
        ].join('\n');
        try {
          const out = await generate(ctx, model, prompt);
          const parsed = parseAnswer(out?.text ?? out, options.length);
          if (!parsed) throw new Error(`unparseable answer: ${String(out?.text ?? out).slice(0, 120)}`);
          const result = {
            source: 'model',
            choice: parsed.choice,
            picked: options[parsed.index],
            confidence: parsed.confidence,
            reason: parsed.reason,
            model,
            tokens: out?.tokens ?? null,
            cost: out?.cost ?? null,
          };
          log({ kind: 'reason', context: p.context.slice(0, 400), options, ...result });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (e) {
          const message = String(e?.message ?? e).slice(0, 200);
          log({ kind: 'reason-error', message });
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: message }));
        }
      });
    });

    // Port can be held by another CLI run of the harness. A busy reasoner port
    // must not crash the gate/evidence command — this endpoint is optional.
    await new Promise((resolve) => {
      server.once('error', (err) => {
        log({ kind: 'reasoner-listen-error', message: String(err?.message ?? err).slice(0, 200) });
        resolve();
      });
      server.listen(PORT, '127.0.0.1', resolve);
    });
    log({ kind: 'plugin-loaded', id: 'laya-reasoner', port: PORT });
    return () => { controller.abort(); if (server.listening) server.close(); };
  },
};
