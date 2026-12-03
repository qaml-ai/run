import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { Effect, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  CamelRun, CamelRunEffect, CamelRunError, CamelRunFailure, CamelRunService,
  parseSSE, parseSSEStream, streamAgentEventsEffect, verifyWebhookEffect, WebhookEventSchema,
  type ByteStreamLike, type FetchLike, type RunRecord,
} from "../src/index.ts";

test("the Effect transport decodes a response and retries a transient read", async () => {
  let attempts = 0;
  const fetch: FetchLike = async (url, init) => {
    assert.equal(url, "https://sdk.test/v2/me");
    assert.equal(init?.headers?.Authorization, "Bearer fixture");
    return ++attempts === 1
      ? Response.json({ error: "Unavailable" }, { status: 503 })
      : Response.json({ tenantId: "tenant_fixture" });
  };
  const program = CamelRunEffect.requestJson("GET", "/v2/me", Schema.Struct({ tenantId: Schema.String }), { retry: true });
  const result = await Effect.runPromise(Effect.provide(program, CamelRunService.layer({
    baseUrl: "https://sdk.test/", apiKey: "fixture", fetch,
  })));
  assert.deepEqual(result, { tenantId: "tenant_fixture" });
  assert.equal(attempts, 2);
});

test("the web transport normalizes and validates HTTP methods", async () => {
  const program = Effect.gen(function*() {
    const response = yield* CamelRunEffect.requestRaw("get", "/v2/me");
    assert.equal(response.status, 200);
    const failure = yield* Effect.flip(CamelRunEffect.requestRaw("invalid", "/v2/me"));
    assert.equal(failure.code, "http_request_invalid");
  }).pipe(
    Effect.provide(CamelRunService.layer({ baseUrl: "https://sdk.test", apiKey: "fixture" })),
    Effect.provideService(FetchHttpClient.Fetch, async (_, init) => {
      assert.equal(init?.method, "GET");
      return Response.json({});
    }),
  );
  await Effect.runPromise(program);
});

test("a transient write fails once and keeps the HTTP error through the Promise bridge", async () => {
  let attempts = 0;
  const fetch: FetchLike = async () => {
    attempts++;
    return Response.json({ error: { code: "unavailable", message: "Try later" } }, { status: 503 });
  };
  const options = { apiKey: "fixture", fetch };
  const write = CamelRunEffect.requestRaw("POST", "/v2/runs", { retry: true });
  const failure = await Effect.runPromise(Effect.flip(Effect.provide(write, CamelRunService.layer(options))));
  assert.ok(failure instanceof CamelRunFailure);
  assert.equal(failure.code, "unavailable");
  assert.equal(attempts, 1);
  await assert.rejects(new CamelRun(options).runs.create({ input: "fixture" }), (error) =>
    error instanceof CamelRunError && error.code === "unavailable" && error.status === 503 && error.message === "Try later");
  assert.equal(attempts, 2);
});

test("the tagged error round-trips the cause and failed run", () => {
  const run: RunRecord = {
    id: "run_fixture", agentId: "agt_fixture", idempotencyKey: null, startedAt: 0, status: "failed", text: "",
    output: null, batchedInto: null, inputs: [], toolCalls: [], filesChanged: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 }, error: "Failed",
  };
  const cause = new Error("fixture");
  const error = new CamelRunError("Failed", { code: "run_failed", status: 409, run, cause });
  const tagged = CamelRunFailure.fromCamelRunError(error);
  const roundTrip = tagged.toCamelRunError();
  assert.ok(roundTrip instanceof CamelRunError);
  assert.equal(roundTrip.name, error.name);
  assert.equal(roundTrip.message, error.message);
  assert.equal(roundTrip.code, error.code);
  assert.equal(roundTrip.status, error.status);
  assert.equal(roundTrip.cause, cause);
  assert.equal(roundTrip.run, run);
});

function bytes(text: string): ReadableStream<Uint8Array> {
  const encoded = new TextEncoder().encode(text);
  return new ReadableStream({ start(controller) {
    for (const byte of encoded) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
}

test("SSE preserves multiline data, UTF-8, inherited IDs and a final unterminated event", async () => {
  const messages = parseSSEStream(bytes("id: 7\r\nevent: delta\r\ndata: café\r\ndata: second\r\n\r\ndata: tail"));
  assert.deepEqual(await Effect.runPromise(Stream.runCollect(messages)), [
    { id: "7", event: "delta", data: "café\nsecond" },
    { id: "7", event: "message", data: "tail" },
  ]);
  const events = streamAgentEventsEffect(bytes("id: 8\nevent: text_delta\ndata: plain text\n\ndata: [DONE]\n\n"));
  assert.deepEqual(await Effect.runPromise(Stream.runCollect(events)), [{ seq: 8, type: "text_delta", data: "plain text" }]);
});

test("SSE abort releases a structural reader with a pending read", { timeout: 1000 }, async () => {
  const readStarted = Promise.withResolvers<void>();
  let released = false;
  const body: ByteStreamLike = { getReader: () => ({
    read: () => { readStarted.resolve(); return new Promise<never>(() => {}); },
    releaseLock: () => { released = true; },
  }) };
  const controller = new AbortController();
  const next = parseSSE(body, controller.signal).next();
  await readStarted.promise;
  controller.abort();
  assert.equal((await next).done, true);
  assert.equal(released, true);
});

test("the Effect webhook verifier accepts a rotated signature and reports invalid JSON", async () => {
  const now = 1_800_000_000;
  const secret = "fixture";
  function verify(payload: string) {
    const good = createHmac("sha256", secret).update(`${now}.${payload}`).digest("hex").toUpperCase();
    return verifyWebhookEffect({ payload, secret, now, signature: `t=${now},v1=00,v1=${good}` });
  }
  const payload = JSON.stringify({ id: "evt_fixture", type: "run_completed", tenantId: "tenant_fixture", createdAt: now, data: {} });
  const event = await Effect.runPromise(verify(payload));
  assert.deepEqual(Schema.decodeUnknownSync(WebhookEventSchema)(event), event);
  const failure = await Effect.runPromise(Effect.flip(verify("{")));
  assert.equal(failure.code, "webhook_payload_invalid");
  assert.ok(failure.cause instanceof SyntaxError);
});
