/**
 * AgentCore pagination tokens: every cursor the store can emit decodes to the same position (numbers only need to
 * be finite, strings may be any UTF-8), and anything else is refused as invalid_token.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { decodeCursor, decodeToken, encodeCursor, encodeOffset } from "../worker/src/compat/agentcore/cursor.ts";

test("cursors round-trip for every position the store emits, and malformed tokens are refused", () => {
  const MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
  const numbers = [0, 1, MAX_MS, Number.MAX_SAFE_INTEGER, 1e16, -5, 2 ** 53 + 2];
  for (const a of numbers) for (const b of [0, 1, 123_456_789, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(decodeCursor("events", encodeCursor("events", [a, b]), ["n", "n"]), [a, b]);
  }
  for (const str of ["user-1", "ação ✓ 🐪", "a".repeat(1024), ""]) {
    assert.deepEqual(decodeCursor("actors", encodeCursor("actors", [str]), ["s"]), [str]);
    assert.deepEqual(decodeCursor("sessions", encodeCursor("sessions", [MAX_MS, str]), ["n", "s"]), [MAX_MS, str]);
  }
  for (const o of [0, 1, 99]) assert.equal(decodeToken(encodeOffset(o)), o);
  assert.equal(decodeCursor("events", undefined, ["n", "n"]), null);
  const bad = [
    "not base64 !!", btoa("not json"), encodeCursor("records", [1, 2]), encodeCursor("events", [1]), encodeCursor("events", ["1", 2]),
    btoa(JSON.stringify({ k: "events", p: [1, null] })), encodeCursor("actors", ["a".repeat(1025)]),
  ];
  for (const token of bad) assert.throws(() => decodeCursor("events", token, ["n", "n"]), /invalid_token/, token);
  assert.throws(() => decodeToken(btoa(JSON.stringify({ o: -1 }))), /invalid_token/);
});
