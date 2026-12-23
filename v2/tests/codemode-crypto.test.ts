import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { test } from "node:test";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { newCryptoSeed } from "../codemode-sandbox/src/crypto.ts";
import { scriptWithBytes } from "../codemode-sandbox/src/guest.ts";

async function guest(code: string, seed?: number[] | null) {
  const vm = new CodemodeSandbox();
  try {
    const result = await vm.execute(scriptWithBytes(code, false, false, [], [], seed));
    if (!result.ok) assert.fail(result.error.stack ?? result.error.message);
    return result.value;
  } finally {
    await vm.close();
  }
}

test("the host gets 256 bits from Web Crypto and never falls back to Math.random", t => {
  t.mock.method(Math, "random", () => assert.fail("insecure random source"));
  const source = t.mock.method(crypto, "getRandomValues", (words: Uint32Array) => words.fill(0xffffffff));
  assert.deepEqual(newCryptoSeed(), Array(8).fill(0xffffffff));
  assert.equal(source.mock.callCount(), 1);
  source.mock.mockImplementation(() => { throw new Error("entropy unavailable"); });
  assert.throws(() => newCryptoSeed(), /entropy unavailable/);
});

test("the guest stream matches Node ChaCha20 across partial blocks, UUIDs and replays", async () => {
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
  const seed = Array.from({ length: 8 }, (_, i) => key.readUInt32LE(i * 4));
  const stream = createCipheriv("chacha20", key, Buffer.alloc(16)).update(Buffer.alloc(192));
  const code = `
    const read = n => crypto.getRandomValues(new Uint8Array(n)).toHex()
    return read(61) + crypto.randomUUID().replaceAll("-", "") + read(0) + read(115)
  `;
  stream[61 + 6] = (stream[61 + 6] & 15) | 64;
  stream[61 + 8] = (stream[61 + 8] & 63) | 128;
  for (let i = 0; i < 2; i++) assert.equal(await guest(code, seed), stream.toString("hex"));
});

test("scripts parked before crypto was installed keep the original globals on replay", async () => {
  assert.deepEqual(await guest("return [typeof crypto, typeof self]", null), ["undefined", "undefined"]);
});

test("QuickJS exposes synchronous crypto without granting file or network access", async () => {
  const run = () => guest(`
    const ids = Array.from({length: 64}, () => crypto.randomUUID())
    return [ids.every(id => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)),
      new Set(ids).size, self === globalThis, self.crypto === crypto, typeof fetch, typeof fs, typeof crypto.subtle, ids[0]]
  `);
  const first = await run(), second = await run();
  for (const result of [first, second]) {
    assert.ok(Array.isArray(result));
    assert.deepEqual(result.slice(0, -1), [true, 64, true, true, "undefined", "undefined", "undefined"]);
  }
  assert.ok(Array.isArray(first) && Array.isArray(second) && first.at(-1) !== second.at(-1));
});

test("getRandomValues fills only the given view and returns the same integer array", async () => {
  assert.deepEqual(await guest(`
    return [Uint8Array, Int8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
      BigInt64Array, BigUint64Array].map(Type => {
      const bytes = new Uint8Array(96).fill(123)
      const view = new Type(bytes.buffer, 16, 64 / Type.BYTES_PER_ELEMENT)
      const same = crypto.getRandomValues(view) === view
      const filled = bytes.slice(16, 80)
      crypto.getRandomValues(view)
      return same && bytes.slice(0, 16).every(x => x === 123) && bytes.slice(80).every(x => x === 123)
        && filled.some(x => x !== 123) && filled.some((x, i) => x !== bytes[i + 16])
    })
  `), Array(9).fill(true));
});

test("getRandomValues enforces the Web Crypto quota per call in bytes and checks view types", async () => {
  assert.deepEqual(await guest(`
    const max = new Uint32Array(16384)
    const over = new Uint32Array(16385)
    const empty = new Uint8Array(0)
    const invalid = [over, new Uint8Array(65537), new Float16Array(2), new Float32Array(2), new Float64Array(1),
      new DataView(empty.buffer), empty.buffer, [], null, undefined]
    const errors = invalid.map(value => {
      try { crypto.getRandomValues(value) } catch (e) { return e.name }
    })
    crypto.getRandomValues(max)
    const first = max.slice()
    return [over.every(n => !n), crypto.getRandomValues(empty) === empty, first.some(Boolean),
      crypto.getRandomValues(max) === max && max.some((n, i) => n !== first[i]), ...errors]
  `), [true, true, true, true, "QuotaExceededError", "QuotaExceededError", "TypeMismatchError",
    "TypeMismatchError", "TypeMismatchError", "TypeMismatchError", "TypeError", "TypeError", "TypeError", "TypeError"]);
});

test("getRandomValues checks the underlying type and length even when properties are shadowed", async () => {
  assert.deepEqual(await guest(`
    const over = new Uint8Array(65537)
    Object.defineProperty(over, "byteLength", {value: 1})
    const float = new Float64Array(2)
    Object.defineProperty(float, Symbol.toStringTag, {value: "Uint8Array"})
    return [over, float].map(array => {
      try { crypto.getRandomValues(array) } catch (e) { return [e instanceof DOMException, e.name] }
    })
  `), [[true, "QuotaExceededError"], [true, "TypeMismatchError"]]);
});
