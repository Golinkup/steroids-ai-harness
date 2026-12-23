/**
 * GGUF Parser Tests - hermetic (no external dependencies)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Import the module under test
const gguf = await import('../harness/core/gguf.mjs');

/**
 * Create a synthetic GGUF v3 file in a temp location
 */
function createSyntheticGguf({ version = 3, tensors = [], kvPairs = {}, tempPath = null } = {}) {
  const tmpdir = tempPath || fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-test-'));
  const filePath = path.join(tmpdir, 'test.gguf');
  
  const buffers = [];
  
  // Magic "GGUF" (4 bytes) + version (4 bytes)
  const header = Buffer.alloc(8);
  header.writeUInt32LE(0x46554747, 0); // GGUF magic
  header.writeUInt32LE(version, 4);
  buffers.push(header);
  
  // Tensor count (8 bytes)
  const tensorCountBuf = Buffer.alloc(8);
  tensorCountBuf.writeBigUInt64LE(BigInt(tensors.length), 0);
  buffers.push(tensorCountBuf);
  
  // KV count (8 bytes)
  const kvCountBuf = Buffer.alloc(8);
  kvCountBuf.writeBigUInt64LE(BigInt(Object.keys(kvPairs).length), 0);
  buffers.push(kvCountBuf);
  
  // KV pairs
  for (const [key, value] of Object.entries(kvPairs)) {
    const keyBuf = Buffer.from(key, 'utf8');
    const keyLenBuf = Buffer.alloc(8);
    keyLenBuf.writeBigUInt64LE(BigInt(keyBuf.length), 0);
    buffers.push(keyLenBuf, keyBuf);
    
    const typeEnum = detectType(value);
    const valueBuf = encodeValue(value, typeEnum);
    buffers.push(Buffer.from([typeEnum]), valueBuf);
  }
  
  // Tensors
  for (const tensor of tensors) {
    const nameBuf = Buffer.from(tensor.name, 'utf8');
    const nameLenBuf = Buffer.alloc(8);
    nameLenBuf.writeBigUInt64LE(BigInt(nameBuf.length), 0);
    buffers.push(nameLenBuf, nameBuf);
    
    const nDimsBuf = Buffer.alloc(4);
    nDimsBuf.writeUInt32LE(tensor.dims.length, 0);
    buffers.push(nDimsBuf);
    
    for (const dim of tensor.dims) {
      const dimBuf = Buffer.alloc(8);
      dimBuf.writeBigUInt64LE(BigInt(dim), 0);
      buffers.push(dimBuf);
    }
    
    const typeBuf = Buffer.alloc(4);
    typeBuf.writeUInt32LE(tensor.ggmlType, 0);
    buffers.push(typeBuf);
    
    const offsetBuf = Buffer.alloc(8);
    offsetBuf.writeBigUInt64LE(BigInt(tensor.offset), 0);
    buffers.push(offsetBuf);
  }
  
  fs.writeFileSync(filePath, Buffer.concat(buffers));
  
  return { filePath, tmpdir };
}

function detectType(value) {
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      if (value >= 0 && value <= 255) return 0; // u8
      if (value >= -128 && value <= 127) return 1; // i8
      if (value >= 0 && value <= 65535) return 2; // u16
      if (value >= -32768 && value <= 32767) return 3; // i16
      if (value >= 0 && value <= 4294967295) return 4; // u32
      if (value >= -2147483648 && value <= 2147483647) return 5; // i32
      return 4; // f32 default for integers
    }
    return 6; // f32
  }
  if (typeof value === 'boolean') return 7;
  if (typeof value === 'string') return 8;
  if (Array.isArray(value)) return 9;
  if (typeof value === 'bigint') return 11; // i64
  return 4; // u32 default
}

function encodeValue(value, typeEnum) {
  switch (typeEnum) {
    case 0: { const b = Buffer.alloc(1); b.writeUInt8(value, 0); return b; }
    case 1: { const b = Buffer.alloc(1); b.writeInt8(value, 0); return b; }
    case 2: { const b = Buffer.alloc(2); b.writeUInt16LE(value, 0); return b; }
    case 3: { const b = Buffer.alloc(2); b.writeInt16LE(value, 0); return b; }
    case 4: { const b = Buffer.alloc(4); b.writeUInt32LE(value, 0); return b; }
    case 5: { const b = Buffer.alloc(4); b.writeInt32LE(value, 0); return b; }
    case 6: { const b = Buffer.alloc(4); b.writeFloatLE(value, 0); return b; }
    case 7: { const b = Buffer.alloc(1); b.writeUInt8(value ? 1 : 0, 0); return b; }
    case 8: {
      const b = Buffer.from(value, 'utf8');
      const lenBuf = Buffer.alloc(8);
      lenBuf.writeBigUInt64LE(BigInt(b.length), 0);
      return Buffer.concat([lenBuf, b]);
    }
    case 9: { // array - simplified for tests
      const elemType = Array.isArray(value[0]) ? 9 : 4;
      const lenBuf = Buffer.alloc(8);
      lenBuf.writeBigUInt64LE(BigInt(value.length), 0);
      const typeBuf = Buffer.from([elemType]);
      const data = Buffer.concat(value.map((v, i) => {
        const t = elemType === 4 ? 4 : elemType;
        const b = Buffer.alloc(8);
        if (t === 4) b.writeUInt32LE(v, 0);
        else b.writeUInt32LE(v, 0);
        return b;
      }));
      const offsetBuf = Buffer.alloc(8);
      offsetBuf.writeBigUInt64LE(BigInt(value.length * 8), 0);
      return Buffer.concat([typeBuf, lenBuf, offsetBuf, data]);
    }
    case 10: { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value), 0); return b; }
    case 11: { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(value), 0); return b; }
    case 12: { const b = Buffer.alloc(8); b.writeDoubleLE(value, 0); return b; }
    default: throw new Error(`Unsupported type ${typeEnum}`);
  }
}

describe('gguf.mjs', () => {
  describe('readGgufHeader', () => {
    it('should parse valid GGUF v3 file with basic metadata', () => {
      const { filePath, tmpdir } = createSyntheticGguf({
        version: 3,
        kvPairs: {
          'general.architecture': 'llama',
          'general.name': 'test-model',
          'general.version': 'v1.0'
        },
        tensors: [
          { name: 'token_embd', dims: [32000, 4096], ggmlType: 0, offset: 256 },
          { name: 'output', dims: [32000, 4096], ggmlType: 0, offset: 524288 }
        ]
      });
      
      try {
        const result = gguf.readGgufHeader(filePath);
        
        assert.equal(result.magic, 'GGUF');
        assert.equal(result.version, 3);
        assert.equal(result.tensorCount, 2);
        assert.equal(result.kvCount, 3);
        assert.equal(result.metadata['general.architecture'], 'llama');
        assert.equal(result.metadata['general.name'], 'test-model');
        assert.equal(result.tensors.length, 2);
        assert.equal(result.tensors[0].name, 'token_embd');
        assert.ok(result.bytesRead > 0);
        assert.equal(result.fileSize, result.bytesRead);
        assert.equal(result.truncated, false);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should parse GGUF v2 file', () => {
      const { filePath, tmpdir } = createSyntheticGguf({
        version: 2,
        kvPairs: { 'general.name': 'v2-model' },
        tensors: [{ name: 'layer.0', dims: [4096, 4096], ggmlType: 0, offset: 256 }]
      });
      
      try {
        const result = gguf.readGgufHeader(filePath);
        assert.equal(result.version, 2);
        assert.equal(result.metadata['general.name'], 'v2-model');
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should throw on invalid magic', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-test-'));
      const filePath = path.join(tmpdir, 'bad.gguf');
      
      const bad = Buffer.alloc(8);
      bad.writeUInt32LE(0x12345678, 0); // Wrong magic
      bad.writeUInt32LE(3, 4);
      fs.writeFileSync(filePath, bad);
      
      try {
        assert.throws(() => {
          gguf.readGgufHeader(filePath);
        }, /INVALID_MAGIC/);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should throw on unsupported version', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-test-'));
      const filePath = path.join(tmpdir, 'v4.gguf');
      
      const buf = Buffer.alloc(24);
      buf.writeUInt32LE(0x46554747, 0); // GGUF magic
      buf.writeUInt32LE(4, 4); // Unsupported version
      buf.writeBigUInt64LE(BigInt(0), 8); // tensor count
      buf.writeBigUInt64LE(BigInt(0), 16); // kv count
      fs.writeFileSync(filePath, buf);
      
      try {
        assert.throws(() => {
          gguf.readGgufHeader(filePath);
        }, /UNSUPPORTED_VERSION/);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should handle truncated file header', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-test-'));
      const filePath = path.join(tmpdir, 'truncated.gguf');
      
      // File too short for full header
      fs.writeFileSync(filePath, Buffer.alloc(4)); // Only 4 bytes
      
      try {
        assert.throws(() => {
          gguf.readGgufHeader(filePath);
        }, /INVALID_MAGIC|TRUNCATED/);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should handle truncated key string in KV pair', () => {
      const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-test-'));
      const filePath = path.join(tmpdir, 'truncated_kv.gguf');
      
      const buf = Buffer.alloc(36);
      buf.writeUInt32LE(0x46554747, 0); // GGUF magic
      buf.writeUInt32LE(3, 4); // version
      buf.writeBigUInt64LE(BigInt(0), 8); // tensor count
      buf.writeBigUInt64LE(BigInt(1), 16); // kv count
      // Now write a key with length but truncated value
      buf.writeBigUInt64LE(BigInt(5), 24); // key length
      buf.write('test', 32); // Only 4 bytes written, but length says 5
      fs.writeFileSync(filePath, buf);
      
      try {
        assert.throws(() => {
          gguf.readGgufHeader(filePath);
        }, /TRUNCATED/);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should parse multiple metadata types (int, float, bool, string)', () => {
      const { filePath, tmpdir } = createSyntheticGguf({
        version: 3,
        kvPairs: {
          'general.architecture': 'llama',   // string
          'general.quantization.version': 2,  // int
          'general.file.type': 4,               // int
          'general.tensor_order': true,         // bool
        }
      });
      
      try {
        const result = gguf.readGgufHeader(filePath);
        assert.equal(typeof result.metadata['general.architecture'], 'string');
        assert.equal(typeof result.metadata['general.quantization.version'], 'number');
        assert.equal(typeof result.metadata['general.tensor_order'], 'boolean');
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
  });
  
  describe('ggufSummary', () => {
    it('should generate compact summary with dtype histogram', () => {
      const { filePath, tmpdir } = createSyntheticGguf({
        version: 3,
        kvPairs: { 'general.architecture': 'qwen' },
        tensors: [
          { name: 'embd', dims: [151936, 4096], ggmlType: 0, offset: 256 }, // u8
          { name: 'out', dims: [151936, 4096], ggmlType: 0, offset: 6291456 }, // u8
        ]
      });
      
      try {
        const summary = gguf.ggufSummary(filePath);
        
        assert.equal(summary.general.architecture, 'qwen');
        assert.equal(summary.counts.tensorCount, 2);
        assert.equal(summary.dtypeHistogram['u8'], 2);
        assert.equal(summary.totalElements, 2 * 151936 * 4096);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
    
    it('should handle empty file info', () => {
      const { filePath, tmpdir } = createSyntheticGguf({
        version: 3,
        kvPairs: {},
        tensors: []
      });
      
      try {
        const summary = gguf.ggufSummary(filePath);
        
        assert.equal(summary.counts.tensorCount, 0);
        assert.equal(summary.counts.metadataCount, 0);
        assert.equal(summary.totalElements, 0);
      } finally {
        fs.rmSync(tmpdir, { recursive: true, force: true });
      }
    });
  });
});

console.log('✓ gguf.test.mjs loaded');