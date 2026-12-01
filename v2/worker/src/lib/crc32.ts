import * as zlib from "node:zlib";

/**
 * CRC-32 (IEEE), as PNG chunks use. workerd's `node:zlib` has a native `crc32`; runtimes whose
 * `node:zlib` lacks it (celld implements only the synchronous gzip and deflate functions) get this
 * table-driven copy, which returns the same value.
 */
const TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Table(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const native = (zlib as { crc32?: (data: Uint8Array) => number }).crc32;

export const crc32: (bytes: Uint8Array) => number = typeof native === "function" ? (bytes) => native(bytes) : crc32Table;
export { crc32Table as crc32Portable };
