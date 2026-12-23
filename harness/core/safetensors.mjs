/**
 * Safetensors Parser - pure Node.js (zero-dep)
 * 
 * Clean-room parsing of the safetensors format (Apache-2.0 license).
 * No code copied from safetensors; implementation based on public spec.
 * 
 * Format: 8-byte LE uint64 header_len + JSON header + padding to 8-byte alignment + tensor data
 * 
 * @module safetensors
 */

const HEADER_ALIGNMENT = 8;

const fs = await import('fs');

/**
 * Parse safetensors from a file path or buffer.
 * 
 * @param {string|Buffer} input - File path or Buffer containing safetensors data
 * @param {Object} [opts] - Options
 * @param {number} [opts.maxHeaderBytes=104857600] - Maximum header bytes to read
 * @returns {Object} Parsed tensor metadata
 * @throws {Error} On invalid magic, invalid JSON, or out-of-bounds offsets
 */
export function parseSafetensors(input, opts = {}) {
  const { maxHeaderBytes = 104857600 } = opts;
  
  let buffer;
  let fileSize = 0;
  let filePath = null;
  
  if (Buffer.isBuffer(input)) {
    buffer = input;
    fileSize = buffer.length;
  } else if (typeof input === 'string') {
    filePath = input;
    const fstat = fs.statSync(filePath);
    fileSize = fstat.size;
    buffer = fs.readFileSync(filePath, { flag: 'r' });
  } else {
    throw new Error('parseSafetensors: input must be a file path string or Buffer');
  }
  
  // Validate minimum size for magic + header length
  if (buffer.length < 16) {
    throw new Error('parseSafetensors: file/buffer too short');
  }
  
  // Read magic (first 8 bytes should be header_len that starts a reasonable JSON)
  // The format is: 8-byte LE uint64 header_len, then JSON header
  const headerLen = Number(buffer.readBigUInt64LE(0));
  
  if (headerLen <= 0) {
    throw new Error(`parseSafetensors: invalid header length: ${headerLen}`);
  }
  
  if (headerLen > maxHeaderBytes) {
    throw new Error(`parseSafetensors: header too large: ${headerLen} > ${maxHeaderBytes}`);
  }
  
  // Total header size = 8 (length field) + headerLen
  const totalHeaderSize = 8 + headerLen;
  
  if (totalHeaderSize > buffer.length) {
    throw new Error(`parseSafetensors: header extends beyond buffer (${totalHeaderSize} > ${buffer.length})`);
  }
  
  // Read and parse JSON header
  const headerJson = buffer.toString('utf8', 8, 8 + headerLen);
  
  let parsedHeader;
  try {
    parsedHeader = JSON.parse(headerJson);
  } catch (e) {
    throw new Error(`parseSafetensors: invalid JSON in header: ${e.message}`);
  }
  
  // Extract metadata and tensors
  const metadata = {};
  const tensors = [];
  const dataSize = buffer.length - totalHeaderSize;
  
  let currentOffset = totalHeaderSize;
  
  for (const [name, info] of Object.entries(parsedHeader)) {
    if (name === '__metadata__') {
      // Store metadata separately
      Object.assign(metadata, info);
      continue;
    }
    
    if (!info.dtype || !info.shape || info.data_offsets === undefined) {
      throw new Error(`parseSafetensors: tensor "${name}" missing required fields`);
    }
    
    const [start, end] = info.data_offsets;
    
    // Validate offsets (relative to start of tensor data section)
    if (start < 0 || end < start || end > dataSize) {
      throw new Error(`parseSafetensors: tensor "${name}" has invalid offsets: [${start}, ${end}]`);
    }
    
    // Validate shape
    if (!Array.isArray(info.shape) || info.shape.some(s => s < 0)) {
      throw new Error(`parseSafetensors: tensor "${name}" has invalid shape`);
    }
    
    tensors.push({
      name,
      dtype: info.dtype,
      shape: info.shape,
      start: totalHeaderSize + start,
      end: totalHeaderSize + end,
      bytes: end - start
    });
    
    // Track padding for next tensor
    const tensorDataSize = end - start;
    currentOffset = end;
  }
  
  // Check for truncation (if we're dealing with a file and couldn't read it all)
  const truncated = filePath && buffer.length < fileSize;
  
  return {
    headerLength: totalHeaderSize,
    metadata,
    tensors,
    dataSize,
    truncated,
    filePath: filePath || undefined
  };
}

/**
 * Generate a compact JSON-friendly summary of a safetensors file.
 * 
 * @param {string|Buffer} input - File path or Buffer containing safetensors data
 * @returns {Object} Summary with tensor count, dtypes histogram, total bytes/elements
 */
export function safetensorsSummary(input) {
  const parsed = parseSafetensors(input);
  
  // Build dtype histogram
  const dtypeHistogram = {};
  for (const t of parsed.tensors) {
    dtypeHistogram[t.dtype] = (dtypeHistogram[t.dtype] || 0) + 1;
  }
  
  // Calculate totals
  const totalBytes = parsed.tensors.reduce((sum, t) => sum + t.bytes, 0);
  const totalElements = parsed.tensors.reduce((sum, t) => {
    return sum + t.shape.reduce((a, b) => a * b, 1);
  }, 0);
  
  const filePath = typeof input === 'string' ? input : undefined;
  
  return {
    tensorCount: parsed.tensors.length,
    metadataCount: Object.keys(parsed.metadata).filter(k => k !== '__metadata__').length,
    dtypeHistogram,
    totalBytes,
    totalElements,
    fileName: filePath ? filePath.split('/').pop() : undefined
  };
}