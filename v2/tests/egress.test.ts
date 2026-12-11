import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EGRESS_DEADLINES,
  readResponseBytesBounded,
  ResponseTooLargeError,
  withDeadline,
} from "../worker/src/lib/egress.ts";

describe("withDeadline", () => {
  it("aborts after the deadline when the caller never aborts", async () => {
    const signal = withDeadline(20);
    assert.equal(signal.aborted, false);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(signal.aborted, true);
    assert.equal((signal.reason as Error).name, "TimeoutError");
  });

  it("follows the caller's abort when it comes first", () => {
    const controller = new AbortController();
    const signal = withDeadline(10_000, controller.signal);
    assert.equal(signal.aborted, false);
    controller.abort(new Error("caller"));
    assert.equal(signal.aborted, true);
    assert.equal((signal.reason as Error).message, "caller");
  });

  it("every class has a deadline well under a Worker's wall limit", () => {
    for (const [name, value] of Object.entries(EGRESS_DEADLINES)) {
      if (!name.endsWith("Ms")) continue;
      assert.ok(value > 0 && value <= 5 * 60_000, `${name}=${value}`);
    }
  });
});

describe("readResponseBytesBounded", () => {
  it("reads a body under the limit", async () => {
    const bytes = await readResponseBytesBounded(new Response(new Uint8Array([1, 2, 3])), 10);
    assert.deepEqual([...bytes], [1, 2, 3]);
  });

  it("refuses a declared content-length over the limit before reading", async () => {
    const res = new Response(new Uint8Array(10), { headers: { "content-length": "10000" } });
    await assert.rejects(readResponseBytesBounded(res, 100), ResponseTooLargeError);
  });

  it("stops a stream that passes the limit", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    await assert.rejects(readResponseBytesBounded(new Response(stream), 4096), ResponseTooLargeError);
    assert.ok(pulls <= 8, `kept reading: ${pulls} pulls`);
  });
});
