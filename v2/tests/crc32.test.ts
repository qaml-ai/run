import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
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

test("crc32.ts has no static node:zlib import (it costs every cold isolate that loads it ~10 ms)", () => {
  const source = readFileSync(new URL("../worker/src/lib/crc32.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*import\b[^;]*["'](node:)?zlib["']/m);
});
