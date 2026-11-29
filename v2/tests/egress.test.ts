import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EGRESS_DEADLINES,
  fetchWithDeadline,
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

describe("fetchWithDeadline", () => {
  it("adds a deadline signal to every request and keeps the caller's own abort", async () => {
    const seen: Array<AbortSignal | null | undefined> = [];
    const base: typeof fetch = async (_input, init) => {
      seen.push(init?.signal);
      return new Response("ok");
    };
    const controller = new AbortController();
    const bounded = fetchWithDeadline(10_000, base, controller.signal);
    await bounded("https://example.test/a");
    await bounded("https://example.test/b", { method: "POST" });
    assert.equal(seen.length, 2);
    for (const s of seen) assert.ok(s instanceof AbortSignal && !s.aborted);
    controller.abort();
    for (const s of seen) assert.equal(s!.aborted, true, "the caller's abort reaches every request");
  });

  it("times out a hung server instead of waiting", async () => {
    const hung: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    const bounded = fetchWithDeadline(30, hung);
    // AbortSignal.timeout's timer does not keep Node's loop alive; hold it open until the deadline fires.
    const keepAlive = setTimeout(() => {}, 5_000);
    try {
      await assert.rejects(bounded("https://example.test/hang"), (err: Error) => err.name === "TimeoutError");
    } finally {
      clearTimeout(keepAlive);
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
