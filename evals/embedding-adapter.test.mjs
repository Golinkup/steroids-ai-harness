import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { embeddingStatus, embed } from '../harness/core/embedding-adapter.mjs';

describe('embedding-adapter', () => {
  describe('embeddingStatus', () => {
    it('returns unavailable when STEROIDS_EMBED_CMD not set', () => {
      const result = embeddingStatus({ env: {} });
      assert.strictEqual(result.available, false);
      assert.ok(result.reason.includes('not set'));
    });

    it('returns configured status with available=true', () => {
      const result = embeddingStatus({ env: { STEROIDS_EMBED_CMD: '/usr/bin/python3' } });
      assert.strictEqual(result.available, true);
      assert.strictEqual(result.command, '/usr/bin/python3');
    });

    it('returns model when STEROIDS_EMBED_MODEL set', () => {
      const result = embeddingStatus({ env: { STEROIDS_EMBED_CMD: '/usr/bin/python3', STEROIDS_EMBED_MODEL: 'test-model' } });
      assert.strictEqual(result.model, 'test-model');
    });
  });

  describe('embed', () => {
    const fakeScriptPath = path.join(os.tmpdir(), 'fake-embedder-' + Date.now() + '.mjs');
    
    after(async () => {
      // Clean up test script
      try {
        fs.unlinkSync(fakeScriptPath);
      } catch {}
    });

    it('returns unavailable when command not set', async () => {
      const result = await embed(['test'], { env: {} });
      assert.strictEqual(result.available, false);
      assert.deepStrictEqual(result.vectors, []);
    });

    it('handles successful subprocess invocation', async () => {
      // Create a fake embedder script
      const scriptContent = `import { stdin, stdout } from 'node:process';
let input = '';
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const data = JSON.parse(input);
  const vectors = data.texts.map((t, i) => [0.1 + i * 0.01, 0.2 + i * 0.01, 0.3 + i * 0.01]);
  stdout.write(JSON.stringify({ vectors }));
  process.exit(0);
});
`;
      // Write as a simple test script
      fs.writeFileSync(fakeScriptPath, scriptContent);
      
      // Make executable (on Unix)
      if (process.platform !== 'win32') {
        fs.chmodSync(fakeScriptPath, '755');
      }
      
      const result = await embed(['test1', 'test2'], { 
        env: { STEROIDS_EMBED_CMD: 'node', STEROIDS_EMBED_ARGS: JSON.stringify([fakeScriptPath]) } 
      });
      
      assert.strictEqual(result.available, true);
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.vectors.length, 2);
      assert.strictEqual(result.vectors[0].length, 3);
    });

    it('handles timeout correctly', async () => {
      const timeoutScript = `import { stdin, stdout } from 'node:process';
process.stdin.on('data', () => {});
setTimeout(() => {
  stdout.write('{}');
  process.exit(0);
}, 10000);
`;
      const scriptPath = path.join(os.tmpdir(), 'timeout-script-' + Date.now() + '.mjs');
      fs.writeFileSync(scriptPath, timeoutScript);
      fs.chmodSync(scriptPath, '755');
      
      const result = await embed(['test'], { 
        env: { 
          STEROIDS_EMBED_CMD: 'node', 
          STEROIDS_EMBED_ARGS: JSON.stringify([scriptPath]) 
        },
        timeoutMs: 100
      });
      
      assert.strictEqual(result.available, true);
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'timeout');
      
      // Cleanup
      try { fs.unlinkSync(scriptPath); } catch {}
    });

    it('handles invalid JSON output', async () => {
      const badScript = `import { stdin, stdout } from 'node:process';
process.stdin.on('data', () => {});
stdout.write('not json');
process.exit(0);
`;
      const scriptPath = path.join(os.tmpdir(), 'bad-json-script-' + Date.now() + '.mjs');
      fs.writeFileSync(scriptPath, badScript);
      fs.chmodSync(scriptPath, '755');
      
      const result = await embed(['test'], { 
        env: { 
          STEROIDS_EMBED_CMD: 'node', 
          STEROIDS_EMBED_ARGS: JSON.stringify([scriptPath]) 
        } 
      });
      
      assert.strictEqual(result.available, true);
      assert.strictEqual(result.ok, false);
      assert.ok(result.error.includes('JSON') || result.error.includes('invalid'));
      
      // Cleanup
      try { fs.unlinkSync(scriptPath); } catch {}
    });

    it('handles non-zero exit code', async () => {
      const failScript = `import { stdin, stdout } from 'node:process';
process.stdin.on('data', () => {});
process.exit(1);
`;
      const scriptPath = path.join(os.tmpdir(), 'fail-script-' + Date.now() + '.mjs');
      fs.writeFileSync(scriptPath, failScript);
      fs.chmodSync(scriptPath, '755');
      
      const result = await embed(['test'], { 
        env: { 
          STEROIDS_EMBED_CMD: 'node', 
          STEROIDS_EMBED_ARGS: JSON.stringify([scriptPath]) 
        } 
      });
      
      assert.strictEqual(result.available, true);
      assert.strictEqual(result.ok, false);
      assert.ok(result.error.length > 0);
      
      // Cleanup
      try { fs.unlinkSync(scriptPath); } catch {}
    });

    it('returns empty vectors for empty texts', async () => {
      const result = await embed([], { env: {} });
      assert.strictEqual(result.available, false);
      assert.deepStrictEqual(result.vectors, []);
    });

    it('validates vector dimensions', async () => {
      const badDimScript = `import { stdin, stdout } from 'node:process';
process.stdin.on('data', () => {});
stdout.write(JSON.stringify({ vectors: [[1, 2, 3], [4, 5]] }));
process.exit(0);
`;
      const scriptPath = path.join(os.tmpdir(), 'bad-dim-script-' + Date.now() + '.mjs');
      fs.writeFileSync(scriptPath, badDimScript);
      fs.chmodSync(scriptPath, '755');
      
      const result = await embed(['test'], { 
        env: { 
          STEROIDS_EMBED_CMD: 'node', 
          STEROIDS_EMBED_ARGS: JSON.stringify([scriptPath]) 
        } 
      });
      
      assert.strictEqual(result.available, true);
      assert.strictEqual(result.ok, false);
      
      // Cleanup
      try { fs.unlinkSync(scriptPath); } catch {}
    });
  });
});