import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import {
  API_ERROR_CODES,
  CleanupError,
  DeadlineError,
  FetchError,
  RetryError,
  StreamTooLargeError,
  apiError,
  backoffMs,
  cleanup,
  createKeyedSerializer,
  createSerializer,
  errorDiagnostic,
  fetchChecked,
  isRetryableFetchError,
  logEvent,
  mapWithConcurrency,
  readBodyCapped,
  readStreamBounded,
  retry,
  singleFlight,
  sleep,
  throwIfNotOk,
  withTimeout,
} from "../worker/src/lib/reliable.ts";
import { ApiError } from "../worker/src/types.ts";

const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("withTimeout", () => {
  test("returns the result and leaves no timer behind", async () => {
    const before = timers();
    assert.equal(await withTimeout(Promise.resolve(7), 60_000, "quick"), 7);
    assert.equal(await withTimeout(async (signal) => (signal.aborted ? 0 : 8), 60_000, "quick fn"), 8);
    assert.equal(timers(), before, "the deadline timer is cleared on settle");
  });

  test("fails with a named DeadlineError and aborts the work's signal", async () => {
    let seen: AbortSignal | undefined;
    const started = Date.now();
    const err = await withTimeout((signal) => {
      seen = signal;
      return new Promise<never>(() => {});
    }, 30, "load profile").catch((e: unknown) => e);
    assert.ok(err instanceof DeadlineError);
    assert.equal(err.label, "load profile");
    assert.equal(err.ms, 30);
    assert.match(err.message, /load profile: no result within 30 ms/);
    assert.equal(seen?.aborted, true);
    assert.equal(seen?.reason, err);
    assert.ok(Date.now() - started < 1000);
  });

  test("a result racing the deadline settles once, and a late rejection is not unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      for (let i = 0; i < 20; i++) {
        const out = await withTimeout(delay(5).then(() => "value"), 5, "race").catch((e: unknown) => e);
        assert.ok(out === "value" || out instanceof DeadlineError, `got ${String(out)}`);
      }
      // Rejects after the deadline: dropped, not unhandled.
      const late = withTimeout(delay(30).then(() => Promise.reject(new Error("late"))), 5, "late reject");
      await assert.rejects(late, DeadlineError);
      await delay(50);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a synchronous throw rejects, the caller's signal aborts, bad deadlines are refused", async () => {
    await assert.rejects(
      withTimeout(() => {
        throw new Error("boom");
      }, 1000, "sync"),
      /boom/,
    );
    const ac = new AbortController();
    const p = withTimeout(() => new Promise<never>(() => {}), 60_000, "caller abort", { signal: ac.signal });
    ac.abort(new Error("stop"));
    await assert.rejects(p, /stop/);
    assert.throws(() => withTimeout(Promise.resolve(1), 0, "zero"), RangeError);
    assert.throws(() => withTimeout(Promise.resolve(1), Number.NaN, "nan"), RangeError);
  });

  test("sleep ends early on abort", async () => {
    const ac = new AbortController();
    const started = Date.now();
    const p = sleep(60_000, ac.signal);
    setTimeout(() => ac.abort(new Error("woken")), 10);
    await assert.rejects(p, /woken/);
    assert.ok(Date.now() - started < 1000);
  });
});

describe("cleanup", () => {
  test("runs every step newest first, despite failures and a hung step, and names the failures", async () => {
    const order: string[] = [];
    let hungSignal: AbortSignal | undefined;
    const stack = cleanup({ timeoutMs: 50, label: "teardown" });
    stack.defer(() => void order.push("remove profile"), "remove profile");
    stack.defer(() => {
      order.push("kill chrome");
      throw new Error("ESRCH");
    }, "kill chrome");
    stack.defer((signal) => {
      order.push("dispose worker");
      hungSignal = signal;
      return new Promise(() => {});
    }, "dispose worker");
    stack.defer(async () => {
      order.push("close client");
      throw new Error("socket closed");
    }, "close client", { timeoutMs: 1000 });
    assert.equal(stack.size, 4);
    const started = Date.now();
    const err = await stack.run().catch((e: unknown) => e);
    assert.ok(Date.now() - started < 1000, "a hung step is bounded by its timeout");
    assert.deepEqual(order, ["close client", "dispose worker", "kill chrome", "remove profile"]);
    assert.ok(err instanceof CleanupError);
    assert.ok(err instanceof AggregateError);
    assert.deepEqual(err.failed, ["close client", "dispose worker", "kill chrome"]);
    assert.equal(err.errors.length, 3);
    assert.ok(err.errors[1] instanceof DeadlineError);
    assert.match(err.message, /teardown failed: close client: socket closed; dispose worker: .*no result within 50 ms; kill chrome: ESRCH/);
    assert.equal(hungSignal?.aborted, true);
    assert.equal(stack.size, 0);
    await stack.run(); // nothing left: no error
  });

  test("concurrent runs share one pass and each step runs once; steps deferred during a run also run", async () => {
    const stack = cleanup();
    let runs = 0;
    stack.defer(() => {
      runs++;
      stack.defer(() => void runs++, "added during run");
    }, "once");
    const [a, b] = [stack.run(), stack.run()];
    assert.equal(a, b);
    await a;
    assert.equal(runs, 2);
  });

  test("Symbol.asyncDispose runs the stack, and `await using` works where the runtime supports it", async () => {
    const order: string[] = [];
    const stack = cleanup();
    stack.defer(() => void order.push("a"), "a");
    await stack[Symbol.asyncDispose]();
    assert.deepEqual(order, ["a"]);

    // `await using` is syntax: Node 24 (CI) and workerd parse it; Node 22 does not, so the check is built at runtime.
    let body: (c: typeof cleanup, out: string[]) => Promise<void>;
    try {
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => typeof body;
      body = new AsyncFunction("cleanup", "out", `{ await using s = cleanup(); s.defer(() => out.push("disposed"), "d"); out.push("body"); }`);
    } catch (err) {
      assert.ok(err instanceof SyntaxError);
      return;
    }
    const out: string[] = [];
    await body(cleanup, out);
    assert.deepEqual(out, ["body", "disposed"]);
  });
});

describe("retry", () => {
  test("retries retryable errors with backoff, then returns", async () => {
    const delays: number[] = [];
    let calls = 0;
    const out = await retry(
      async ({ attempt }) => {
        calls++;
        if (attempt < 3) throw new Error(`flake ${attempt}`);
        return "ok";
      },
      { attempts: 5, baseMs: 4, maxMs: 6, retryOn: () => true, label: "flaky", random: () => 0.5, onRetry: ({ delayMs }) => delays.push(delayMs) },
    );
    assert.equal(out, "ok");
    assert.equal(calls, 3);
    assert.deepEqual(delays, [2, 3]); // full jitter at 0.5 of caps 4, then min(6, 8)
  });

  test("backoff caps: exponential, bounded by maxMs, full jitter in [0, cap)", () => {
    assert.deepEqual([1, 2, 3, 4, 5].map((n) => backoffMs(n, { baseMs: 100, maxMs: 1000, jitter: false })), [100, 200, 400, 800, 1000]);
    for (let i = 0; i < 50; i++) {
      const d = backoffMs(3, { baseMs: 100, maxMs: 1000 });
      assert.ok(d >= 0 && d < 400);
    }
  });

  test("a non-retryable error stops at once and keeps its cause", async () => {
    const cause = new ApiError(404, "agent_not_found", "no agent");
    let calls = 0;
    const err = await retry(async () => {
      calls++;
      throw cause;
    }, { attempts: 5, retryOn: (e) => !(e instanceof ApiError), label: "lookup" }).catch((e: unknown) => e);
    assert.ok(err instanceof RetryError);
    assert.equal(err.reason, "not_retryable");
    assert.equal(err.attempts, 1);
    assert.equal(err.cause, cause);
    assert.equal(calls, 1);
  });

  test("exhausted attempts keep the last cause and the count", async () => {
    const err = await retry(async ({ attempt }) => {
      throw new Error(`fail ${attempt}`);
    }, { attempts: 3, baseMs: 1, retryOn: () => true, label: "push" }).catch((e: unknown) => e);
    assert.ok(err instanceof RetryError);
    assert.equal(err.reason, "exhausted");
    assert.equal(err.attempts, 3);
    assert.equal((err.cause as Error).message, "fail 3");
    assert.match(err.message, /push: failed after 3 attempts: fail 3/);
  });

  test("an abort mid-backoff ends the wait at once", async () => {
    const ac = new AbortController();
    let calls = 0;
    const started = Date.now();
    const p = retry(async () => {
      calls++;
      throw new Error("503");
    }, { attempts: 5, baseMs: 60_000, jitter: false, retryOn: () => true, signal: ac.signal, label: "outbox" });
    setTimeout(() => ac.abort(new Error("shutting down")), 20);
    const err = await p.catch((e: unknown) => e);
    assert.ok(Date.now() - started < 1000);
    assert.ok(err instanceof RetryError);
    assert.equal(err.reason, "aborted");
    assert.equal(err.attempts, 1);
    assert.equal((err.cause as Error).message, "503");
    assert.equal(calls, 1);
  });

  test("an already-aborted signal runs nothing; attempts must be >= 1", async () => {
    const err = await retry(async () => 1, { attempts: 3, retryOn: () => true, signal: AbortSignal.abort(new Error("gone")), label: "x" }).catch((e: unknown) => e);
    assert.ok(err instanceof RetryError);
    assert.equal(err.attempts, 0);
    assert.equal((err.cause as Error).message, "gone");
    await assert.rejects(retry(async () => 1, { attempts: 0, retryOn: () => true, label: "x" }), RangeError);
  });
});

describe("fetchChecked", () => {
  let server: Server;
  let base = "";
  const open = new Set<ServerResponse>();

  before(async () => {
    server = createServer((req, res) => {
      open.add(res);
      res.on("close", () => open.delete(res));
      const path = new URL(req.url ?? "/", "http://x").pathname;
      switch (path) {
        case "/json":
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ hello: "world" }));
          return;
        case "/error-json":
          res.writeHead(402, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Insufficient credits", code: 402 } }));
          return;
        case "/error-stalled":
          // Headers and a few bytes, then nothing: the OpenRouter error-body stall.
          res.writeHead(500, { "content-type": "text/plain" });
          res.write("upstream exploded");
          return;
        case "/error-huge":
          res.writeHead(503, { "content-type": "text/plain" });
          res.end("x".repeat(100_000));
          return;
        case "/big-length":
          res.writeHead(200, { "content-length": "50000" }).end("y".repeat(50_000));
          return;
        case "/big-chunked":
          res.writeHead(200, { "content-type": "text/plain" });
          for (let i = 0; i < 20; i++) res.write("z".repeat(1000));
          res.end();
          return;
        case "/stall":
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("partial");
          return;
        case "/stream":
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("data: 1\n\n");
          setTimeout(() => res.end("data: 2\n\n"), 150);
          return;
        case "/not-found":
          res.writeHead(404).end("nope");
          return;
        default:
          res.writeHead(500).end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    for (const res of open) res.destroy();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  test("reads a good body", async () => {
    const res = await fetchChecked(`${base}/json`, { timeoutMs: 5000, maxBytes: 1000, label: "json" });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { hello: "world" });
    assert.equal(res.text(), '{"hello":"world"}');
  });

  test("an error status is reported with a diagnostic from the JSON body", async () => {
    const err = await fetchChecked(`${base}/error-json`, { timeoutMs: 5000, maxBytes: 1000, label: "openrouter generation" }).catch((e: unknown) => e);
    assert.ok(err instanceof FetchError);
    assert.equal(err.kind, "status");
    assert.equal(err.status, 402);
    assert.equal(err.diagnostic, "Insufficient credits");
    assert.equal(err.retryable, false);
    assert.match(err.message, /openrouter generation: HTTP 402: Insufficient credits/);
  });

  test("a stalled error body does not hold the caller: the status comes back after errorBodyTimeoutMs", async () => {
    const started = Date.now();
    const err = await fetchChecked(`${base}/error-stalled`, { timeoutMs: 10_000, maxBytes: 1000, label: "stalled", errorBodyTimeoutMs: 100 }).catch((e: unknown) => e);
    const took = Date.now() - started;
    assert.ok(err instanceof FetchError);
    assert.equal(err.kind, "status");
    assert.equal(err.status, 500);
    assert.equal(err.retryable, true);
    assert.equal(err.body, "upstream exploded");
    assert.equal(err.diagnostic, "upstream exploded");
    assert.match(err.message, /HTTP 500: upstream exploded \(error body incomplete after 100 ms\)/);
    assert.ok(took < 2000, `took ${took} ms`);
  });

  test("an error body is capped small", async () => {
    const err = await fetchChecked(`${base}/error-huge`, { timeoutMs: 5000, maxBytes: 1000, label: "huge error", errorBodyBytes: 64 }).catch((e: unknown) => e);
    assert.ok(err instanceof FetchError);
    assert.equal(err.status, 503);
    assert.equal(err.body?.length, 64);
  });

  test("an oversized body fails as too_large, by Content-Length or while reading", async () => {
    for (const path of ["/big-length", "/big-chunked"]) {
      const err = await fetchChecked(`${base}${path}`, { timeoutMs: 5000, maxBytes: 10_000, label: "big" }).catch((e: unknown) => e);
      assert.ok(err instanceof FetchError, path);
      assert.equal(err.kind, "too_large", path);
      assert.equal(err.retryable, false);
    }
  });

  test("a stalled good body hits the deadline as kind timeout", async () => {
    const started = Date.now();
    const err = await fetchChecked(`${base}/stall`, { timeoutMs: 100, maxBytes: 1000, label: "stall" }).catch((e: unknown) => e);
    assert.ok(err instanceof FetchError);
    assert.equal(err.kind, "timeout");
    assert.ok(err.cause instanceof DeadlineError);
    assert.ok(Date.now() - started < 2000);
    assert.ok(isRetryableFetchError(err));
  });

  test("a transport error keeps the original error as cause, and URL credentials are masked", async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const err = await fetchChecked(`http://127.0.0.1:${port}/x?api_key=sk-test-not-real`, { timeoutMs: 5000, maxBytes: 10, label: "camelfs daemon" }).catch((e: unknown) => e);
    assert.ok(err instanceof FetchError);
    assert.equal(err.kind, "transport");
    assert.ok(err.cause instanceof Error);
    assert.doesNotMatch(err.message, /sk-test-not-real/);
    assert.doesNotMatch(err.url, /sk-test-not-real/);
  });

  test("okStatuses widens success; the caller's signal aborts with kind aborted", async () => {
    const res = await fetchChecked(`${base}/not-found`, { timeoutMs: 5000, maxBytes: 100, label: "probe", okStatuses: [200, 404] });
    assert.equal(res.status, 404);
    assert.equal(res.text(), "nope");
    const ac = new AbortController();
    const p = fetchChecked(`${base}/stall`, { timeoutMs: 10_000, maxBytes: 100, label: "abort", init: { signal: ac.signal } });
    setTimeout(() => ac.abort(new Error("caller gone")), 30);
    const err = await p.catch((e: unknown) => e);
    assert.ok(err instanceof FetchError);
    assert.equal(err.kind, "aborted");
  });

  test("stream: true returns the body unread, and the deadline no longer applies to it", async () => {
    const res = await fetchChecked(`${base}/stream`, { timeoutMs: 50, label: "events", stream: true });
    assert.ok(res instanceof Response);
    assert.equal(res.bodyUsed, false);
    assert.equal(await res.text(), "data: 1\n\ndata: 2\n\n"); // the server ends after 150 ms, past the 50 ms deadline
  });

  test("a fetch that ignores its signal, or a body that never ends, still meets the deadline", async () => {
    const neverFetch = () => new Promise<Response>(() => {});
    const err1 = await fetchChecked("https://example.test/a", { timeoutMs: 30, maxBytes: 10, label: "stub", fetch: neverFetch }).catch((e: unknown) => e);
    assert.ok(err1 instanceof FetchError);
    assert.equal(err1.kind, "timeout");

    const stalledBody = () =>
      Promise.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); } }), { status: 502 }));
    const err2 = await fetchChecked("https://example.test/b", { timeoutMs: 5000, maxBytes: 10, label: "stub2", fetch: stalledBody, errorBodyTimeoutMs: 30 }).catch((e: unknown) => e);
    assert.ok(err2 instanceof FetchError);
    assert.equal(err2.status, 502);
    assert.equal(err2.body, "{");
  });

  test("throwIfNotOk and readBodyCapped work on a Response already in hand", async () => {
    await throwIfNotOk(new Response("fine"), { label: "held" });
    const err = await throwIfNotOk(Response.json({ error: { message: "quota" } }, { status: 429 }), { label: "held" }).catch((e: unknown) => e);
    assert.ok(err instanceof FetchError);
    assert.equal(err.kind, "status");
    assert.equal(err.status, 429);
    assert.equal(err.diagnostic, "quota");
    assert.equal(err.retryable, true);
    assert.deepEqual(await readBodyCapped(new Response("abc"), 3, { label: "held" }), new TextEncoder().encode("abc"));
    const big = await readBodyCapped(new Response("abcd"), 3, { label: "held" }).catch((e: unknown) => e);
    assert.ok(big instanceof FetchError);
    assert.equal(big.kind, "too_large");
  });

  test("errorDiagnostic reads the usual error shapes", () => {
    assert.equal(errorDiagnostic('{"error":"bad key"}'), "bad key");
    assert.equal(errorDiagnostic('{"error":{"message":"rate limited"}}'), "rate limited");
    assert.equal(errorDiagnostic('{"detail":"nope"}'), "nope");
    assert.equal(errorDiagnostic("<html>\n  Bad   Gateway</html>"), "<html> Bad Gateway</html>");
    assert.equal(errorDiagnostic(""), undefined);
  });
});

describe("singleFlight", () => {
  test("concurrent callers share one call per key", async () => {
    const flight = singleFlight<string, number>();
    let calls = 0;
    const work = () => delay(10).then(() => ++calls);
    const [a, b, c] = await Promise.all([flight.run("k", work), flight.run("k", work), flight.run("other", work)]);
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.equal(calls, 2);
    assert.equal(flight.size, 0);
  });

  test("a failure is shared, then cleared so the next call runs again", async () => {
    const flight = singleFlight<string, string>();
    let calls = 0;
    const failing = async () => {
      calls++;
      await delay(5);
      throw new Error("prices unavailable");
    };
    const results = await Promise.allSettled([flight.run("prices", failing), flight.run("prices", failing)]);
    assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected"]);
    assert.equal(calls, 1);
    assert.equal(flight.has("prices"), false);
    assert.equal(await flight.run("prices", async () => "ok"), "ok");
    // A synchronous throw is not stored either.
    await assert.rejects(flight.run("sync", () => {
      throw new Error("sync");
    }), /sync/);
    assert.equal(flight.size, 0);
  });
});

describe("logEvent and apiError", () => {
  test("logEvent writes one redacted JSON line", (t) => {
    const lines: string[] = [];
    t.mock.method(console, "log", (line: string) => void lines.push(line));
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    logEvent("fetch_failed", {
      event: "ignored",
      url: "https://user:pw@api.example.test/v1?api_key=sk-test-not-real&page=2",
      apiKey: "sk-test-not-real",
      headers: { Authorization: "Bearer sk-test-not-real" },
      error: new RetryError("push", 3, "exhausted", new Error("HTTP 503")),
      big: 10n,
    });
    logEvent("odd", { circular });
    assert.equal(lines.length, 2);
    assert.doesNotMatch(lines[0], /sk-test-not-real|pw@/);
    const parsed = JSON.parse(lines[0]);
    assert.equal(Object.keys(parsed)[0], "event");
    assert.equal(parsed.event, "fetch_failed");
    assert.equal(parsed.apiKey, "***");
    assert.equal(parsed.headers.Authorization, "***");
    assert.match(parsed.url, /page=2/);
    assert.equal(parsed.error.name, "RetryError");
    assert.equal(parsed.error.attempts, 3);
    assert.equal(parsed.error.cause.message, "HTTP 503");
    assert.equal(parsed.big, "10");
    assert.equal(JSON.parse(lines[1]).event, "odd");
  });

  test("apiError takes its status from the registry", () => {
    const err = apiError("agent_not_found", "No agent 'x'");
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 404);
    assert.equal(err.code, "agent_not_found");
    assert.equal(apiError("model_retired", "gone", { replacement: "m2" }).replacement, "m2");
    assert.equal(API_ERROR_CODES.rate_limited.retryable, true);
  });
});

describe("readStreamBounded", () => {
  test("reads null/within-cap streams and rejects declared or streamed overflows", async () => {
    assert.deepEqual(await readStreamBounded(null, null, 10), new Uint8Array());
    assert.deepEqual(await readStreamBounded(new Response("ok").body, "2", 2), new TextEncoder().encode("ok"));

    let cancelled = false;
    const declaredBody = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const declaredErr = await readStreamBounded(declaredBody, "11", 10).catch((e: unknown) => e);
    assert.ok(declaredErr instanceof StreamTooLargeError);
    assert.equal(declaredErr.declaredBytes, 11);
    assert.equal(cancelled, true);

    let pulls = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(6));
      },
    });
    const streamErr = await readStreamBounded(hugeStream, null, 10).catch((e: unknown) => e);
    assert.ok(streamErr instanceof StreamTooLargeError);
    assert.equal(streamErr.declaredBytes, undefined);
    assert.ok(pulls <= 2, `kept pulling: ${pulls}`);

    const ac = new AbortController();
    const stalled = new ReadableStream<Uint8Array>({ start() {} });
    const p = readStreamBounded(stalled, null, 100, ac.signal);
    ac.abort(new Error("stop stream"));
    await assert.rejects(p, /stop stream/);
  });
});

describe("mapWithConcurrency and serializers", () => {
  test("mapWithConcurrency preserves order and enforces concurrency limit", async () => {
    assert.deepEqual(await mapWithConcurrency([], 3, async () => 1), []);
    let active = 0;
    let maxActive = 0;
    const out = await mapWithConcurrency([10, 20, 30, 40, 50], 2, async (item, index) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await delay(index === 0 ? 15 : 5);
      active--;
      return item + index;
    });
    assert.deepEqual(out, [10, 21, 32, 43, 54]);
    assert.ok(maxActive <= 2, `maxActive=${maxActive}`);
  });

  test("createSerializer and createKeyedSerializer serialize chains and recover after failure", async () => {
    const serial = createSerializer();
    const order: string[] = [];
    const first = serial.run(async () => {
      await delay(10);
      order.push("first-fail");
      throw new Error("boom");
    });
    const second = serial.run(async () => {
      order.push("second");
      return 42;
    });
    await assert.rejects(first, /boom/);
    assert.equal(await second, 42);
    assert.deepEqual(order, ["first-fail", "second"]);

    const keyed = createKeyedSerializer<string>();
    const events: string[] = [];
    const a1 = keyed.run("a", async () => {
      events.push("a1:start");
      await delay(15);
      events.push("a1:end");
      throw new Error("a1");
    });
    const b1 = keyed.run("b", async () => {
      events.push("b1");
    });
    const a2 = keyed.run("a", async () => {
      events.push("a2");
      return "ok";
    });
    assert.equal(keyed.has("a"), true);
    assert.equal(keyed.has("b"), true);
    await b1;
    await assert.rejects(a1, /a1/);
    assert.equal(keyed.has("a"), true);
    assert.equal(await a2, "ok");
    assert.equal(keyed.has("a"), false);
    assert.equal(keyed.size, 0);
    assert.ok(events.indexOf("b1") < events.indexOf("a2"), `expected b1 before a2: ${events}`);
    assert.ok(events.indexOf("a1:end") < events.indexOf("a2"), `expected a1 before a2: ${events}`);
  });
});
