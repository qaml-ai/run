import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { crc32 as zlibCrc32 } from "node:zlib";
import { crc32, crc32Portable } from "../worker/src/lib/crc32.ts";

test("the portable CRC-32 matches node:zlib for runtimes without it", () => {
  for (const size of [0, 1, 13, 4096, 100_003]) {
    const bytes = new Uint8Array(randomBytes(size));
    assert.equal(crc32Portable(bytes), zlibCrc32(bytes), `size ${size}`);
    assert.equal(crc32(bytes), zlibCrc32(bytes), `size ${size}`);
  }
  assert.equal(crc32Portable(new TextEncoder().encode("IEND")), 0xae426082);
});
