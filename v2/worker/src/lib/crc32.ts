/**
 * CRC-32 (IEEE), as PNG chunks use. workerd's `node:zlib` has a native `crc32`, looked up on the first call through
 * `process.getBuiltinModule` (no static `node:zlib` import: loading that module costs every cold isolate that imports
 * this file ~10 ms of startup, measured 2026-12-06). Runtimes without it (no `getBuiltinModule`, or a `node:zlib`
 * without `crc32`: celld implements only the synchronous gzip and deflate functions) get this table-driven copy,
 * which returns the same value.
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

type Crc32 = (bytes: Uint8Array) => number;

let impl: Crc32 | undefined;

function resolveCrc32(): Crc32 {
  const native = (typeof process === "undefined" ? undefined : process.getBuiltinModule?.("node:zlib"))?.crc32;
  return typeof native === "function" ? (bytes) => native(bytes) : crc32Table;
}

export const crc32: Crc32 = (bytes) => (impl ??= resolveCrc32())(bytes);
export { crc32Table as crc32Portable };
