// Reading the loop agent's reply: {"files": {"path": "content", ...}}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReply } from '../scripts/loop-reply.mjs';

// A markdown document the model returns as a file. Its code fences are content.
const doc = '# Runbook\n\n```bash\nnode scripts/work-loop.mjs\n```\n\n> Queue item is only removed by Verifier PASS, never by Agent DONE.\n';
const reply = { files: { 'docs/runbook.md': doc } };

test('a plain JSON object is read as it is', () => {
  assert.deepEqual(parseReply(JSON.stringify(reply)), reply);
});

test('code fences inside a returned file survive: only a fence around the whole reply is removed', () => {
  const json = JSON.stringify(reply);
  const wrapped = [
    `\`\`\`json\n${json}\n\`\`\``,
    `\`\`\`\n${json}\n\`\`\``,
    `Here is the file you asked for:\n\`\`\`json\n${json}\n\`\`\`\nDone.`,
  ];
  for (const text of wrapped) assert.deepEqual(parseReply(text), reply, text.slice(0, 40));
});

test('a sentence before or after the object is tolerated', () => {
  assert.deepEqual(parseReply('Sure! {"files":{"a.txt":"x"}} Hope that helps.'), { files: { 'a.txt': 'x' } });
});

test('a reply that is not JSON gives null instead of throwing', () => {
  assert.equal(parseReply('I could not do that.'), null);
  assert.equal(parseReply(''), null);
  assert.equal(parseReply('{"files": {"a.txt": "unterminated}}'), null);
  assert.equal(parseReply(null), null);
});
