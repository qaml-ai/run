import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { base64ToBytes, bytesToBase64 } from "../worker/src/camelfs/objects.ts";

/**
 * Workspace deltas cross the daemon/Worker boundary as base64 in JSON. The decoder takes the
 * native Buffer path under nodejs_compat (the per-character atob loop cost seconds of DO CPU on a
 * 50 MB delta); its output must match the portable fallback byte for byte.
 */
describe("camelFS base64 codec", () => {
  it("round-trips arbitrary bytes, including zeros, high bytes and non-multiple-of-3 lengths", () => {
    for (const len of [0, 1, 2, 3, 4, 5, 255, 256, 257, 65_537]) {
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = (i * 7919 + 13) & 0xff;
      const b64 = bytesToBase64(bytes);
      assert.equal(b64, Buffer.from(bytes).toString("base64"));
      const back = base64ToBytes(b64);
      assert.equal(back.byteLength, len);
      assert.deepEqual(Buffer.from(back), Buffer.from(bytes));
    }
  });

  it("decodes a 16 MiB payload without a per-byte loop (well under a second)", () => {
    const big = new Uint8Array(16 * 1024 * 1024).fill(0xab);
    const b64 = bytesToBase64(big);
    const t0 = performance.now();
    const back = base64ToBytes(b64);
    const ms = performance.now() - t0;
    assert.equal(back.byteLength, big.byteLength);
    assert.equal(back[12345], 0xab);
    assert.ok(ms < 1000, `decode took ${ms.toFixed(0)} ms`);
  });
});
