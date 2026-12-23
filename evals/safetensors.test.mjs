/**
 * Safetensors Parser Tests - hermetic (no external dependencies)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Import the module under test
const safetensors = await import('../harness/core/safetensors.mjs');

/**
 * Create a synthetic safetensors file in a temp location
 */
function createSyntheticSafetensors({ tensors = {}, metadata = {}, tempPath = null } = {}) {
  const tmpdir = tempPath || fs.mkdtempSync(path.join(os.tmpdir(), 'safetensors-test-'));
  const filePath = path.join(tmpdir, 'test.safetensors');
  
  // Build the header JSON
  const headerObj = { ...tensors };
  if (Object.keys(metadata).length > 0) {
    headerObj.__metadata__ = metadata;
  }
  
  const headerJson = JSON.stringify(headerObj);
  const headerBuf = Buffer.from(headerJson, 'utf8');
  
  // Pad to 8-byte alignment
  const paddingNeeded = (8 - (headerBuf.length % 8)) % 8;
  const padding = Buffer.alloc(paddingNeeded);
  for (let i = 0; i < paddingNeeded; i++) padding[i] = 0;
  
  // Build data section
  const dataBuffers = [];
  let dataOffset = headerBuf.length + paddingNeeded;
  
  const dtypeBytes = { '<F32': 4, '<F16': 2 };
  for (const [name, info] of Object.entries(tensors)) {
    const dataLen = info.shape.reduce((a, b) => a * b, 1) * (dtypeBytes[info.dtype] || 1);
    const dataBuf = Buffer.alloc(dataLen);
    // Fill with dummy data
    for (let i = 0; i < dataLen; i++) dataBuf[i] = i % 256;
    dataBuffers.push({ name, data: dataBuf, start: dataOffset, end: dataOffset + dataLen, info });
    dataOffset += dataLen;
  }
  
  // Write file
  const headerLenBuf = Buffer.alloc(8);
  headerLenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
  
  const fileBuf = Buffer.concat([headerLenBuf, headerBuf, padding, ...dataBuffers.map(d => d.data)]);
  fs.writeFileSync(filePath, fileBuf);
  
  return {
    filePath,
    tmpdir,
    tensors: dataBuffers.map(d => ({
      name: d.name,
      dtype: d.info.dtype,
      shape: d.info.shape,
      start: d.start,
      end: d.end,
      bytes: d.end - d.start
    }))
  };
}

describe('safetensors.mjs', () => {
  describe('parseSafetensors', () => {
    it('should parse simple safetensors file with one tensor', () => {
      const { filePath, tensors } = createSyntheticSafetensors({
        tensors: {
          'weight': {
            dtype: '<F32',
            shape: [1024, 1024],
            data_offsets: [0, 4194304]
          }
        }
      });
      
      try {
        const result = safetensors.parseSafetensors(filePath);
        
        assert.equal(result.headerLength > 0, true);
        assert.deepEqual(result.metadata, {});
        assert.equal(result.tensors.length, 1);
        assert.equal(result.tensors[0].name, 'weight');
        assert.equal(result.tensors[0].dtype, '<F32');
        assert.deepEqual(result.tensors[0].shape, [1024, 1024]);
        assert.equal(result.tensors[0].start, result.headerLength);
        assert.equal(result.tensors[0].bytes, 4194304);
        assert.equal(result.truncated, false);
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should parse file with multiple tensors', () => {
      const { filePath } = createSyntheticSafetensors({
        tensors: {
          'kernel': { dtype: '<F16', shape: [256, 256], data_offsets: [0, 131072] },
          'bias': { dtype: '<F32', shape: [256], data_offsets: [131072, 132096] },
        }
      });
      
      try {
        const result = safetensors.parseSafetensors(filePath);
        
        assert.equal(result.tensors.length, 2);
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should extract __metadata__ keys as metadata object', () => {
      const { filePath } = createSyntheticSafetensors({
        tensors: {
          'weight': { dtype: '<F32', shape: [100], data_offsets: [0, 400] }
        },
        metadata: {
          'created_by': 'test-agent',
          'version': '1.0'
        }
      });
      
      try {
        const result = safetensors.parseSafetensors(filePath);
        
        assert.equal(result.metadata['created_by'], 'test-agent');
        assert.equal(result.metadata['version'], '1.0');
        assert.equal(result.tensors.length, 1); // __metadata__ excluded from tensors
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should throw on invalid JSON header', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'safetensors-test-'));
      const filePath = path.join(tmpdir, 'bad.safetensors');
      
      // Create file with invalid JSON in header
      const headerLen = 10;
      const headerLenBuf = Buffer.alloc(8);
      headerLenBuf.writeBigUInt64LE(BigInt(headerLen), 0);
      const badHeader = Buffer.from('{not valid json');
      const padding = Buffer.alloc(8 - (headerLen % 8), 0);
      
      fs.writeFileSync(filePath, Buffer.concat([headerLenBuf, badHeader, padding]));
      
      try {
        assert.throws(() => {
          safetensors.parseSafetensors(filePath);
        }, /invalid JSON/);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should throw on out-of-bounds offsets', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'safetensors-test-'));
      const filePath = path.join(tmpdir, 'oob.safetensors');
      
      // Create header with bad offsets (start=0, end=9999999999)
      const headerJson = JSON.stringify({
        'weight': {
          'dtype': '<F32',
          'shape': [100],
          'data_offsets': [0, 9999999999]
        }
      });
      
      const headerBuf = Buffer.from(headerJson, 'utf8');
      const paddingNeeded = (8 - (headerBuf.length % 8)) % 8;
      const headerLenBuf = Buffer.alloc(8);
      headerLenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
      
      fs.writeFileSync(filePath, Buffer.concat([headerLenBuf, headerBuf, Buffer.alloc(paddingNeeded)]));
      
      try {
        assert.throws(() => {
          safetensors.parseSafetensors(filePath);
        }, /invalid offsets/);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should throw on file too short', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'safetensors-test-'));
      const filePath = path.join(tmpdir, 'short.safetensors');
      
      // File with only 4 bytes (less than header length + data)
      fs.writeFileSync(filePath, Buffer.alloc(4));
      
      try {
        assert.throws(() => {
          safetensors.parseSafetensors(filePath);
        }, /too short/);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should parse from Buffer input', () => {
      const { filePath } = createSyntheticSafetensors({
        tensors: {
          'kernel': { dtype: '<F16', shape: [256, 256], data_offsets: [0, 131072] }
        }
      });
      
      try {
        const buffer = fs.readFileSync(filePath);
        const result = safetensors.parseSafetensors(buffer);
        
        assert.equal(result.tensors.length, 1);
        assert.equal(result.tensors[0].name, 'kernel');
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should handle zero-length tensors', () => {
      const { filePath } = createSyntheticSafetensors({
        tensors: {
          'empty': { dtype: '<F32', shape: [0], data_offsets: [0, 0] }
        }
      });
      
      try {
        const result = safetensors.parseSafetensors(filePath);
        
        assert.equal(result.tensors.length, 1);
        assert.deepEqual(result.tensors[0].shape, [0]);
        assert.equal(result.tensors[0].bytes, 0);
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
  });
  
  describe('safetensorsSummary', () => {
    it('should generate compact summary with dtype histogram', () => {
      const { filePath } = createSyntheticSafetensors({
        tensors: {
          'w1': { dtype: '<F32', shape: [1024, 1024], data_offsets: [0, 4194304] },
          'w2': { dtype: '<F16', shape: [1024, 1024], data_offsets: [4194304, 6291456] },
        }
      });
      
      try {
        const summary = safetensors.safetensorsSummary(filePath);
        
        assert.equal(summary.tensorCount, 2);
        assert.equal(summary.dtypeHistogram['<F32'], 1);
        assert.equal(summary.dtypeHistogram['<F16'], 1);
        assert.equal(summary.totalBytes, 6291456); // 4194304 + 2097152 bytes
        assert.equal(summary.totalElements, 2 * 1024 * 1024);
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
    
    it('should handle empty safetensors', () => {
      const { filePath } = createSyntheticSafetensors({
        tensors: {},
        metadata: { 'version': '1.0' }
      });
      
      try {
        const summary = safetensors.safetensorsSummary(filePath);
        
        assert.equal(summary.tensorCount, 0);
        assert.equal(summary.totalBytes, 0);
      } finally {
        fs.rmSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true, force: true });
      }
    });
  });
});

console.log('✓ safetensors.test.mjs loaded');