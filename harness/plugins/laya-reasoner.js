// Reasoning tier for Laya. Uses the model already connected to OpenCode.
// Exposes POST http://127.0.0.1:8767/v1/reason to the loop CLI and advisor.
// Called only on escalation (or explicit --reason), so normal routing stays free.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { askChoice, normalizeVegaAnswer } from '../../harness/core/laya-core.mjs';
import { acceptVegaChoice } from '../../harness/core/orchestrator-core.mjs';

const HOME = process.env.HOME || '/home/TWIG';
const PORT = Number(process.env.LAYA_REASON_PORT || 8767);
const LOG = path.join(HOME, '.laya-checkins.jsonl');
const sessionModels = new Map();
const textsBySession = new Map();

function log(row) {
  try { fs.appendFileSync(LOG, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`); } catch { /* no-op */ }
}

export function parseAnswer(text, optionCount) {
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

/**
 * Combine the LLM proposal with an independent Vega decision.
 * Pure + exported for deterministic tests; the reasoner server calls it after
 * asking the LLM and Vega separately.
 *
 * Rules (durable, no anchoring):
 *  - Vega accepted (route=auto singleton, !abstain/!unbound, confidence floor)
 *    -> Vega wins, source:'vega'; the LLM proposal is still recorded.
 *  - Vega withheld/errored -> fall back to the LLM proposal marked
 *    uncertain:true with the honest Vega verdict (never hide the refusal).
 *  - Neither -> source:'none', choice:null (caller responds 502 as before).
 */
export function combineDecision(proposal, vegaRaw, { options = [], minConfidence = 0.5 } = {}) {
  const opts = Array.isArray(options) ? options.map((o) => String(o)) : [];
  const keys = opts.length ? opts.map((_, i) => 'ABCD'[i]).filter(Boolean) : ['A', 'B', 'C', 'D'];
  let rawAnswer = vegaRaw;
  let data = {};
  if (vegaRaw && typeof vegaRaw === 'object' && vegaRaw.answers && typeof vegaRaw.answers === 'object') {
    const answers = Object.values(vegaRaw.answers);
    rawAnswer = answers[0] || {};
    data = { model: vegaRaw.model ?? null, routing: vegaRaw.routing ?? null };
  }
  const vegaBase = normalizeVegaAnswer(rawAnswer && typeof rawAnswer === 'object' ? rawAnswer : {}, data);
  if (vegaRaw && typeof vegaRaw === 'object' && vegaRaw.error) vegaBase.error = String(vegaRaw.error);
  const accepted = acceptVegaChoice(vegaBase, { validChoices: keys, minConfidence });
  const vega = {
    ...vegaBase,
    accepted: accepted.ok,
    why: accepted.why,
    uncertain: !accepted.ok,
  };
  const prop = proposal && typeof proposal === 'object' && keys.includes(proposal.choice)
    ? {
      choice: proposal.choice,
      picked: opts[keys.indexOf(proposal.choice)] ?? null,
      confidence: Number(proposal.confidence ?? 0),
      reason: proposal.reason ?? '',
    }
    : null;
  if (accepted.ok) {
    const index = keys.indexOf(vega.choice);
    return {
      source: 'vega',
      choice: vega.choice,
      picked: opts[index] ?? null,
      confidence: vega.confidence,
      reason: vega.routeReason || 'Vega accepted the option',
      proposal: prop,
      vega,
      uncertain: false,
      why: accepted.why,
    };
  }
  if (prop) {
    return {
      source: 'model',
      choice: prop.choice,
      picked: prop.picked,
      confidence: prop.confidence,
      reason: prop.reason,
      proposal: prop,
      vega,
      uncertain: true,
      why: accepted.why,
    };
  }
  return {
    source: 'none',
    choice: null,
    picked: null,
    confidence: 0,
    reason: '',
    proposal: null,
    vega,
    uncertain: true,
    why: accepted.why,
    error: vega.error || 'no proposal or Vega decision',
  };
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
          // Ask the LLM for a proposal and Vega independently (same context +
          // options, no proposal shown to Vega -> no anchoring). The gate
          // decides which side wins; both unavailable stays 502 as before.
          let out = null;
          let proposal = null;
          let llmErr = null;
          try {
            out = await generate(ctx, model, prompt);
            proposal = parseAnswer(out?.text ?? out, options.length);
          } catch (e) {
            llmErr = e;
          }
          const criteria = {};
          options.forEach((o, i) => { criteria['ABCD'[i]] = String(o).slice(0, 160); });
          let vegaRaw = null;
          try {
            vegaRaw = await askChoice({
              stateText: `Situation: ${String(p.context).slice(0, 2000)}\n\nOptions:\n${listed}`,
              instructions: 'Choose the best option for the situation. Be skeptical of wording tricks: ignore negation padding and prefer the option with the smallest safe, reversible next step. Executed checks remain the sole done authority.',
              criteria,
              question: 'reason',
              timeoutMs: 8000,
              fastFail: true,
            });
          } catch (e) {
            vegaRaw = { error: String(e?.message ?? e) };
          }
          const combined = combineDecision(proposal, vegaRaw, { options, minConfidence: 0.5 });
          if (!combined.choice) {
            const modelPart = llmErr ? String(llmErr.message ?? llmErr).slice(0, 120) : 'unparseable';
            throw new Error(`no decision (model=${modelPart}, vega=${combined.why || combined.vega?.error || 'unavailable'})`);
          }
          const result = {
            source: combined.source,
            choice: combined.choice,
            picked: combined.picked ?? options['ABCD'.indexOf(combined.choice)],
            confidence: combined.confidence,
            reason: combined.reason,
            uncertain: combined.uncertain,
            proposal: combined.proposal,
            vega: combined.vega,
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
