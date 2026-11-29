import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  boundExecOutput,
  EXEC_OUTPUT_LIMITS,
  execTruncationMarker,
  readResponseTextBounded,
  ResponseTooLargeError,
} from "../worker/src/lib/exec-output.ts";

describe("boundExecOutput", () => {
  it("returns small output untouched", () => {
    const r = boundExecOutput("hello\nworld\n", { headBytes: 8, tailBytes: 8 });
    assert.equal(r.text, "hello\nworld\n");
    assert.equal(r.truncated, false);
    assert.equal(r.bytes, 12);
  });

  it("keeps head and tail around the daemon's marker", () => {
    const input = "0123456789".repeat(10); // 100 bytes
    const r = boundExecOutput(input, { headBytes: 10, tailBytes: 10 });
    assert.equal(r.truncated, true);
    assert.equal(r.bytes, 100);
    assert.equal(r.text, `0123456789${execTruncationMarker(80)}0123456789`);
  });

  it("does not split a multi-byte code point at either cut", () => {
    const input = "é".repeat(50); // 100 bytes, 2 each
    const r = boundExecOutput(input, { headBytes: 7, tailBytes: 7 });
    assert.equal(r.truncated, true);
    assert.ok(!r.text.includes("�"), `replacement char in ${JSON.stringify(r.text)}`);
    assert.ok(r.text.startsWith("ééé"));
    assert.ok(r.text.endsWith("ééé"));
  });

  it("default limits are the daemon's 512 KiB + 512 KiB", () => {
    assert.equal(EXEC_OUTPUT_LIMITS.headBytes, 512 * 1024);
    assert.equal(EXEC_OUTPUT_LIMITS.tailBytes, 512 * 1024);
    const r = boundExecOutput("x".repeat(1024 * 1024));
    assert.equal(r.truncated, false);
    const big = boundExecOutput("x".repeat(1024 * 1024 + 1));
    assert.equal(big.truncated, true);
    assert.ok(big.text.includes("1 bytes omitted"));
  });
});

describe("boundExecOutput with daemon-truncated input", () => {
  it("passes daemon-truncated text through so its marker and omitted count survive", () => {
    const daemon = `${"a".repeat(10)}${execTruncationMarker(4242)}${"b".repeat(10)}`;
    const r = boundExecOutput(daemon, { headBytes: 10, tailBytes: 10 }, true);
    assert.equal(r.text, daemon);
    assert.equal(r.truncated, true);
    assert.equal(r.text.match(/bytes omitted/g)?.length, 1);
    // Without the flag the marker slack would force a second, wrong truncation.
    const again = boundExecOutput(daemon, { headBytes: 10, tailBytes: 10 });
    assert.notEqual(again.text, daemon);
  });
});

describe("readResponseTextBounded", () => {
  it("reads a body under the limit", async () => {
    const res = new Response("abc".repeat(100));
    assert.equal(await readResponseTextBounded(res, 1000), "abc".repeat(100));
  });

  it("fails once the body passes the limit instead of buffering it", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    await assert.rejects(readResponseTextBounded(new Response(stream), 4096), ResponseTooLargeError);
    assert.ok(pulls <= 8, `kept reading: ${pulls} pulls`);
  });
});
