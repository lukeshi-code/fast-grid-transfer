'use strict';

// The header fits entirely in the first 16 MiB RaptorQ block.
function parseGridHeader(bytes, requireV4 = false) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 16 || view.getUint32(0) !== 0x46475332) throw new Error('Invalid FGS2 header');
  const version = bytes[4] || 1;
  const flags = bytes[5];
  const nameStart = version >= 3 ? 48 : 16;
  const start = nameStart + view.getUint16(6, true);
  const hashLength = version >= 3 ? view.getUint32(12, true) : 0;
  if (start > bytes.length || version > 4 || (requireV4 && version !== 4) ||
      (version === 4 && ((flags & ~12) || hashLength !== 32)) ||
      (hashLength !== 0 && hashLength !== 32)) throw new Error('Invalid FGS2 metadata');
  return {
    name: new TextDecoder().decode(bytes.subarray(nameStart, start)) || 'file.bin',
    size: view.getUint32(8, true),
    gzip: version === 4 && !!(flags & 8),
    sha256: hashLength ? bytes.subarray(16, 48) : null,
    start
  };
}

if (typeof module !== 'undefined') module.exports = parseGridHeader;
