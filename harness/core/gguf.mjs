/**
 * GGUF Header/Metadata Parser - pure Node.js (zero-dep)
 * 
 * Clean-room parsing of the GGUF format (llama.cpp MIT license).
 * No code copied from llama.cpp; implementation based on public spec.
 * 
 * Supports GGUF version 2 and 3.
 * 
 * @module gguf
 */

const GGUF_MAGIC = 0x46554747; // "GGUF" in little-endian
const GGUF_VERSIONS = [2, 3];

// Type enums from GGUF spec
const GGML_TYPE = {
  0: 'u8',
  1: 'i8',
  2: 'u16',
  3: 'i16',
  4: 'u32',
  5: 'i32',
  6: 'f32',
  7: 'bool',
  8: 'string',
  9: 'array',
  10: 'u64',
  11: 'i64',
  12: 'f64'
};

const fs = await import('fs');
const { promisify } = await import('node:util');

/**
 * Parse GGUF header and metadata from a file.
 * 
 * @param {string} filePath - Path to the GGUF file
 * @param {Object} [opts] - Options
 * @param {number} [opts.maxBytes=8388608] - Maximum bytes to read
 * @param {number} [opts.maxTensors=4096] - Maximum tensors to parse
 * @param {number} [opts.maxArrayLength=100000] - Maximum array elements
 * @returns {Object} Parsed header information
 * @throws {Error} On invalid magic, unsupported version, or other parse errors
 */
export function readGgufHeader(filePath, opts = {}) {
  const {
    maxBytes = 8388608, // 8MB default
    maxTensors = 4096,
    maxArrayLength = 100000
  } = opts;
  
  const fstat = fs.statSync(filePath);
  const fileSize = fstat.size;
  
  // Open file for incremental reading
  const fd = fs.openSync(filePath, 'r');
  
  try {
    // Read header magic (4 bytes) + version (4 bytes) = 8 bytes minimum
    const headerMagic = Buffer.alloc(8);
    const magicRead = fs.readSync(fd, headerMagic, 0, 8, 0);
    
    if (magicRead < 8) {
      throw new Error('TRUNCATED: File too short for GGUF header');
    }
    
    const magic = headerMagic.readUInt32LE(0);
    if (magic !== GGUF_MAGIC) {
      throw new Error(`INVALID_MAGIC: Expected GGUF magic (0x46554747), got 0x${magic.toString(16)}`);
    }
    
    const version = headerMagic.readUInt32LE(4);
    if (!GGUF_VERSIONS.includes(version)) {
      throw new Error(`UNSUPPORTED_VERSION: GGUF version ${version} not supported (only v2, v3)`);
    }
    
    // Read tensor count (8 bytes) and KV count (8 bytes)
    const countsBuf = Buffer.alloc(16);
    const countsRead = fs.readSync(fd, countsBuf, 0, 16, 8);
    
    if (countsRead < 16) {
      throw new Error('TRUNCATED: File too short for tensor/kv counts');
    }
    
    const tensorCount = Number(countsBuf.readBigUInt64LE(0));
    const kvCount = Number(countsBuf.readBigUInt64LE(8));
    
    // Sanity check tensor count
    let tensorListTruncated = false;
    const actualTensorCount = tensorCount > maxTensors ? maxTensors : tensorCount;
    if (tensorCount > maxTensors) {
      tensorListTruncated = true;
    }
    
    // Use a single large buffer for efficiency
    const totalReadSize = Math.min(maxBytes, fileSize);
    const data = Buffer.alloc(totalReadSize);
    const totalRead = fs.readSync(fd, data, 0, totalReadSize, 0);
    
    let offset = 24; // Start after header
    const metadata = {};
    
    // Parse KV pairs
    for (let i = 0; i < kvCount; i++) {
      if (offset + 9 > totalRead) {
        throw new Error('TRUNCATED: File too short for KV pair');
      }
      
      // Read string key
      const keyLen = Number(data.readBigUInt64LE(offset));
      if (keyLen > 100_000_000) {
        throw new Error(`GGUF string too long: ${keyLen} bytes`);
      }
      if (offset + 8 + keyLen > totalRead) {
        throw new Error('TRUNCATED: Key string truncated');
      }
      
      const key = data.toString('utf8', offset + 8, offset + 8 + keyLen);
      offset += 8 + keyLen;
      
      if (offset >= totalRead) {
        throw new Error('TRUNCATED: Missing type for KV value');
      }
      
      // Read type
      const typeEnum = data[offset];
      offset += 1;
      
      // Read value based on type
      let value;
      let valueBytes = 0;
      
      if (typeEnum === 8) { // string
        const slen = Number(data.readBigUInt64LE(offset));
        if (slen > 100_000_000) {
          throw new Error(`GGUF string too long: ${slen} bytes`);
        }
        if (offset + 8 + slen > totalRead) {
          throw new Error('TRUNCATED: Value string truncated');
        }
        value = data.toString('utf8', offset + 8, offset + 8 + slen);
        valueBytes = 8 + slen;
      } else if (typeEnum === 9) { // array
        const arrType = data[offset];
        const arrLen = Number(data.readBigUInt64LE(offset + 1));
        
        if (arrLen > maxArrayLength) {
          throw new Error(`GGUF array too long: ${arrLen} elements`);
        }
        
        value = [];
        valueBytes = 1 + 8 + (arrLen * 8);
        
        for (let j = 0; j < arrLen && offset + valueBytes < totalRead; j++) {
          const valOff = offset + valueBytes;
          const elemType = arrType;
          
          switch (elemType) {
            case 0: value.push(data[valOff]); valueBytes += 1; break;
            case 1: value.push(data.readInt8(valOff)); valueBytes += 1; break;
            case 2: value.push(data.readUInt16LE(valOff)); valueBytes += 2; break;
            case 3: value.push(data.readInt16LE(valOff)); valueBytes += 2; break;
            case 4: value.push(data.readUInt32LE(valOff)); valueBytes += 4; break;
            case 5: value.push(data.readInt32LE(valOff)); valueBytes += 4; break;
            case 6: value.push(data.readFloatLE(valOff)); valueBytes += 4; break;
            case 10: value.push(Number(data.readBigUInt64LE(valOff))); valueBytes += 8; break;
            case 11: value.push(Number(data.readBigInt64LE(valOff))); valueBytes += 8; break;
            case 12: value.push(data.readDoubleLE(valOff)); valueBytes += 8; break;
            default: throw new Error(`Unsupported GGUF array type: ${elemType}`);
          }
        }
      } else if (typeEnum >= 0 && typeEnum <= 12) {
        // Simple types
        switch (typeEnum) {
          case 0: value = data[offset]; valueBytes = 1; break;
          case 1: value = data.readInt8(offset); valueBytes = 1; break;
          case 2: value = data.readUInt16LE(offset); valueBytes = 2; break;
          case 3: value = data.readInt16LE(offset); valueBytes = 2; break;
          case 4: value = data.readUInt32LE(offset); valueBytes = 4; break;
          case 5: value = data.readInt32LE(offset); valueBytes = 4; break;
          case 6: value = data.readFloatLE(offset); valueBytes = 4; break;
          case 7: value = data[offset] !== 0; valueBytes = 1; break;
          case 10: value = Number(data.readBigUInt64LE(offset)); valueBytes = 8; break;
          case 11: value = Number(data.readBigInt64LE(offset)); valueBytes = 8; break;
          case 12: value = data.readDoubleLE(offset); valueBytes = 8; break;
          default:
            throw new Error(`Unknown GGUF type: ${typeEnum}`);
        }
      } else {
        throw new Error(`Unknown GGUF type: ${typeEnum}`);
      }
      
      offset += valueBytes;
      metadata[key] = value;
    }
    
    // Read tensor info
    const tensors = [];
    
    for (let t = 0; t < actualTensorCount; t++) {
      if (offset + 16 > totalRead) {
        throw new Error('TRUNCATED: Tensor name length truncated');
      }
      
      const tkeyLen = Number(data.readBigUInt64LE(offset));
      if (offset + 8 + tkeyLen > totalRead) {
        throw new Error('TRUNCATED: Tensor name truncated');
      }
      
      const name = data.toString('utf8', offset + 8, offset + 8 + tkeyLen);
      offset += 8 + tkeyLen;
      
      // Read nDims (4 bytes)
      const nDims = data.readUInt32LE(offset);
      offset += 4;
      
      if (nDims > 32) {
        throw new Error(`INVALID_TENSOR: Too many dimensions: ${nDims}`);
      }
      
      // Read dimensions
      const dims = [];
      for (let d = 0; d < nDims; d++) {
        if (offset + 8 > totalRead) {
          throw new Error('TRUNCATED: Missing tensor dimension');
        }
        dims.push(Number(data.readBigUInt64LE(offset)));
        offset += 8;
      }
      
      if (offset + 8 > totalRead) {
        throw new Error('TRUNCATED: Missing tensor type');
      }
      
      // Read ggmlType (4 bytes)
      const ggmlType = data.readUInt32LE(offset);
      offset += 4;
      
      if (offset + 8 > totalRead) {
        throw new Error('TRUNCATED: Missing tensor data offset');
      }
      
      // Read offset (8 bytes)
      const tensorOffset = Number(data.readBigUInt64LE(offset));
      offset += 8;
      
      tensors.push({
        name,
        nDims,
        dims,
        ggmlType,
        offset: tensorOffset
      });
    }
    
    return {
      magic: 'GGUF',
      version,
      tensorCount,
      kvCount,
      metadata,
      tensors,
      bytesRead: offset,
      fileSize,
      truncated: offset > maxBytes || tensorListTruncated,
      tensorListTruncated
    };
    
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Generate a compact JSON-friendly summary of a GGUF file.
 * 
 * @param {string} filePath - Path to the GGUF file
 * @param {Object} [opts] - Options (passed to readGgufHeader)
 * @returns {Object} Summary with architecture, name, counts, tensor histogram
 */
export function ggufSummary(filePath, opts = {}) {
  const header = readGgufHeader(filePath, opts);
  
  // Build tensor dtype histogram
  const dtypeHistogram = {};
  for (const t of header.tensors) {
    const typeName = GGML_TYPE[t.ggmlType] || `unknown(${t.ggmlType})`;
    dtypeHistogram[typeName] = (dtypeHistogram[typeName] || 0) + 1;
  }
  
  // Calculate total elements
  const totalElements = header.tensors.reduce((sum, t) => {
    return sum + t.dims.reduce((a, b) => a * b, 1);
  }, 0);
  
  return {
    general: {
      architecture: header.metadata?.['general.architecture'] || header.metadata?.architecture,
      name: header.metadata?.['general.name'] || header.metadata?.name,
      version: header.version
    },
    counts: {
      tensorCount: header.tensorCount,
      metadataCount: header.kvCount,
      parsedTensors: header.tensors.length,
      tensorListTruncated: header.tensorListTruncated || false
    },
    dtypeHistogram,
    totalElements,
    fileName: filePath.split('/').pop()
  };
}