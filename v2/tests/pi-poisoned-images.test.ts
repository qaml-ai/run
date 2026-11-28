import assert from "node:assert/strict";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type ProviderStreams,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  isPoisonedImageError,
  wrapStreamsWithOverrides,
  type BlockedImagesStore,
} from "../worker/src/pi/models.ts";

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

function makeAssistant(overrides: Partial<AssistantMessage>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeBlockedStore(): { store: BlockedImagesStore; blocked: Set<string> } {
  const blocked = new Set<string>();
  return {
    blocked,
    store: {
      isBlocked: (id) => blocked.has(id),
      block: (ids) => {
        for (const id of ids) blocked.add(id);
      },
    },
  };
}

test("isPoisonedImageError detects content-filter and image-format rejections without matching transient failures", () => {
  assert.equal(
    isPoisonedImageError(
      "The response was filtered due to the prompt triggering Azure OpenAI's content management policy (ResponsibleAIPolicyViolation).",
    ),
    true,
  );
  assert.equal(isPoisonedImageError("Provider finish_reason: content_filter"), true);
  assert.equal(isPoisonedImageError("Could not process image"), true);
  assert.equal(isPoisonedImageError("400 invalid_image_format: unsupported image"), true);
  assert.equal(isPoisonedImageError("429 Too Many Requests"), false);
  assert.equal(isPoisonedImageError("503 Service Unavailable"), false);
  assert.equal(isPoisonedImageError("Request timed out"), false);
});

test("wrapStreamsWithOverrides quarantines poisoned images on policy error, retries cleanly, and skips them on future turns", async () => {
  const { store, blocked } = makeBlockedStore();
  const seenContexts: TranscriptContext[] = [];

  const innerStreams: ProviderStreams = {
    stream: (_model, context) => {
      seenContexts.push(context);
      const out = createAssistantMessageEventStream();
      const hasImage = context.messages.some(
        (m) =>
          Array.isArray(m.content) &&
          m.content.some((b) => typeof b === "object" && b !== null && b.type === "image"),
      );
      queueMicrotask(() => {
        if (hasImage) {
          const errMsg = makeAssistant({
            stopReason: "error",
            errorMessage: "The response was filtered due to the prompt triggering Azure OpenAI's content management policy.",
          });
          out.push({ type: "start", partial: makeAssistant({}) });
          out.push({ type: "error", reason: "error", error: errMsg });
          out.end(errMsg);
        } else {
          const okMsg = makeAssistant({
            content: [{ type: "text", text: "Recovered without blocked image." }],
            stopReason: "stop",
          });
          out.push({ type: "start", partial: makeAssistant({}) });
          out.push({ type: "text_delta", contentIndex: 0, delta: "Recovered without blocked image.", partial: okMsg });
          out.push({ type: "done", reason: "stop", message: okMsg });
          out.end(okMsg);
        }
      });
      return out;
    },
    streamSimple: (model, context, opts) => innerStreams.stream(model, context, opts),
  };

  const wrapped = wrapStreamsWithOverrides(
    innerStreams,
    () => ({ apiKey: "test-key" }),
    { tenantId: "ten_1", mediaBucket: undefined, blockedImages: store },
  );

  const poisonedContext = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Check this flag" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" },
        ],
        timestamp: Date.now(),
      },
    ],
  } as unknown as TranscriptContext;

  // Turn 1: hits Azure content filter on first attempt, quarantines image, retries without image, succeeds!
  const stream1 = wrapped.streamSimple(TEST_MODEL, poisonedContext);
  const deltas1: string[] = [];
  for await (const ev of stream1) {
    if (ev.type === "text_delta") deltas1.push(ev.delta);
  }
  const res1 = await stream1.result();
  assert.equal(res1.stopReason, "stop");
  assert.equal(deltas1.join(""), "Recovered without blocked image.");
  assert.equal(seenContexts.length, 2);
  assert.equal(blocked.size, 1);

  // Verify the retry replaced the image block with a policy placeholder.
  const retryContent = seenContexts[1]!.messages[0]!.content as Array<{ type: string; text?: string }>;
  assert.equal(retryContent.some((b) => b.type === "image"), false);
  assert.ok(retryContent.some((b) => b.type === "text" && b.text?.includes("rejected by model policy")));

  // Turn 2: already quarantined -> succeeds on the VERY FIRST attempt (only 1 provider call!).
  const stream2 = wrapped.streamSimple(TEST_MODEL, {
    messages: [
      ...poisonedContext.messages,
      { role: "user", content: "Hey, are you still working?", timestamp: Date.now() },
    ],
  } as unknown as TranscriptContext);
  const res2 = await stream2.result();
  assert.equal(res2.stopReason, "stop");
  assert.equal(seenContexts.length, 3);
});

test("wrapStreamsWithOverrides does NOT quarantine images on transient 503 errors", async () => {
  const { store, blocked } = makeBlockedStore();
  let calls = 0;

  const innerStreams: ProviderStreams = {
    stream: () => {
      calls++;
      const out = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const errMsg = makeAssistant({ stopReason: "error", errorMessage: "503 Service Unavailable" });
        out.push({ type: "error", reason: "error", error: errMsg });
        out.end(errMsg);
      });
      return out;
    },
    streamSimple: (model, context, opts) => innerStreams.stream(model, context, opts),
  };

  const wrapped = wrapStreamsWithOverrides(
    innerStreams,
    () => ({ apiKey: "test-key" }),
    { tenantId: "ten_1", mediaBucket: undefined, blockedImages: store },
  );

  const res = await wrapped
    .streamSimple(TEST_MODEL, {
      messages: [
        {
          role: "user",
          content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }],
          timestamp: Date.now(),
        },
      ],
    } as unknown as TranscriptContext)
    .result();

  assert.equal(res.stopReason, "error");
  assert.equal(calls, 1);
  assert.equal(blocked.size, 0);
});
