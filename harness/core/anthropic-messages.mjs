/**
 * Clean-room reimplementation inspired by anthropic-sdk-python (Apache-2.0)
 * Protocol behavior for retry delay parsing and SSE streaming.
 * 
 * License: Apache-2.0 - https://github.com/anthropics/anthropic-sdk-python
 * No code copied; shapes derived from spec analysis.
 */

import { parseSse, parseRetryDelayMs } from './openai-client.mjs';

// Same retry parsing applies for Anthropic (uses same headers)

/**
 * Build a messages request payload for Anthropic API.
 * 
 * @param {Object} opts
 * @param {string} opts.model - Model name
 * @param {Array} opts.messages - Array of message objects
 * @param {string} [opts.system] - System prompt (string or content blocks)
 * @param {number} [opts.maxTokens] - Max tokens
 * @param {Array} [opts.tools] - Array of tool definitions
 * @param {string} [opts.toolChoice] - Tool choice setting
 * @param {boolean} [opts.stream] - Whether to stream
 * @param {number} [opts.temperature] - Temperature
 * @returns {Object} - Normalized request body with snake_case keys
 */
export function buildMessagesRequest({
  model,
  messages,
  system,
  maxTokens,
  tools,
  toolChoice,
  stream,
  temperature,
} = {}) {
  if (!model || typeof model !== 'string' || model.trim() === '') {
    throw new Error('model is required and must be a non-empty string');
  }
  
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('messages must be a non-empty array');
  }
  
  // Validate system if provided as content blocks
  if (system !== undefined && system !== null) {
    if (typeof system === 'object' && !Array.isArray(system)) {
      throw new Error('system must be a string or content blocks array');
    }
  }
  
  const request = {
    model: model.trim(),
    messages: messages,
  };
  
  if (system !== undefined && system !== null) {
    request.system = system;
  }
  
  if (maxTokens !== undefined) {
    request.max_tokens = maxTokens;
  }
  
  if (tools !== undefined) {
    request.tools = tools.map(normalizeAnthropicTool);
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
  
  return request;
}

/**
 * Normalize a tool definition to Anthropic format.
 * 
 * @param {Object} tool - Tool definition with {name, description, input_schema}
 * @returns {Object} - Normalized tool
 */
export function normalizeAnthropicTool(tool) {
  const result = {
    name: tool.name,
  };
  
  // Validate name regex: ^[a-zA-Z0-9_-]{1,64}$
  const nameRegex = /^[a-zA-Z0-9_-]{1,64}$/;
  if (!nameRegex.test(tool.name)) {
    throw new Error(`tool name "${tool.name}" must match ^[a-zA-Z0-9_-]{1,64}$`);
  }
  
  if (tool.description !== undefined) {
    result.description = tool.description;
  }
  
  if (tool.input_schema !== undefined) {
    if (typeof tool.input_schema !== 'object' || tool.input_schema === null) {
      throw new Error('input_schema must be an object');
    }
    result.input_schema = tool.input_schema;
  }
  
  return result;
}

/**
 * Parse Anthropic SSE events from text.
 * Handles: message_start, content_block_start, content_block_delta, 
 * content_block_stop, message_delta, message_stop, ping, error
 * 
 * @param {string} sseText - SSE text to parse
 * @returns {Object} - Assembles {id, model, blocks, stopReason, usage, events, errors}
 */
export function parseAnthropicSse(sseText) {
  const result = {
    id: null,
    model: null,
    blocks: [],
    stopReason: null,
    usage: null,
    events: [],
    errors: [],
  };
  
  let currentBlocks = new Map(); // index -> block data
  let currentMessageId = null;
  let currentModel = null;
  
  const events = parseSse(sseText);
  
  for (const event of events) {
    try {
      if (!event.data || event.data === '[DONE]') {
        continue;
      }
      
      const eventType = event.event || JSON.parse(event.data).type;
      const data = event.event ? JSON.parse(event.data) : { type: event.event, ...JSON.parse(event.data) };
      
      if (eventType === 'message_start') {
        if (data.message) {
          currentMessageId = data.message.id;
          result.id = data.message.id;
          result.model = data.message.model;
          result.usage = data.message.usage || null;
        }
        result.events.push({ type: 'message_start' });
      }
      else if (eventType === 'content_block_start') {
        const idx = data.index;
        let block = null;
        
        if (data.content_block) {
          block = data.content_block;
          currentBlocks.set(idx, block);
        } else {
          block = { type: 'text', text: '' };
          currentBlocks.set(idx, block);
        }
        
        result.events.push({
          type: 'content_block_start',
          index: idx,
          content_block: block,
        });
      }
      else if (eventType === 'content_block_delta') {
        const idx = data.index;
        const delta = data.delta;
        
        if (delta.text !== undefined) {
          const block = currentBlocks.get(idx) || { type: 'text', text: '' };
          if (block.type === 'text') {
            block.text += delta.text;
            currentBlocks.set(idx, block);
          }
        }
        else if (delta.input_json_delta !== undefined) {
          let block = currentBlocks.get(idx) || {
            type: 'tool_use',
            id: '',
            name: '',
            input: {},
          };
          
          if (block.type !== 'tool_use') {
            block = { type: 'tool_use', id: '', name: '', input: {} };
          }
          
          // Parse and merge partial JSON
          const partialJson = delta.partial_json || '';
          try {
            const parsed = JSON.parse(partialJson);
            if (typeof parsed === 'object' && parsed !== null) {
              block.input = { ...block.input, ...parsed };
            }
          } catch (parseErr) {
            // Keep partial JSON as string if not valid yet
            if (!block.input || typeof block.input !== 'object') {
              block.input = {};
            }
          }
          block.partialJson = partialJson;
          
          currentBlocks.set(idx, block);
        }
        else if (delta.thinking_delta !== undefined) {
          const block = currentBlocks.get(idx) || { type: 'thinking', thinking: '' };
          if (block.type === 'thinking') {
            block.thinking += delta.thinking_delta;
            currentBlocks.set(idx, block);
          }
        }
        
        result.events.push({
          type: 'content_block_delta',
          index: idx,
          delta: delta,
        });
      }
      else if (eventType === 'content_block_stop') {
        const idx = data.index;
        const stoppedBlock = currentBlocks.get(idx);
        
        result.events.push({
          type: 'content_block_stop',
          index: idx,
          content_block: stoppedBlock,
        });
      }
      else if (eventType === 'message_delta') {
        if (data.delta) {
          if (data.delta.stop_reason) {
            result.stopReason = data.delta.stop_reason;
          }
        }
        if (data.usage) {
          result.usage = data.usage;
        }
        
        result.events.push({
          type: 'message_delta',
          delta: data.delta,
          usage: data.usage,
        });
      }
      else if (eventType === 'message_stop') {
        result.events.push({ type: 'message_stop' });
      }
      else if (eventType === 'ping') {
        result.events.push({ type: 'ping' });
      }
      else if (eventType === 'error') {
        result.errors.push(data);
        result.events.push({ type: 'error', ...data });
      }
    } catch (e) {
      result.errors.push({
        error: e.message,
        data: event.data,
      });
    }
  }
  
  // Convert blocks map to array
  result.blocks = Array.from(currentBlocks.values());
  
  return result;
}

/**
 * Collect and assemble Anthropic message stream events.
 * Reassembles text blocks and tool_use blocks with input JSON delta merging.
 * 
 * @param {string} sseText - SSE text from stream
 * @returns {Object} - {id, model, blocks, stopReason, usage, events, errors}
 */
export function collectAnthropicStream(sseText) {
  const result = parseAnthropicSse(sseText);
  
  // Finalize blocks
  result.blocks = result.blocks.map(block => {
    if (block.type === 'tool_use') {
      // Merge partialJson into input if present
      if (block.partialJson !== undefined) {
        try {
          const parsed = JSON.parse(block.partialJson);
          if (typeof parsed === 'object' && parsed !== null) {
            if (!block.input) block.input = {};
            block.input = { ...block.input, ...parsed };
          } else {
            if (!block.input) block.input = {};
          }
        } catch (e) {
          if (!block.input) block.input = {};
        }
      }
      // Ensure input is an object
      if (!block.input) block.input = {};
      delete block.partialJson;
    }
    return block;
  });
  
  return result;
}

// Re-export parseRetryDelayMs for convenience
export { parseRetryDelayMs };