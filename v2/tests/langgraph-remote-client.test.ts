import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { AgentServerClient } from "../worker/src/compat/langgraph/remote.ts";
import { ApiError } from "../worker/src/types.ts";

const KEY = "lsv2-test-key-not-real";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const client = () => new AgentServerClient("https://agent.example.com/api", KEY, {}, 10);

test("an error answer whose body stalls is reported at once with what arrived, not after the 20 s deadline", async () => {
  let cancelled = false;
  globalThis.fetch = (async () =>
    new Response(new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(new TextEncoder().encode(`upstream broke for ${KEY}`)),
      cancel: () => void (cancelled = true),
    }), { status: 500 })) as typeof fetch;
  const started = Date.now();
  const err = await client().request("GET", "/assistants/search").catch((e: unknown) => e);
  assert.ok(Date.now() - started < 10_000);
  assert.ok(err instanceof ApiError);
  assert.equal(err.code, "source_error");
  assert.match(err.message, /^GET \/assistants\/search returned 500: upstream broke for \[redacted\]/);
  assert.equal(cancelled, true);
});

test("a transport failure is source_unreachable with the original error as cause; 401 and redirects keep their codes", async () => {
  const transport = new TypeError("fetch failed", { cause: new Error(`connect ECONNREFUSED (${KEY})`) });
  globalThis.fetch = (async () => {
    throw transport;
  }) as typeof fetch;
  const err = await client().request("GET", "/info").catch((e: unknown) => e);
  assert.ok(err instanceof ApiError);
  assert.equal(err.code, "source_unreachable");
  assert.equal(err.status, 502);
  assert.equal(err.cause, transport);
  assert.ok(!err.message.includes(KEY));

  globalThis.fetch = (async () => new Response("no", { status: 401 })) as typeof fetch;
  assert.equal(((await client().request("GET", "/info").catch((e: unknown) => e)) as ApiError).code, "source_unauthorized");
  globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } })) as typeof fetch;
  assert.equal(((await client().request("GET", "/info").catch((e: unknown) => e)) as ApiError).code, "source_redirect_refused");
});
