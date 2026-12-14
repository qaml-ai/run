import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type ProviderStreams,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import * as azureOpenAIResponses from "@earendil-works/pi-ai/api/azure-openai-responses";
import { readStoredPiImage, storedPiImage } from "../worker/src/pi/image-storage.ts";
import type { ImageBucket } from "../worker/src/pi/image-request-stream.ts";
import {
  isPoisonedImageError,
  isRetryableWithoutImagesError,
  wrapStreamsWithOverrides,
  type BlockedImagesStore,
} from "../worker/src/pi/models.ts";
import { scrubProviderError } from "../worker/src/pi/provider-errors.ts";

const TEST_MODEL: Model<Api> = {
  id: "gpt-6-luna",
  name: "gpt-6-luna",
  api: "azure-openai-responses",
  provider: "azure",
  baseUrl: "https://example.invalid/openai/v1",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
};

const IMAGE_CONTEXT = normalizeContext({
  messages: [{
    role: "user",
    content: [
      { type: "text", text: "Check this flag" },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" },
    ],
    timestamp: 1,
  }],
});
const TEXT_CONTEXT = normalizeContext({
  messages: [{ role: "user", content: "Hello", timestamp: 1 }],
});

function makeAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: {
      input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
  };
}

function errorStream(errorMessage: string, beforeError?: () => void, partialOutput = false) {
  const out = createAssistantMessageEventStream();
  queueMicrotask(() => {
    beforeError?.();
    const message = makeAssistant({ stopReason: "error", errorMessage });
    out.push({ type: "start", partial: makeAssistant() });
    if (partialOutput) {
      out.push({ type: "text_delta", contentIndex: 0, delta: "Partial output", partial: message });
    }
    out.push({ type: "error", reason: "error", error: message });
    out.end(message);
  });
  return out;
}

function successStream(withOutput = true) {
  const out = createAssistantMessageEventStream();
  queueMicrotask(() => {
    const message = makeAssistant({ content: [{ type: "text", text: "Recovered without image." }] });
    out.push({ type: "start", partial: makeAssistant() });
    if (withOutput) {
      out.push({ type: "text_delta", contentIndex: 0, delta: "Recovered without image.", partial: message });
    }
    out.push({ type: "done", reason: "stop", message });
    out.end(message);
  });
  return out;
}

function hasImage(context: TranscriptContext): boolean {
  return context.messages.some((message) =>
    Array.isArray(message.content) && message.content.some((block) => block.type === "image"),
  );
}

function harness(
  t: TestContext,
  attempt: (context: TranscriptContext, call: number) => ReturnType<ProviderStreams["stream"]>,
  withStore = true,
  mediaBucket?: R2Bucket,
  analytics?: AnalyticsEngineDataset,
  analyticsContext?: Pick<Parameters<typeof wrapStreamsWithOverrides>[2], "getRunId" | "getBillingMode">,
) {
  const blocked = new Set<string>();
  const reasons: string[] = [];
  const store: BlockedImagesStore = {
    isBlocked: (id) => blocked.has(id),
    block: (ids, reason) => {
      reasons.push(reason);
      for (const id of ids) blocked.add(id);
    },
  };
  const seen: TranscriptContext[] = [];
  const logs: Array<Record<string, unknown>> = [];
  t.mock.method(console, "warn", (line: string) => { logs.push(JSON.parse(line)); });
  const inner: ProviderStreams = {
    stream: (_model, context) => {
      seen.push(context);
      return attempt(context, seen.length);
    },
    streamSimple: (model, context, options) => inner.stream(model, context, options),
  };
  const retries: import("../worker/src/observability/call-capture.ts").ModelRetryAttemptEvent[] = [];
  const wrapped = wrapStreamsWithOverrides(inner, () => ({ apiKey: "test-key" }), {
    onModelRetryAttempt: event => retries.push(event),
    tenantId: "ten_1",
    mediaBucket,
    analytics,
    agentId: "agt_1",
    definitionSlug: "image-review",
    getRunId: () => "run_1",
    getBillingMode: () => "byok",
    ...analyticsContext,
    ...(withStore ? { blockedImages: store } : {}),
  });
  return { wrapped, blocked, reasons, seen, logs, retries };
}

async function collect(stream: ReturnType<ProviderStreams["stream"]>) {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}

function analyticsSpy() {
  const points: Array<NonNullable<Parameters<AnalyticsEngineDataset["writeDataPoint"]>[0]>> = [];
  const analytics: AnalyticsEngineDataset = {
    writeDataPoint(point) {
      assert.ok(point);
      points.push(point);
    },
  };
  return { points, analytics };
}

test("analytics records model error and confirmed quarantine with run context", async (t) => {
  const { points, analytics } = analyticsSpy();
  const error = "400 Bad Request Bearer private-token-123 failed for person@example.com";
  const h = harness(t, (_context, call) => call === 1 ? errorStream(error) : successStream(), true, undefined, analytics);
  const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
  assert.equal(result.stopReason, "stop");
  assert.equal(points.length, 2);
  assert.deepEqual(points.map((point) => point.blobs?.[0]), ["model_stream_error", "poisoned_image_quarantined"]);
  for (const [index, point] of points.entries()) {
    assert.deepEqual(point.indexes, ["ten_1"]);
    assert.deepEqual(point.blobs?.slice(1, 7), [
      "ten_1", "agt_1", "run_1", index === 0 ? "error" : "quarantined", "azure/gpt-6-luna", "model_error",
    ]);
    assert.deepEqual(point.blobs?.slice(8), ["image-review", "byok"]);
    assert.equal(point.blobs?.length, 10);
    const summary = String(point.blobs?.[7]);
    assert.ok(!summary.includes("private-token-123"));
    assert.ok(!summary.includes("person@example.com"));
    assert.ok(summary.includes("400 Bad Request"));
    assert.deepEqual(point.doubles, [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
  }
});

test("analytics records actual included image count on a failed image-free retry", async (t) => {
  const { points, analytics } = analyticsSpy();
  const h = harness(t, (_context, call) => errorStream(call === 1 ? "400 Bad Request" : "503 overloaded"), true, undefined, analytics);
  const { result } = await collect(h.wrapped.stream(TEST_MODEL, IMAGE_CONTEXT));
  assert.equal(result.stopReason, "error");
  assert.deepEqual(points.map((point) => point.blobs?.[0]), ["model_stream_error", "model_stream_error"]);
  assert.deepEqual(points.map((point) => point.doubles?.[9]), [1, 0]);
  assert.equal(h.blocked.size, 0);
});

test("analytics skips aborted model streams", async (t) => {
  const { points, analytics } = analyticsSpy();
  const controller = new AbortController();
  const h = harness(t, () => errorStream("400 Bad Request", () => controller.abort()), true, undefined, analytics);
  const { result } = await collect(h.wrapped.stream(TEST_MODEL, IMAGE_CONTEXT, { signal: controller.signal }));
  assert.equal(result.stopReason, "error");
  assert.deepEqual(points, []);
  assert.equal(h.blocked.size, 0);
});

test("throwing analytics does not interfere with image retry or quarantine", async (t) => {
  let writes = 0;
  const analytics: AnalyticsEngineDataset = {
    writeDataPoint() { writes++; throw new Error("analytics unavailable"); },
  };
  const h = harness(t, (_context, call) => call === 1 ? errorStream("400 Bad Request") : successStream(), true, undefined, analytics);
  const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
  assert.equal(result.stopReason, "stop");
  assert.equal(writes, 2);
  assert.equal(h.blocked.size, 1);
});

for (const throwMode of ["synchronous", "iterator"] as const) {
  test(`analytics records a ${throwMode} provider exception exactly once`, async (t) => {
    const { points, analytics } = analyticsSpy();
    const h = harness(t, () => {
      if (throwMode === "synchronous") throw new Error("503 overloaded");
      const out = createAssistantMessageEventStream();
      out[Symbol.asyncIterator] = async function* () { throw new Error("503 overloaded"); };
      return out;
    }, true, undefined, analytics);
    const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
    assert.equal(result.errorMessage, "503 overloaded");
    assert.equal(h.seen.length, 1);
    assert.equal(points.length, 1);
    assert.equal(points[0]!.blobs?.[0], "model_stream_error");
    assert.equal(points[0]!.blobs?.[7], "503 overloaded");
    assert.equal(points[0]!.doubles?.[9], 1);
  });
}

for (const getter of ["getRunId", "getBillingMode"] as const) {
  test(`throwing ${getter} analytics context does not interfere with retry or quarantine`, async (t) => {
    const { points, analytics } = analyticsSpy();
    const h = harness(t, (_context, call) => call === 1 ? errorStream("400 Bad Request") : successStream(),
      true, undefined, analytics, { [getter]: () => { throw new Error("context unavailable"); } });
    const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
    assert.equal(result.stopReason, "stop");
    assert.equal(h.blocked.size, 1);
    assert.deepEqual(points, []);
  });
}

const POISONED_ERRORS = [
  "400 Invalid prompt: we've limited access to this content for safety reasons.",
  "400 Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
  "invalid_prompt",
  "Your request was rejected as a result of our safety system",
  "The response was filtered due to the prompt triggering Azure OpenAI's content management policy (ResponsibleAIPolicyViolation).",
  "data_inspection_failed",
  "inappropriate content",
  "policy violation",
  "Provider finish_reason: content_filter",
  "Could not process image",
  "400 invalid_image_format: unsupported image",
  "Missing image object",
  "Image size changed",
  "Image length mismatch",
  "Conflicting image sizes",
  "Invalid stored image reference",
  "Invalid image reference",
  "Image marker too large",
  "Unsupported provider image field",
  "Unsupported provider image request body",
  "Image key outside request scope",
  "Invalid image replacement location",
  "Unable to read the Codex image request body",
];

const NON_IMAGE_ERRORS = [
  "400 context_length_exceeded",
  "400 maximum context length exceeded",
  "400 too many tokens",
  "400 max_tokens exceeds model limit",
  "400 prompt is too long",
  "429 rate limit",
  "400 rate_limit_exceeded",
  "400 quota exceeded",
  "401 invalid_api_key",
  "403 Forbidden",
  "400 unauthorized",
  "500 Internal Server Error",
  "502 Bad Gateway",
  "503 overloaded",
  "504 Gateway Timeout",
  "400 invalid_function_parameters",
  "400 tool_use_id is missing a tool result",
  "400 function.parameters must be valid JSON Schema",
];

test("image error classifiers recognize policy and stored-image failures", () => {
  for (const message of POISONED_ERRORS) {
    assert.equal(isPoisonedImageError(message), true, message);
    assert.equal(isRetryableWithoutImagesError(message), true, message);
  }
  for (const message of ["400 Bad Request", "invalid_request_error", "Bad Request"]) {
    assert.equal(isPoisonedImageError(message), false, message);
    assert.equal(isRetryableWithoutImagesError(message), true, message);
  }
  for (const message of [...NON_IMAGE_ERRORS, "Request timed out", undefined, ""]) {
    assert.equal(isRetryableWithoutImagesError(message), false, message);
  }
});

for (const message of [POISONED_ERRORS[0]!, POISONED_ERRORS[1]!, "400 Bad Request"]) {
  test(`successful image-free retry persists quarantine: ${message}`, async (t) => {
    const h = harness(t, (context) => {
      if (hasImage(context)) return errorStream(message);
      if (h.seen.length === 2) {
        assert.equal(h.blocked.size, 0, "quarantine must wait for the retry to succeed");
      }
      return successStream();
    });
    const { events, result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
    assert.equal(result.stopReason, "stop");
    assert.equal(events.filter((event) => event.type === "start").length, 1);
    assert.equal(events.some((event) => event.type === "error"), false);
    assert.equal(events.some((event) => event.type === "text_delta"), true);
    assert.deepEqual(h.seen.map(hasImage), [true, false]);
    assert.equal(h.blocked.size, 1);
    assert.deepEqual(h.reasons, [message]);
    const content = h.seen[1]!.messages[0]!.content;
    assert.ok(Array.isArray(content) && content.some((block) =>
      block.type === "text" && block.text.includes("rejected by model policy"),
    ));
    assert.deepEqual(h.logs.filter((log) => log.event === "model_stream_error"), [{
      event: "model_stream_error", tenantId: "ten_1", model: "azure/gpt-6-luna",
      includedImages: 1, willRetry: true, error: message,
    }]);
    assert.equal(h.logs.filter((log) => log.event === "poisoned_images_quarantined").length, 1);

    // The same store suppresses the image on later turns without another failed attempt.
    const next = await h.wrapped.stream(TEST_MODEL, IMAGE_CONTEXT).result();
    assert.equal(next.stopReason, "stop");
    assert.deepEqual(h.seen.map(hasImage), [true, false, false]);
    assert.equal(h.reasons.length, 1);
  });
}

test("a done event without deltas confirms a successful retry", async (t) => {
  const h = harness(t, (_context, call) => call === 1 ? errorStream("400 Bad Request") : successStream(false));
  const { result } = await collect(h.wrapped.stream(TEST_MODEL, IMAGE_CONTEXT));
  assert.equal(result.stopReason, "stop");
  assert.equal(h.blocked.size, 1);
});

for (const partialOutput of [false, true]) {
  test(`failed image-free retry forwards its error without quarantine (partial output: ${partialOutput})`, async (t) => {
    const retryError = "400 Bad Request: text was also rejected";
    const h = harness(t, (_context, call) => call === 1
      ? errorStream("400 Bad Request") : errorStream(retryError, undefined, partialOutput));
    const { events, result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
    assert.equal(result.stopReason, "error");
    assert.equal(result.errorMessage, retryError);
    assert.deepEqual(events.filter((event) => event.type === "error").map((event) => event.error.errorMessage), [retryError]);
    assert.deepEqual(h.seen.map(hasImage), [true, false]);
    assert.equal(h.blocked.size, 0);
    assert.equal(h.reasons.length, 0);
    assert.deepEqual(h.logs.filter((log) => log.event === "model_stream_error").map((log) => ({
      includedImages: log.includedImages, willRetry: log.willRetry, error: log.error,
    })), [
      { includedImages: 1, willRetry: true, error: "400 Bad Request" },
      { includedImages: 1, willRetry: false, error: retryError },
    ]);
    const failures = h.logs.filter((log) => log.event === "poisoned_image_retry_also_failed");
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.error, retryError);
    assert.equal(h.logs.some((log) => log.event === "poisoned_images_quarantined"), false);
  });
}

for (const message of NON_IMAGE_ERRORS) {
  test(`does not retry or quarantine non-image error: ${message}`, async (t) => {
    const h = harness(t, () => errorStream(message));
    const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
    assert.equal(result.errorMessage, message);
    assert.equal(h.seen.length, 1);
    assert.equal(h.blocked.size, 0);
    assert.deepEqual(h.logs.filter((log) => log.event === "model_stream_error").map((log) => log.willRetry), [false]);
  });
}

test("does not retry after the first attempt has emitted assistant output", async (t) => {
  const h = harness(t, () => errorStream("400 Bad Request", undefined, true));
  const { events, result } = await collect(h.wrapped.stream(TEST_MODEL, IMAGE_CONTEXT));
  assert.equal(result.stopReason, "error");
  assert.equal(events.some((event) => event.type === "text_delta"), true);
  assert.equal(h.seen.length, 1);
  assert.equal(h.blocked.size, 0);
  assert.equal(h.logs[0]!.willRetry, false);
});

for (const withStore of [false, true]) {
  test(`logs a text-only error exactly once (quarantine store: ${withStore})`, async (t) => {
    const message = `400 Bad Request ${"x".repeat(600)}`;
    const h = harness(t, () => errorStream(message), withStore);
    const { result } = await collect(h.wrapped.stream(TEST_MODEL, TEXT_CONTEXT));
    assert.equal(result.errorMessage, message);
    assert.equal(h.seen.length, 1);
    assert.deepEqual(h.logs, [{
      event: "model_stream_error", tenantId: "ten_1", model: "azure/gpt-6-luna",
      includedImages: 0, willRetry: false, error: scrubProviderError(message),
    }]);
    assert.equal(JSON.stringify(h.logs).includes("test-key"), false);
  });

  test(`logs synchronous provider exceptions exactly once (quarantine store: ${withStore})`, async (t) => {
    const h = harness(t, () => { throw new Error("503 overloaded"); }, withStore);
    const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
    assert.equal(result.errorMessage, "503 overloaded");
    assert.equal(h.seen.length, 1);
    assert.equal(h.logs.length, 1);
    assert.equal(h.logs[0]!.event, "model_stream_error");
    assert.equal(h.logs[0]!.includedImages, 1);
    assert.equal(h.logs[0]!.willRetry, false);
  });

  test(`aborted errors stay silent (quarantine store: ${withStore})`, async (t) => {
    const controller = new AbortController();
    const h = harness(t, () => errorStream("400 Bad Request", () => controller.abort()), withStore);
    await collect(h.wrapped.stream(TEST_MODEL, IMAGE_CONTEXT, { signal: controller.signal }));
    assert.equal(h.seen.length, 1);
    assert.equal(h.blocked.size, 0);
    assert.equal(h.logs.length, 0);
  });
}

for (const throwMode of ["synchronous", "iterator"] as const) {
  test(`retries ${throwMode} image errors and quarantines only after success`, async (t) => {
    const h = harness(t, (_context, call) => {
      if (call > 1) return successStream();
      if (throwMode === "synchronous") throw new Error("Missing image object");
      const out = createAssistantMessageEventStream();
      out[Symbol.asyncIterator] = async function* () { throw new Error("Image length mismatch"); };
      return out;
    });
    const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
    assert.equal(result.stopReason, "stop");
    assert.equal(h.seen.length, 2);
    assert.equal(h.blocked.size, 1);
    assert.equal(h.logs.filter((log) => log.event === "model_stream_error").length, 1);
  });
}

test("a thrown retry error is logged once and forwarded without quarantine", async (t) => {
  const h = harness(t, (_context, call) => {
    if (call === 1) return errorStream("400 Bad Request");
    throw new Error("503 overloaded");
  });
  const { events, result } = await collect(h.wrapped.stream(TEST_MODEL, IMAGE_CONTEXT));
  assert.equal(result.errorMessage, "503 overloaded");
  assert.equal(events.filter((event) => event.type === "error").length, 1);
  assert.equal(h.blocked.size, 0);
  assert.deepEqual(h.logs.filter((log) => log.event === "model_stream_error").map((log) => log.willRetry), [true, false]);
  assert.equal(h.logs.filter((log) => log.event === "poisoned_image_retry_also_failed").length, 1);
});

// Exercise the actual SDK adapter: R2 preflight/upload failures become model error events.
for (const failure of ["missing", "metadata size", "upload length", "HTTP 400"] as const) {
  test(`Azure adapter recovers from ${failure} failure in stored-image transport`, async (t) => {
    const originalFixedLengthStream = Object.getOwnPropertyDescriptor(globalThis, "FixedLengthStream");
    class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(length: number) {
        let received = 0;
        super({
          transform(bytes, controller) {
            received += bytes.length;
            assert.ok(received <= length);
            controller.enqueue(bytes);
          },
          flush() { assert.equal(received, length); },
        });
      }
    }
    Object.defineProperty(globalThis, "FixedLengthStream", {
      value: TestFixedLengthStream, configurable: true, writable: true,
    });
    t.after(() => {
      if (originalFixedLengthStream) Object.defineProperty(globalThis, "FixedLengthStream", originalFixedLengthStream);
      else Reflect.deleteProperty(globalThis, "FixedLengthStream");
    });
    const image = storedPiImage("ten_1", { digest: "a".repeat(64), size: 4, contentType: "image/png" });
    const imageId = readStoredPiImage(image, "ten_1")!.key;
    const blocked = new Set<string>();
    const store: BlockedImagesStore = {
      isBlocked: (id) => blocked.has(id),
      block: (ids) => { for (const id of ids) blocked.add(id); },
    };
    const logs: Array<Record<string, unknown>> = [];
    t.mock.method(console, "warn", (line: string) => { logs.push(JSON.parse(line)); });
    let heads = 0;
    let gets = 0;
    const bucket: ImageBucket = {
      head: async () => {
        heads++;
        return failure === "missing" ? null : { size: failure === "metadata size" ? 5 : 4 };
      },
      get: async () => {
        gets++;
        return {
          size: 4,
          body: new ReadableStream<Uint8Array>({ start(controller) {
            controller.enqueue(new Uint8Array(failure === "HTTP 400" ? 4 : 3));
            controller.close();
          } }),
        };
      },
    };
    const wrapped = wrapStreamsWithOverrides(
      azureOpenAIResponses as unknown as ProviderStreams,
      () => ({ apiKey: "test-key" }),
      { tenantId: "ten_1", mediaBucket: bucket as unknown as R2Bucket, blockedImages: store },
    );
    let textRequests = 0;
    const fetcher: typeof fetch = async (_input, init) => {
      if (init?.body instanceof ReadableStream) {
        // Reading the upload observes the asynchronous R2 length mismatch.
        await new Response(init.body).text();
        assert.equal(failure, "HTTP 400", "the corrupt image upload must fail");
        return Response.json({ error: { message: "Bad Request", type: "invalid_request_error" } }, { status: 400 });
      }
      const body = JSON.parse(String(init?.body));
      assert.equal(JSON.stringify(body).includes("data:image/"), false);
      assert.equal(blocked.size, 0, "do not quarantine before a successful provider response");
      textRequests++;
      const events = [
        { type: "response.output_item.added", output_index: 0,
          item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Recovered." },
        { type: "response.output_item.done", output_index: 0,
          item: { type: "message", id: "msg_1", role: "assistant", status: "completed",
            content: [{ type: "output_text", text: "Recovered." }] } },
        { type: "response.completed", response: { id: "resp_1", status: "completed", output: [],
          usage: { input_tokens: 10, output_tokens: 5 } } },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "Content-Type": "text/event-stream" },
      });
    };
    const options = { fetch: fetcher, maxRetries: 0 };
    const { events, result } = await collect(wrapped.streamSimple(TEST_MODEL, normalizeContext({
      messages: [{ role: "user", content: [image], timestamp: 1 }],
    }), options));
    assert.equal(result.stopReason, "stop");
    assert.equal(events.some((event) => event.type === "error"), false);
    assert.equal(textRequests, 1);
    assert.equal(heads, 1);
    assert.equal(gets, failure === "upload length" || failure === "HTTP 400" ? 1 : 0);
    assert.deepEqual([...blocked], [imageId]);
    const expectedError = failure === "missing" ? "Missing image object"
      : failure === "metadata size" ? "Image size changed"
      : failure === "upload length" ? "Image length mismatch" : "400";
    const errors = logs.filter((log) => log.event === "model_stream_error");
    assert.equal(errors.length, 1);
    assert.ok(String(errors[0]!.error).includes(expectedError));
    assert.equal(errors[0]!.willRetry, true);
    assert.equal(logs.filter((log) => log.event === "poisoned_images_quarantined").length, 1);
  });
}

for (const retrySucceeds of [true, false]) {
  test(`malformed stored reference is omitted safely (retry succeeds: ${retrySucceeds})`, async (t) => {
    const malformed = storedPiImage("another-tenant", {
      digest: "b".repeat(64), size: 4, contentType: "image/png",
    });
    const context = normalizeContext({
      messages: [{ role: "user", content: [malformed], timestamp: 1 }],
    });
    let reads = 0;
    const bucket: ImageBucket = {
      head: async () => { reads++; assert.fail("invalid references must not reach R2"); },
      get: async () => { reads++; assert.fail("invalid references must not reach R2"); },
    };
    const h = harness(t, (request) => {
      assert.equal(hasImage(request), false);
      return retrySucceeds ? successStream() : errorStream("503 overloaded");
    }, true, bucket as unknown as R2Bucket);
    const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, context));
    assert.equal(result.stopReason, retrySucceeds ? "stop" : "error");
    assert.equal(h.seen.length, 1, "request preparation fails before the first provider invocation");
    assert.equal(reads, 0);
    assert.equal(h.blocked.size, retrySucceeds ? 1 : 0);
    const errorLogs = h.logs.filter((log) => log.event === "model_stream_error");
    assert.equal(errorLogs[0]!.error, "Invalid stored image reference");
    assert.equal(errorLogs[0]!.willRetry, true);
    if (retrySucceeds) {
      assert.match([...h.blocked][0]!, /^invalid:[a-f0-9]{32}$/);
      await h.wrapped.streamSimple(TEST_MODEL, context).result();
      assert.equal(h.seen.length, 2);
      assert.equal(reads, 0);
      assert.equal(h.logs.filter((log) => log.event === "model_stream_error").length, 1);
    } else {
      assert.equal(result.errorMessage, "503 overloaded");
      assert.equal(errorLogs.length, 2);
    }
  });
}

test("an empty retry stream does not provide evidence to quarantine", async (t) => {
  const h = harness(t, (_context, call) => {
    if (call === 1) return errorStream("400 Bad Request");
    const out = createAssistantMessageEventStream();
    out.end(makeAssistant());
    return out;
  });
  const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage!, /without producing an answer/);
  assert.equal(h.seen.length, 2);
  assert.equal(h.blocked.size, 0);
  assert.equal(h.logs.some((log) => log.event === "poisoned_images_quarantined"), false);
});


test("isRetryableWithoutImagesError matches Azure opaque response.failed without error details", () => {
  assert.equal(isRetryableWithoutImagesError("Unknown error (no error details in response)"), true);
  assert.equal(isRetryableWithoutImagesError("An unknown error occurred"), true);
  assert.equal(isRetryableWithoutImagesError(""), false);
});

test("a metered reasoning refusal keeps its own usage on the low-reasoning retry", async (t) => {
  const h = harness(t, (_, call) => call === 1
    ? errorStream("Reasoning is mandatory for this endpoint and cannot be disabled.")
    : successStream());
  const { result } = await collect(h.wrapped.streamSimple(TEST_MODEL, TEXT_CONTEXT));
  assert.equal(result.stopReason, "stop");
  assert.equal(result.usage.output, 10);
  const { buildBillingUsageEvent } = await import("../worker/src/pi/extensions.ts");
  const event = buildBillingUsageEvent(result, { conversationId: 1, taskId: 1 }, "response");
  assert.deepEqual(event.attempts?.map(a => a.outputTokens), [5, 5]);
  assert.deepEqual(h.retries.map(r => [r.reason, r.inputTokens, r.outputTokens]), [["reasoning_required", 10, 5]]);
  assert.equal(event.outputTokens - h.retries[0]!.outputTokens!, event.attempts![1]!.outputTokens);
});

test("an image-free retry bills the refused attempt's reported usage once, on the response that ends the call (#1441)", async (t) => {
  // The refused attempt read the request (10 in, 5 out at $0.002); the retry succeeds (10 in, 5 out, $0.001).
  const refused = () => {
    const out = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const message = makeAssistant({
        stopReason: "error",
        errorMessage: "400 Bad Request",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
      });
      out.push({ type: "start", partial: makeAssistant() });
      out.push({ type: "error", reason: "error", error: message });
      out.end(message);
    });
    return out;
  };
  const recovered = () => {
    const out = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const message = makeAssistant({
        content: [{ type: "text", text: "ok" }],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.0005, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
      });
      out.push({ type: "start", partial: makeAssistant() });
      out.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
      out.push({ type: "done", reason: "stop", message });
      out.end(message);
    });
    return out;
  };
  const h = harness(t, (_context, call) => (call === 1 ? refused() : recovered()));
  const { events, result } = await collect(h.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
  assert.equal(h.seen.length, 2);
  assert.equal(result.stopReason, "stop");
  // One response ends the call, carrying both attempts: the billing hook (afterResponse) meters it once.
  const done = events.filter((e) => e.type === "done");
  assert.equal(done.length, 1);
  for (const usage of [result.usage, (done[0] as Extract<AssistantMessageEvent, { type: "done" }>).message.usage]) {
    assert.equal(usage.input, 20);
    assert.equal(usage.output, 10);
    assert.equal(usage.totalTokens, 30);
    assert.equal(Number(usage.cost.total.toFixed(8)), 0.003);
  }

  // The retry fails too: the error that ends the call carries both.
  const h2 = harness(t, () => refused());
  const failed = await collect(h2.wrapped.streamSimple(TEST_MODEL, IMAGE_CONTEXT));
  assert.equal(failed.result.stopReason, "error");
  assert.equal(failed.result.usage.input, 20);
  assert.equal(Number(failed.result.usage.cost.total.toFixed(8)), 0.004);
});
