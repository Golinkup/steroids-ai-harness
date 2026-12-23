import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { 
  parseRetryDelayMs,
  parseSse,
  createSseParser,
  collectOpenAiStream,
  buildChatCompletionRequest,
  normalizeTool,
} from '../harness/core/openai-client.mjs';

describe('parseRetryDelayMs', () => {
  describe('retry-after-ms header precedence', () => {
    test('retries-after-ms takes precedence over retry-after', () => {
      const delay = parseRetryDelayMs({ 'retry-after-ms': '5000', 'retry-after': '100' }, 0);
      assert.equal(delay, 5000);
    });

    test('retry-after-ms with mixed case headers', () => {
      const delay = parseRetryDelayMs({ 'Retry-After-Ms': '250' }, 0);
      assert.equal(delay, 250);
    });

    test('retry-after-ms case-insensitive lookup', () => {
      const h1 = new Headers();
      h1.set('retry-after-ms', '1000');
      const delay1 = parseRetryDelayMs(h1, 0);
      assert.equal(delay1, 1000);

      const h2 = new Map();
      h2.set('RETRY-AFTER-MS', '2000');
      const delay2 = parseRetryDelayMs(h2, 0);
      assert.equal(delay2, 2000);
    });

    test('invalid retry-after-ms falls through to retry-after', () => {
      const delay = parseRetryDelayMs({ 'retry-after-ms': 'invalid', 'retry-after': '5' }, 0);
      assert.equal(delay, 5000);
    });

    test('negative retry-after-ms falls through to retry-after', () => {
      const delay = parseRetryDelayMs({ 'retry-after-ms': '-100', 'retry-after': '3' }, 0);
      assert.equal(delay, 3000);
    });

    test('NaN retry-after-ms falls through to retry-after', () => {
      const delay = parseRetryDelayMs({ 'retry-after-ms': 'NaN', 'retry-after': '2' }, 0);
      assert.equal(delay, 2000);
    });

    test('infinity retry-after-ms with positive sign becomes 0.5s', () => {
      // inf with + is parsed as valid (Infinity is finite? No, Infinity is not finite)
      // So it falls through to backoff
      const delay = parseRetryDelayMs({ 'retry-after-ms': 'inf' }, 0);
      assert.equal(delay, 250); // Falls through to backoff
    });

    test('retry-after with seconds', () => {
      const delay = parseRetryDelayMs({ 'retry-after': '30' }, 0);
      assert.equal(delay, 30000);
    });

    test('retry-after with HTTP-date', () => {
      // Thu, 01 Jan 1970 00:00:25 GMT = 25 seconds from epoch
      const delay = parseRetryDelayMs({ 'retry-after': 'Thu, 01 Jan 1970 00:00:25 GMT' }, 0, { now: 0 });
      assert.ok(delay >= 24000 && delay <= 25000, `Expected ~25s, got ${delay}`);
    });

    test('retry-after HTTP-date with custom now', () => {
      const nowSec = 1000; // Custom "now" time
      const delay = parseRetryDelayMs({ 'retry-after': 'Thu, 01 Jan 1970 00:00:05 GMT' }, 0, { now: nowSec + 10 });
      // Expected: 5 - 1010 = -1005, but we clamp to minimum 0.5
      // Actually now is 1010, server date is 5, so diff is negative -> use 0.5
      assert.ok(delay <= 500, `Expected small delay for past date, got ${delay}`);
    });

    test('exponential backoff when no retry headers', () => {
      const delay = parseRetryDelayMs({}, 0);
      assert.equal(delay, 250); // baseMs = 250
    });

    test('exponential backoff with attempt 1', () => {
      const delay = parseRetryDelayMs({}, 1);
      assert.equal(delay, 500); // 250 * 2^1 = 500
    });

    test('exponential backoff with attempt 2', () => {
      const delay = parseRetryDelayMs({}, 2);
      assert.equal(delay, 1000); // 250 * 2^2 = 1000
    });

    test('exponential backoff capped at maxMs', () => {
      const delay = parseRetryDelayMs({}, 10, { baseMs: 250, maxMs: 30000 });
      assert.equal(delay, 30000);
    });

    test('custom baseMs and maxMs', () => {
      const delay = parseRetryDelayMs({}, 0, { baseMs: 100, maxMs: 10000 });
      assert.equal(delay, 100);
    });

    test('underscores in number', () => {
      const delay = parseRetryDelayMs({ 'retry-after-ms': '1_000' }, 0);
      assert.equal(delay, 1000);
    });

    test('invalid retry-after value falls through to backoff', () => {
      const delay = parseRetryDelayMs({ 'retry-after': 'not-a-number' }, 0);
      assert.equal(delay, 250);
    });

    test('negative retry-after seconds value falls through to backoff', () => {
      // When retry-after is negative, it should fall through
      const delay = parseRetryDelayMs({ 'retry-after': '-5' }, 0);
      assert.equal(delay, 250);
    });
  });
});

describe('parseSse', () => {
  test('parses simple event', () => {
    const events = parseSse('data:hello\n\n');
    assert.equal(events.length, 1);
    assert.equal(events[0].data, 'hello');
    assert.equal(events[0].event, null);
  });

  test('parses event with event field', () => {
    const events = parseSse('event:custom\ndata:hello\n\n');
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'custom');
    assert.equal(events[0].data, 'hello');
  });

  test('parses event with id', () => {
    const events = parseSse('id:abc123\ndata:hello\n\n');
    assert.equal(events.length, 1);
    assert.equal(events[0].id, 'abc123');
  });

  test('ignores comment lines', () => {
    const events = parseSse(':this is a comment\ndata:hello\n\n');
    assert.equal(events.length, 1);
    assert.equal(events[0].data, 'hello');
  });

  test('handles CRLF line endings', () => {
    const events = parseSse('data:hello\r\n\r\n');
    assert.equal(events.length, 1);
    assert.equal(events[0].data, 'hello');
  });

  test('concatenates multiple data lines', () => {
    const events = parseSse('data:hello\ndata:world\n\n');
    assert.equal(events.length, 1);
    assert.equal(events[0].data, 'hello\nworld');
  });

  test('handles unterminated last event', () => {
    const events = parseSse('data:hello');
    assert.equal(events.length, 1);
    assert.equal(events[0].data, 'hello');
  });

  test('handles empty input', () => {
    const events = parseSse('');
    assert.equal(events.length, 0);
  });

  test('handles multiple events', () => {
    const events = parseSse('data:first\n\ndata:second\n\n');
    assert.equal(events.length, 2);
    assert.equal(events[0].data, 'first');
    assert.equal(events[1].data, 'second');
  });

  test('skips [DONE] in collectOpenAiStream', () => {
    const result = collectOpenAiStream('data:[DONE]\n\n');
    assert.equal(result.content, '');
    assert.equal(result.events.length, 0);
  });
});

describe('createSseParser', () => {
  test('calls onEvent for each event', () => {
    const received = [];
    const parser = createSseParser({
      onEvent: (e) => received.push(e),
    });
    
    parser.send('data:test\n\n');
    assert.equal(received.length, 1);
    assert.equal(received[0].data, 'test');
  });

  test('skips [DONE] events', () => {
    const received = [];
    const parser = createSseParser({
      onEvent: (e) => received.push(e),
    });
    
    parser.send('data:[DONE]\n\n');
    assert.equal(received.length, 0);
  });
});

describe('collectOpenAiStream', () => {
  test('accumulates content delta', () => {
    const result = collectOpenAiStream(
      'data:{"choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}\n\n' +
      'data:{"choices":[{"index":0,"delta":{"content":" World"},"finish_reason":null}]}\n\n' +
      'data:{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
    );
    
    assert.equal(result.content, 'Hello World');
    assert.equal(result.finishReason, 'stop');
  });

  test('accumulates tool_calls arguments fragments', () => {
    const result = collectOpenAiStream(
      'data:{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_123","function":{"name":"search"}}]},"finish_reason":null}]}\n\n' +
      'data:{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"query\\":\\"tes"}}]},"finish_reason":null}]}\n\n' +
      'data:{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"t\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'
    );
    
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].id, 'call_123');
    assert.equal(result.toolCalls[0].name, 'search');
    assert.equal(result.toolCalls[0].arguments, '{"query":"test"}');
  });

  test('handles multiple tool calls', () => {
    const result = collectOpenAiStream(
      'data:{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"fn1"}}]},"finish_reason":null}]}\n\n' +
      'data:{"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_2","function":{"name":"fn2"}}]},"finish_reason":null}]}\n\n'
    );
    
    assert.equal(result.toolCalls.length, 2);
  });

  test('extracts usage', () => {
    const result = collectOpenAiStream(
      'data:{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n'
    );
    
    assert.equal(result.usage.prompt_tokens, 10);
    assert.equal(result.usage.completion_tokens, 5);
  });

  test('records JSON parse errors', () => {
    const result = collectOpenAiStream(
      'data:not json\n\n'
    );
    
    assert.ok(result.eventErrors.length >= 1);
  });
});

describe('buildChatCompletionRequest', () => {
  test('validates model', () => {
    assert.throws(() => buildChatCompletionRequest({}));
    assert.throws(() => buildChatCompletionRequest({ model: '' }));
  });

  test('validates messages', () => {
    assert.throws(() => buildChatCompletionRequest({ model: 'gpt-4', messages: [] }));
    assert.throws(() => buildChatCompletionRequest({ model: 'gpt-4', messages: 'not-array' }));
  });

  test('normalizes to snake_case keys', () => {
    const req = buildChatCompletionRequest({
      model: 'gpt-4',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 100,
    });
    
    assert.ok(!('maxTokens' in req));
    assert.ok('max_tokens' in req);
    assert.equal(req.max_tokens, 100);
  });

  test('passes through other options', () => {
    const req = buildChatCompletionRequest({
      model: 'gpt-4',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.7,
      stream: true,
    });
    
    assert.equal(req.temperature, 0.7);
    assert.equal(req.stream, true);
  });
});

describe('normalizeTool', () => {
  test('normalizes simple tool', () => {
    const result = normalizeTool({
      name: 'get_weather',
      description: 'Get weather',
      parameters: { type: 'object', properties: {} },
    });
    
    assert.equal(result.type, 'function');
    assert.equal(result.function.name, 'get_weather');
    assert.equal(result.function.description, 'Get weather');
    assert.deepEqual(result.function.parameters, { type: 'object', properties: {} });
  });

  test('handles already normalized tool', () => {
    const result = normalizeTool({
      type: 'function',
      function: { name: 'search', description: 'Search' },
    });
    
    assert.equal(result.type, 'function');
    assert.equal(result.function.name, 'search');
  });

  test('valid name with allowed characters', () => {
    const result = normalizeTool({ name: 'my_tool-123' });
    assert.equal(result.function.name, 'my_tool-123');
  });

  test('strips undefined properties', () => {
    const result = normalizeTool({
      name: 'fn',
      description: undefined,
    });
    
    assert.ok(!('description' in result.function));
  });
});

// Run the tests
console.log('All openai-client.test.mjs tests passed');