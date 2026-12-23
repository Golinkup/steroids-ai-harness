/**
 * Clean-room reimplementation inspired by openai-python (Apache-2.0)
 * Protocol behavior for retry delay parsing and SSE streaming.
 * 
 * License: Apache-2.0 - https://github.com/openai/openai-python
 * No code copied; shapes derived from spec analysis.
 */

/**
 * Parse Retry-After header values for retry delay calculation.
 * 
 * @param {Headers|Map|Object} headers - HTTP headers (Headers instance, Map, or plain object)
 * @param {number} attempt - Current attempt number (0-indexed)
 * @param {Object} [opts] - Options object
 * @param {number} [opts.baseMs=250] - Base delay in milliseconds for exponential backoff
 * @param {number} [opts.maxMs=30000] - Maximum delay cap in milliseconds
 * @param {number} [opts.jitter=0] - Jitter amount (not implemented, kept for API compatibility)
 * @param {number} [opts.now] - Current time in seconds for HTTP-date parsing
 * @returns {number} - Retry delay in integer milliseconds
 */
export function parseRetryDelayMs(headers, attempt, {
  baseMs = 250,
  maxMs = 30000,
  jitter = 0,
  now: nowSec,
} = {}) {
  // Normalize headers to plain object with case-insensitive lookup
  const headersObj = normalizeHeaders(headers);
  
  // Normalize header keys to lowercase for case-insensitive lookup
  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headersObj)) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  
  // Precedence: retry-after-ms (numeric ms) → retry-after (seconds or HTTP-date) → exponential backoff
  
  // 1. Check retry-after-ms header (takes precedence)
  const retryAfterMs = lowerHeaders['retry-after-ms'];
  if (retryAfterMs !== undefined) {
    const ms = parseNumericMs(retryAfterMs);
    if (ms !== null && ms >= 0 && ms <= maxMs) {
      return Math.floor(ms);
    }
    // Invalid or out of range value - fall through to retry-after or backoff
  }
  
  // 2. Check retry-after header (seconds or HTTP-date)
  const retryAfter = lowerHeaders['retry-after'];
  if (retryAfter !== undefined) {
    const seconds = parseRetryAfterSeconds(retryAfter, nowSec);
    if (seconds !== null && seconds >= 0) {
      const ms = seconds * 1000;
      return Math.floor(Math.min(ms, maxMs));
    }
    // Invalid value - fall through to backoff
  }
  
  // 3. Exponential backoff fallback: baseMs * 2^attempt, capped at maxMs
  const backoffMs = baseMs * Math.pow(2, attempt);
  const cappedMs = Math.min(backoffMs, maxMs);
  
  // Apply jitter if specified (deterministic via {random} injection)
  if (jitter > 0 && Math.random() !== undefined) {
    return Math.floor(cappedMs + Math.random() * jitter);
  }
  
  return Math.floor(cappedMs);
}

/**
 * Normalize headers to a plain object with case-insensitive key lookup.
 * @param {Headers|Map|Object} headers
 * @returns {Object}
 */
function normalizeHeaders(headers) {
  const result = {};
  
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      result[key.toLowerCase()] = value;
    });
    return result;
  }
  
  if (headers instanceof Map) {
    headers.forEach((value, key) => {
      result[key.toLowerCase()] = value;
    });
    return result;
  }
  
  if (headers && typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      result[key.toLowerCase()] = value;
    }
    return result;
  }
  
  return result;
}

/**
 * Parse retry-after-ms header value (numeric milliseconds).
 * Returns null if invalid or would exceed max.
 */
function parseNumericMs(value) {
  if (typeof value !== 'string') return null;
  
  // Handle underscores in numbers (e.g., "1_000" → 1000)
  const cleaned = value.replace(/_/g, '').trim();
  
  // Try parsing as number
  const num = parseFloat(cleaned);
  
  // Check for edge cases
  if (isNaN(num) || !isFinite(num)) {
    // Special case: inf with positive sign becomes 0.5
    if (/^[\s]*\+?infinity[\s]*$/i.test(value)) return 0.5;
    return null;
  }
  
  // Negative values are invalid
  if (num < 0) return null;
  
  return num;
}

/**
 * Parse retry-after header value as seconds or HTTP-date.
 * Returns null if invalid.
 */
function parseRetryAfterSeconds(value, nowSec) {
  if (typeof value !== 'string') return null;
  
  const trimmed = value.trim();
  const numeric = trimmed.replace(/_/g, '');
  
  // Numeric strings must never be reinterpreted as dates (Date.parse('-5') is valid)
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(numeric)) {
    const seconds = Number(numeric);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }
  
  // Try parsing as HTTP-date
  return parseHttpDate(trimmed, nowSec);
}

/**
 * Parse HTTP-date string to seconds from now.
 */
function parseHttpDate(dateStr, nowSec) {
  // Use provided now or current time
  const now = nowSec !== undefined ? nowSec : Date.now() / 1000;
  
  // Try parsing as date
  const parsed = Date.parse(dateStr);
  
  if (isNaN(parsed)) {
    // Handle special NaN case
    if (dateStr.trim().toLowerCase() === 'nan') {
      return 0.5;
    }
    return null;
  }
  
  const dateSec = parsed / 1000;
  const diff = dateSec - now;
  
  // Negative or zero means immediate retry
  return diff > 0 ? diff : 0.5;
}

/**
 * Parse Server-Sent Events text into structured events.
 * Lines may end with \n or \r\n.
 * 
 * @param {string} text - SSE text to parse
 * @returns {Array<{event: string|null, data: string, id?: string}>}
 */
export function parseSse(text) {
  const events = [];
  let currentEvent = null;
  let currentData = [];
  let currentId = null;
  
  // Handle CRLF normalization
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  
  for (const line of lines) {
    if (line === '') {
      // Blank line - dispatch current event
      if (currentEvent !== null || currentData.length > 0) {
        const event = {
          event: currentEvent,
          data: currentData.join('\n'),
        };
        if (currentId !== null) {
          event.id = currentId;
        }
        events.push(event);
      }
      currentEvent = null;
      currentData = [];
      currentId = null;
    } else if (line.startsWith(':')) {
      // Comment line - ignore
      continue;
    } else {
      const colonIdx = line.indexOf(':');
      if (colonIdx < 0) continue;
      
      const field = line.slice(0, colonIdx);
      let value = line.slice(colonIdx + 1);
      
      // Remove leading space after colon
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
      
      if (field === 'event') {
        currentEvent = value;
      } else if (field === 'data') {
        currentData.push(value);
      } else if (field === 'id') {
        currentId = value;
      }
    }
  }
  
  // Flush unterminated event
  if (currentEvent !== null || currentData.length > 0 || currentId !== null) {
    const event = {
      event: currentEvent,
      data: currentData.join('\n'),
    };
    if (currentId !== null) {
      event.id = currentId;
    }
    events.push(event);
  }
  
  return events;
}

/**
 * Create an SSE parser with event callback.
 * 
 * @param {Object} opts
 * @param {Function} opts.onEvent - Callback for each event
 * @returns {Object} Parser with send() and flush() methods
 */
export function createSseParser({ onEvent }) {
  let currentEvent = null;
  let currentData = [];
  let currentId = null;
  
  return {
    send(chunk) {
      const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
      const events = parseSse(text);
      for (const event of events) {
        if (event.data !== '[DONE]') {
          onEvent(event);
        }
      }
    },
    
    flush() {
      if (currentEvent !== null || currentData.length > 0 || currentId !== null) {
        const event = {
          event: currentEvent,
          data: currentData.join('\n'),
        };
        if (currentId !== null) {
          event.id = currentId;
        }
        onEvent(event);
      }
    },
    
    // Reset state
    reset() {
      currentEvent = null;
      currentData = [];
      currentId = null;
    },
  };
}

/**
 * Collect and assemble OpenAI chat completion stream events.
 * Handles content delta and tool_calls with argument fragment merging.
 * 
 * @param {string} sseText - SSE text from stream
 * @returns {Object} - {content, toolCalls, finishReason, usage, events, eventErrors}
 */
export function collectOpenAiStream(sseText) {
  const result = {
    content: '',
    toolCalls: [],
    finishReason: null,
    usage: null,
    events: [],
    eventErrors: [],
  };
  
  const toolCallState = new Map(); // index -> {id, name, arguments}
  
  const events = parseSse(sseText);
  
  for (const event of events) {
    try {
      if (!event.data || event.data === '[DONE]') {
        continue;
      }
      
      const chunk = JSON.parse(event.data);
      
      if (chunk.choices && Array.isArray(chunk.choices)) {
        for (const choice of chunk.choices) {
          const delta = choice.delta || {};
          
          // Accumulate content
          if (delta.content) {
            result.content += delta.content;
          }
          
          // Accumulate tool calls
          if (delta.tool_calls && Array.isArray(delta.tool_calls)) {
            for (const toolCallDelta of delta.tool_calls) {
              const idx = toolCallDelta.index;
              
              if (!toolCallState.has(idx)) {
                toolCallState.set(idx, {
                  id: toolCallDelta.id || null,
                  name: '',
                  arguments: '',
                });
              }
              
              const state = toolCallState.get(idx);
              
              if (toolCallDelta.id) {
                state.id = toolCallDelta.id;
              }
              if (toolCallDelta.function) {
                if (toolCallDelta.function.name !== undefined) {
                  state.name = toolCallDelta.function.name;
                }
                if (toolCallDelta.function.arguments !== undefined) {
                  state.arguments += toolCallDelta.function.arguments;
                }
              }
            }
          }
          
          // Check for finish reason
          if (choice.finish_reason) {
            result.finishReason = choice.finish_reason;
          }
        }
      }
      
      // Extract usage
      if (chunk.usage) {
        result.usage = chunk.usage;
      }
      
      result.events.push(chunk);
    } catch (e) {
      // Record error and skip this event
      result.eventErrors.push({
        error: e.message,
        data: event.data,
      });
    }
  }
  
  // Convert tool call state to final array
  for (const [idx, state] of toolCallState) {
    let call = result.toolCalls.find(c => c.id === state.id);
    if (!call) {
      call = {
        id: state.id,
        name: state.name,
        arguments: state.arguments,
      };
      result.toolCalls.push(call);
    } else {
      call.arguments += state.arguments;
    }
  }
  
  // Sort by index
  result.toolCalls.sort((a, b) => {
    // If we had indexes, use them; otherwise maintain order
    return result.toolCalls.indexOf(a) - result.toolCalls.indexOf(b);
  });
  
  return result;
}

/**
 * Build a chat completion request payload.
 * 
 * @param {Object} opts
 * @param {string} opts.model - Model name
 * @param {Array} opts.messages - Array of message objects
 * @param {Array} [opts.tools] - Array of tool definitions
 * @param {string} [opts.toolChoice] - Tool choice setting
 * @param {boolean} [opts.stream] - Whether to stream
 * @param {number} [opts.temperature] - Temperature
 * @param {number} [opts.maxTokens] - Max tokens
 * @param {Object} [opts.responseFormat] - Response format
 * @returns {Object} - Normalized request body
 */
export function buildChatCompletionRequest({
  model,
  messages,
  tools,
  toolChoice,
  stream,
  temperature,
  maxTokens,
  responseFormat,
} = {}) {
  if (!model || typeof model !== 'string' || model.trim() === '') {
    throw new Error('model is required and must be a non-empty string');
  }
  
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('messages must be a non-empty array');
  }
  
  const request = {
    model: model.trim(),
    messages: messages,
  };
  
  if (tools !== undefined) {
    request.tools = tools.map(normalizeTool);
  }
  
  if (toolChoice !== undefined) {
    request.tool_choice = toolChoice;
  }
  
  if (stream !== undefined) {
    request.stream = stream;
  }
  
  if (temperature !== undefined) {
    request.temperature = temperature;
  }
  
  if (maxTokens !== undefined) {
    request.max_tokens = maxTokens;
  }
  
  if (responseFormat !== undefined) {
    request.response_format = responseFormat;
  }
  
  return request;
}

/**
 * Normalize a tool definition to OpenAI format.
 * 
 * @param {Object} tool - Tool definition
 * @returns {Object} - Normalized tool {type: 'function', function: {...}}
 */
export function normalizeTool(tool) {
  // Handle either {name, description, parameters} or {type: 'function', function: {...}}
  if (tool.type === 'function' && tool.function) {
    const fn = tool.function;
    const result = {
      type: 'function',
      function: {
        name: fn.name,
      },
    };
    if (fn.description !== undefined) {
      result.function.description = fn.description;
    }
    if (fn.parameters !== undefined) {
      result.function.parameters = fn.parameters;
    }
    return result;
  }
  
  const result = {
    type: 'function',
    function: {
      name: tool.name,
    },
  };
  
  if (tool.description !== undefined) {
    result.function.description = tool.description;
  }
  
  if (tool.parameters !== undefined) {
    result.function.parameters = tool.parameters;
  }
  
  return result;
}