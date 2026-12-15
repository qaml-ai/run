import assert from "node:assert/strict";
import { test } from "node:test";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { scriptWithBytes } from "../codemode-sandbox/src/guest.ts";

async function guest(code: string) {
  const vm = new CodemodeSandbox();
  try {
    const result = await vm.execute(scriptWithBytes(code, false, false));
    if (!result.ok) assert.fail(result.error.message);
    return result.value;
  } finally {
    await vm.close();
  }
}

test("QuickJS UTF-8 codecs handle lone surrogates, view offsets, partial writes and streamed BOMs", async () => {
  const text = "a\0ç雪🐪\ud800!";
  const bytes = new TextEncoder().encode(text);
  assert.deepEqual(await guest(`
    const encoder = new TextEncoder(), decoder = new TextDecoder()
    const bytes = encoder.encode(${JSON.stringify(text)})
    const dest = new Uint8Array(5)
    const counts = encoder.encodeInto("ab🐪", dest)
    const bom = new Uint8Array([239, 187, 191])
    const streamed = [...bom, ...bytes, ...bom].map(b => decoder.decode(Uint8Array.of(b), {stream:true})).join("") + decoder.decode()
    return [[...bytes], decoder.decode(bytes.buffer), decoder.decode(new DataView(bytes.buffer, 2, 5)),
      [...dest], counts, streamed, decoder.decode(bom), new TextDecoder("utf8", {ignoreBOM:true}).decode(bom)]
  `), [[...bytes], text.toWellFormed(), "ç雪", [97, 98, 0, 0, 0], { read: 2, written: 2 }, text.toWellFormed() + "\ufeff", "", "\ufeff"]);
});

test("QuickJS decoder replaces malformed sequences and rejects invalid inputs or fatal errors", async () => {
  const bytes = [0xc0, 0x80, 0xe0, 0x80, 0xed, 0xa0, 0x80, 0xf4, 0x90, 0x80, 0x80, 0xe2, 65, 0xf0, 0x90];
  assert.deepEqual(await guest(`
    const bytes = new Uint8Array(${JSON.stringify(bytes)})
    const errors = [
      () => new TextDecoder("latin1"),
      () => new TextDecoder().decode([1]),
      () => new TextDecoder("utf-8", {fatal:true}).decode(bytes),
      () => new TextEncoder().encodeInto("", [])
    ].map(fn => { try { fn() } catch (error) { return error.name } })
    return [new TextDecoder().decode(bytes), ...errors]
  `), [new TextDecoder().decode(new Uint8Array(bytes)), "RangeError", "TypeError", "TypeError", "TypeError"]);
});

test("QuickJS structuredClone preserves cycles and shared views, rejects unsupported inputs", async () => {
  assert.deepEqual(await guest(`
    const bytes = Uint8Array.of(0, 1, 2, 3)
    const obj = {bytes, view: new DataView(bytes.buffer, 1, 2), map: new Map(), date: new Date(999), re: /a/i}
    obj.map.set(obj, new Set([obj, 3n]))
    const copy = structuredClone(obj)
    copy.view.setUint8(1, 42)
    const errors = [
      () => structuredClone({fn: () => 0}),
      () => structuredClone(Symbol()),
      () => structuredClone(bytes, {transfer: [bytes.buffer]})
    ].map(fn => { try { fn() } catch (error) { return error.name } })
    return [copy !== obj, copy.map.get(copy).has(copy), copy.map.get(copy).has(3n), copy.bytes[2], bytes[2],
      copy.date.getTime(), copy.re.test("A"), ...errors]
  `), [true, true, true, 42, 2, 999, true, "DataCloneError", "DataCloneError", "DataCloneError"]);
});
