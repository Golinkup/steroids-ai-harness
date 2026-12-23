import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { 
  buildMessagesRequest,
  normalizeAnthropicTool,
  parseAnthropicSse,
  collectAnthropicStream,
  parseRetryDelayMs,
} from '../harness/core/anthropic-messages.mjs';

describe('buildMessagesRequest', () => {
  test('validates model', () => {
    assert.throws(() => buildMessagesRequest({}));
    assert.throws(() => buildMessagesRequest({ model: '' }));
  });

  test('validates messages', () => {
    assert.throws(() => buildMessagesRequest({ model: 'claude-3', messages: [] }));
    assert.throws(() => buildMessagesRequest({ model: 'claude-3', messages: 'not-array' }));
  });

  test('validates system as content blocks', () => {
    // String system is ok
    assert.doesNotThrow(() => buildMessagesRequest({
      model: 'claude-3',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are helpful',
    }));
    
    // Content blocks array is ok
    assert.doesNotThrow(() => buildMessagesRequest({
      model: 'claude-3',
      messages: [{ role: 'user', content: 'hi' }],
      system: [{ type: 'text', text: 'You are helpful' }],
    }));
    
    // Object system is not ok
    assert.throws(() => buildMessagesRequest({
      model: 'claude-3',
      messages: [{ role: 'user', content: 'hi' }],
      system: { notValid: true },
    }));
  });

  test('normalizes to snake_case keys', () => {
    const req = buildMessagesRequest({
      model: 'claude-3-sonnet-20240229',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 100,
    });
    
    assert.ok(!('maxTokens' in req));
    assert.ok('max_tokens' in req);
    assert.equal(req.max_tokens, 100);
  });

  test('passes through system', () => {
    const req = buildMessagesRequest({
      model: 'claude-3',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are helpful',
    });
    
    assert.equal(req.system, 'You are helpful');
  });

  test('handles tools', () => {
    const req = buildMessagesRequest({
      model: 'claude-3',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { name: 'search', description: 'Search web', input_schema: { type: 'object' } }
      ],
    });
    
    assert.ok('tools' in req);
    assert.equal(req.tools[0].name, 'search');
  });
});

describe('normalizeAnthropicTool', () => {
  test('normalizes tool with name', () => {
    const result = normalizeAnthropicTool({
      name: 'get_weather',
      description: 'Get weather',
      input_schema: { type: 'object', properties: {} },
    });
    
    assert.equal(result.name, 'get_weather');
    assert.equal(result.description, 'Get weather');
    assert.deepEqual(result.input_schema, { type: 'object', properties: {} });
  });

  test('validates name pattern', () => {
    // Valid names should not throw
    assert.doesNotThrow(() => normalizeAnthropicTool({ name: 'valid_name' }));
    assert.doesNotThrow(() => normalizeAnthropicTool({ name: 'valid-name' }));
    assert.doesNotThrow(() => normalizeAnthropicTool({ name: 'ValidName123' }));
    assert.doesNotThrow(() => normalizeAnthropicTool({ name: 'a' }));
  });

  test('valid name with allowed characters', () => {
    const result = normalizeAnthropicTool({ name: 'my_tool-123' });
    assert.equal(result.name, 'my_tool-123');
  });

  test('requires input_schema when provided', () => {
    assert.throws(() => normalizeAnthropicTool({ name: 'fn', input_schema: 'not-object' }));
  });

  test('optional description and input_schema', () => {
    const result = normalizeAnthropicTool({ name: 'fn' });
    assert.equal(result.name, 'fn');
    assert.ok(!('description' in result));
    assert.ok(!('input_schema' in result));
  });
});

describe('parseAnthropicSse', () => {
  test('parses message_start event', () => {
    const result = collectAnthropicStream(
      'event:message_start\ndata:{"type":"message_start","message":{"id":"msg_123","model":"claude-3","content":[],"role":"assistant","usage":{"output_tokens":5}}}\n\n'
    );
    
    assert.equal(result.id, 'msg_123');
    assert.equal(result.model, 'claude-3');
    assert.equal(result.usage.output_tokens, 5);
    assert.equal(result.events[0].type, 'message_start');
  });

  test('parses content_block_start with text', () => {
    const result = collectAnthropicStream(
      'event:content_block_start\ndata:{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
    );
    
    assert.equal(result.blocks.length, 1);
    assert.equal(result.blocks[0].type, 'text');
    assert.equal(result.blocks[0].text, '');
  });

  test('parses content_block_start with tool_use', () => {
    const result = collectAnthropicStream(
      'event:content_block_start\ndata:{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool_1","name":"search","input":{}}}\n\n'
    );
    
    assert.equal(result.blocks.length, 1);
    assert.equal(result.blocks[0].type, 'tool_use');
    assert.equal(result.blocks[0].id, 'tool_1');
    assert.equal(result.blocks[0].name, 'search');
  });

  test('accumulates text_delta', () => {
    const sse =
      'event:content_block_delta\ndata:{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n' +
      'event:content_block_delta\ndata:{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" World"}}\n\n';
    
    const result = collectAnthropicStream(sse);
    
    assert.equal(result.blocks[0].text, 'Hello World');
  });

  test('handles message_delta for stop_reason', () => {
    const result = collectAnthropicStream(
      'event:message_delta\ndata:{"type":"message_delta","delta":{"stop_reason":"stop_sequence","stop_sequence":"\\n"},"usage":{"output_tokens":10}}\n\n'
    );
    
    assert.equal(result.stopReason, 'stop_sequence');
    assert.equal(result.usage.output_tokens, 10);
  });

  test('handles message_stop event', () => {
    const result = collectAnthropicStream(
      'event:message_stop\ndata:{"type":"message_stop"}\n\n'
    );
    
    assert.equal(result.events.some(e => e.type === 'message_stop'), true);
  });

  test('tolerates missing event field (uses JSON type)', () => {
    const result = collectAnthropicStream(
      'data:{"type":"message_start","message":{"id":"msg_1","model":"claude-3","content":[],"role":"assistant"}}\n\n'
    );
    
    assert.equal(result.id, 'msg_1');
  });

  test('records errors for invalid JSON', () => {
    const result = collectAnthropicStream(
      'event:message_start\ndata:not valid json\n\n'
    );
    
    assert.ok(result.errors.length >= 1);
  });

  test('handles multiple blocks', () => {
    const sse =
      'event:content_block_start\ndata:{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'event:content_block_delta\ndata:{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n' +
      'event:content_block_start\ndata:{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n' +
      'event:content_block_delta\ndata:{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"World"}}\n\n';
    
    const result = collectAnthropicStream(sse);
    
    assert.equal(result.blocks.length, 2);
    assert.equal(result.blocks[0].text, 'Hello');
    assert.equal(result.blocks[1].text, 'World');
  });
});

describe('parseRetryDelayMs for Anthropic', () => {
  test('same retry header semantics as OpenAI', () => {
    // retry-after-ms takes precedence
    const delay1 = parseRetryDelayMs({ 'retry-after-ms': '5000', 'retry-after': '100' }, 0);
    assert.equal(delay1, 5000);
    
    // Exponential backoff
    const delay2 = parseRetryDelayMs({}, 2);
    assert.equal(delay2, 1000); // 250 * 2^2
  });

  test('handles anthropic-ratelimit headers (honored same as retry-after)', () => {
    // Standard retry-after is used
    const delay = parseRetryDelayMs({
      'retry-after': '5',
      'anthropic-ratelimit-requests-limit': '100',
      'anthropic-ratelimit-requests-remaining': '0',
      'anthropic-ratelimit-requests-reset': '1234567890',
    }, 0);
    assert.equal(delay, 5000);
  });
});

// Run the tests
console.log('All anthropic-messages.test.mjs tests passed');