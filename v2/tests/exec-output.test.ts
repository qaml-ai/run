import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EXEC_OUTPUT_LIMITS,
  readResponseTextBounded,
  ResponseTooLargeError,
} from "../worker/src/lib/exec-output.ts";

describe("EXEC_OUTPUT_LIMITS", () => {
  it("default limits are the daemon's 512 KiB + 512 KiB", () => {
    assert.equal(EXEC_OUTPUT_LIMITS.headBytes, 512 * 1024);
    assert.equal(EXEC_OUTPUT_LIMITS.tailBytes, 512 * 1024);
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
