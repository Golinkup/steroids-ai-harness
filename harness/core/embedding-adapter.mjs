/**
 * Optional subprocess embedding adapter
 * Clean-room reimplementation inspired by clm-rate.mjs after-gate pattern
 * License: Apache-2.0 (spec only, no code copied)
 */

import { spawn } from 'node:child_process';

/**
 * Check embedding service availability
 * @param {Object} options
 * @param {Object} options.env - Environment variables (default: process.env)
 * @returns {Object} {available: boolean, reason: string, command?: string, model?: string|null}
 */
export function embeddingStatus({ env = process.env } = {}) {
  const cmd = env.STEROIDS_EMBED_CMD;
  
  if (!cmd) {
    return {
      available: false,
      reason: 'no embedding command configured (STEROIDS_EMBED_CMD not set)'
    };
  }
  
  // Check if command exists (basic check - can be enhanced)
  return {
    available: true,
    command: cmd,
    model: env.STEROIDS_EMBED_MODEL || null,
    reason: 'configured but no local embedding model bundled in this box'
  };
}

/**
 * Embed texts using subprocess
 * @param {Array<string>} texts - Texts to embed
 * @param {Object} options
 * @param {Object} options.env - Environment variables
 * @param {number} options.timeoutMs - Timeout in ms (default 30000)
 * @returns {Promise<Object>} {available: boolean, ok: boolean, error?: string, vectors: Array<Array<number>>}
 */
export async function embed(texts, { env = process.env, timeoutMs = 30000 } = {}) {
  const cmd = env.STEROIDS_EMBED_CMD;
  
  if (!cmd) {
    return {
      available: false,
      ok: false,
      reason: 'no embedding command configured (STEROIDS_EMBED_CMD not set)',
      vectors: []
    };
  }
  
  // Parse optional args
  let args = [];
  try {
    args = JSON.parse(env.STEROIDS_EMBED_ARGS || '[]');
    if (!Array.isArray(args)) args = [];
  } catch {
    args = [];
  }
  
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, {
      env: { ...process.env, ...env },
      cwd: process.cwd()
    });
    
    let stdout = '';
    let stderr = '';
    let completed = false;
    
    const cleanUp = () => {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
    };
    
    const timer = setTimeout(() => {
      proc.kill();
      cleanUp();
      resolve({
        available: true,
        ok: false,
        error: 'timeout',
        vectors: []
      });
    }, timeoutMs);
    
    proc.stdout.on('data', (data) => {
      stdout += data.toString();
    });
    
    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    
    proc.on('close', (code) => {
      cleanUp();
      
      if (code !== 0) {
        resolve({
          available: true,
          ok: false,
          error: stderr || `process exited with code ${code}`,
          vectors: []
        });
        return;
      }
      
      try {
        const parsed = JSON.parse(stdout);
        // Handle both {vectors: [...]} and direct array format
        const vectors = parsed.vectors || parsed;
        
        if (!Array.isArray(vectors)) {
          resolve({
            available: true,
            ok: false,
            error: 'invalid output format: expected array or {vectors: [...]}',
            vectors: []
          });
          return;
        }
        
        // Validate vectors
        if (vectors.length === 0) {
          resolve({
            available: true,
            ok: true,
            vectors: []
          });
          return;
        }
        
        const dim = vectors[0].length;
        for (const v of vectors) {
          if (!Array.isArray(v) || v.length !== dim || v.some(x => typeof x !== 'number')) {
            resolve({
              available: true,
              ok: false,
              error: 'invalid vector format: expected array of number arrays with consistent dimensions',
              vectors: []
            });
            return;
          }
        }
        
        resolve({
          available: true,
          ok: true,
          vectors
        });
      } catch (e) {
        resolve({
          available: true,
          ok: false,
          error: 'invalid JSON output',
          vectors: []
        });
      }
    });
    
    proc.on('error', (err) => {
      cleanUp();
      resolve({
        available: true,
        ok: false,
        error: err.message,
        vectors: []
      });
    });
    
    // Send input
    proc.stdin.write(JSON.stringify({ texts, model: env.STEROIDS_EMBED_MODEL || null }));
    proc.stdin.end();
  });
}