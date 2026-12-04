// payload-shape.mjs — single source of truth for Cline hook stdin shapes.
// Cline's file hooks emit several schemas across versions. Every caller uses
// these pickers so a tool name is never "unknown".
//
// Confirmed live shape (2026-11-24, cline 3.1x):
//   {
//     hookName, iteration, taskId, sessionContext: { rootSessionId },
//     tool_call: { id, name, input: { ...args } },
//     preToolUse: { toolName, parameters },
//     toolResult / toolOutput / result
//   }

export function pickToolName(p) {
  if (!p || typeof p !== 'object') return 'unknown';
  const candidates = [
    p.tool_call?.name, p.tool_call?.toolName, p.tool_call?.tool,
    p.preToolUse?.toolName, p.tool?.name, p.tool?.toolName,
    p.toolName, p.tool_name, p.name, p.tool,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() && c !== 'unknown') return c.trim();
  }
  return 'unknown';
}

export function pickToolInput(p) {
  if (!p || typeof p !== 'object') return '';
  const candidates = [
    p.tool_call?.input, p.preToolUse?.parameters, p.preToolUse?.toolInput,
    p.tool?.input, p.toolInput, p.tool_input, p.parameters, p.args, p.input,
  ];
  for (const v of candidates) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') {
      try {
        const parsed = JSON.parse(v);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch { return v; }
      return v;
    }
    if (typeof v === 'object') return v;
  }
  return '';
}

export function pickSessionId(p) {
  if (!p || typeof p !== 'object') return '';
  return p.sessionContext?.rootSessionId
    || p.sessionContext?.sessionId
    || p.tool_call?.sessionId
    || p.session_id
    || p.sessionId
    || p.sessionID
    || '';
}

export function pickToolOutput(p) {
  if (!p || typeof p !== 'object') return '';
  const v = p.toolResult?.output ?? p.toolOutput ?? p.result ?? p.output ?? p.response ?? '';
  return typeof v === 'string' ? v : JSON.stringify(v ?? '');
}

export function pickSuccess(p) {
  if (!p || typeof p !== 'object') return true;
  if (p.error) return false;
  if (p.toolResult?.success === false) return false;
  if (p.success === false) return false;
  const out = pickToolOutput(p).toLowerCase();
  return !(out.includes('"success":false') || /^\s*(error|failed)\b/.test(out));
}

// First plausible file path hint from a tool input, for decision options.
export function pickFileHint(input) {
  const obj = (input && typeof input === 'object') ? input : {};
  const direct = obj.path || obj.file_path || obj.file || obj.filename || obj.filePath || '';
  if (typeof direct === 'string' && direct) return direct;
  const s = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  const m1 = s.match(/["']?(?:path|file|file_path|filename|filePath)["']?\s*:\s*["']([^"']+)["']/i);
  if (m1) return m1[2];
  const m2 = s.match(/["']?commands["']?\s*:\s*\[\s*["']([^"']{0,120})/);
  if (m2) return m2[1];
  const m3 = s.match(/["']?pattern["']?\s*:\s*["']([^"']+)["']/i);
  if (m3) return m3[1];
  const m4 = s.match(/["']?query["']?\s*:\s*["']([^"']{0,120})["']/i);
  if (m4) return m4[1];
  return '';
}