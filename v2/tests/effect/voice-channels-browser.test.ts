import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { cloudflareWebSearch as cloudflareWebSearchEffect } from "../../worker/src/bindings/ai-search.ts";
import { browserRunQuickAction as browserRunQuickActionEffect } from "../../worker/src/bindings/browser.ts";
import { CHANNEL_CONTRACT, type AdapterManifest } from "../../worker/src/channels/contract.ts";
import { channelEgressRequest, EgressBlockedError } from "../../worker/src/channels/egress.ts";
import { EgressHttpClient } from "../../worker/src/effect/egress.ts";
import { voiceProviderRequest } from "../../worker/src/lib/realtime-provider.ts";
import {
  decodeVoiceInput, VoiceCallEndInput, VoiceCallInput, VoiceCallUpdate, VoiceTranscriptInput,
} from "../../worker/src/voice/schema.ts";

const manifest: AdapterManifest = {
  contract: CHANNEL_CONTRACT,
  id: "test",
  version: "1",
  label: "Test",
  egressHosts: ["channel.example.test", "files.example.test"],
  secrets: [{ name: "token", label: "Token", hosts: ["channel.example.test"] }],
  capabilities: {
    threads: false, edit: false, typing: false, buttons: false,
    files: { in: false, out: false, maxOutBytes: 0, maxInBytes: 0 },
    maxTextLength: 200, streaming: "none", proactive: "none", idempotentSend: false, typingIntervalMs: 0,
  },
  rateLimits: [],
  ack: { deadlineMs: 1000 },
  scopes: ["chat"],
  access: ["owner"],
};

describe("Voice input", () => {
  const openai = { agent: "agt_test", provider: "openai" };

  it.effect("preserves the exact UTF-8 boundaries for SDP and metadata", () =>
    Effect.gen(function*() {
      const sdp = "é".repeat(32_768);
      const metadata = { x: "é".repeat(2044) };
      expect(yield* decodeVoiceInput(VoiceCallInput, { ...openai, sdp, metadata }))
        .toEqual({ ...openai, sdp, metadata });
      expect(yield* Effect.flip(decodeVoiceInput(VoiceCallInput, { ...openai, sdp: sdp + "x" })))
        .toMatchObject({ code: "invalid_request", message: "sdp: sdp must be at most 64 KB" });
      expect(yield* Effect.flip(decodeVoiceInput(VoiceCallUpdate, { metadata: { x: metadata.x + "x" } })))
        .toMatchObject({ code: "invalid_request", message: "metadata: metadata must be at most 4 KB of JSON" });
    }));

  it.effect("rejects extra inputs and keeps field validation messages", () =>
    Effect.gen(function*() {
      expect(yield* Effect.flip(decodeVoiceInput(VoiceCallInput, openai)))
        .toMatchObject({ message: "sdp: sdp is required for OpenAI calls" });
      expect(yield* Effect.flip(decodeVoiceInput(VoiceCallInput, { ...openai, agent: "name", sdp: "v=0" })))
        .toMatchObject({ message: "agent: agent must be a valid agent id" });
      expect(yield* Effect.flip(decodeVoiceInput(VoiceCallInput, { agent: "agt_test" })))
        .toMatchObject({ message: 'provider: Invalid option: expected one of "openai"|"elevenlabs"' });
      expect(yield* Effect.flip(decodeVoiceInput(VoiceCallUpdate, {
        speakers: Object.fromEntries(Array.from({ length: 51 }, (_, n) => [String(n), "Speaker"])),
      }))).toMatchObject({ message: "speakers: speakers must name at most 50 users" });
      expect(yield* Effect.flip(decodeVoiceInput(VoiceCallUpdate, { speakers: { "": "Speaker" } })))
        .toMatchObject({ message: "speakers.: Invalid key in record" });
      expect(yield* Effect.flip(decodeVoiceInput(VoiceTranscriptInput, { speaker: "user", text: "hello", extra: true })))
        .toMatchObject({ message: 'body: Unrecognized key: "extra"' });
      expect(yield* Effect.flip(decodeVoiceInput(VoiceCallEndInput, { foo: true, bar: true })))
        .toMatchObject({ message: 'body: Unrecognized keys: "foo", "bar"' });
    }));

  it.effect("sends provider HTTP through the configured transport", () =>
    Effect.gen(function*() {
      const result = yield* voiceProviderRequest("https://voice.example.test/call", {
        headers: { Authorization: "Bearer test-token" },
        method: "POST",
        body: "v=0",
        timeoutMs: 1_000,
      });
      expect(result).toEqual({ status: 201, text: "sdp-answer" });
    }).pipe(Effect.provide(EgressHttpClient.testLayer(async (input, init) => {
      const request = new Request(input, init);
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("authorization")).toBe("Bearer test-token");
      expect(await request.text()).toBe("v=0");
      return new Response("sdp-answer", { status: 201 });
    }))));
});

describe("Channel egress", () => {
  it.effect("substitutes credentials only on declared hosts and blocks redirects", () => {
    const calls: Array<{ url: string; authorization: string | null; redirect: Request["redirect"] }> = [];
    const options = { manifest, secrets: { token: "test-token" } };
    const headers = { Authorization: "Bearer {{secret.token}}" };
    return Effect.gen(function*() {
      const response = yield* channelEgressRequest(options, "https://channel.example.test/send", { headers });
      expect(yield* Effect.promise(() => response.text())).toBe("ok");
      const redirect = yield* Effect.flip(channelEgressRequest(options, "https://channel.example.test/redirect", { headers }));
      expect(redirect).toBeInstanceOf(EgressBlockedError);
      const wrongHost = yield* Effect.flip(channelEgressRequest(options, "https://files.example.test/file", { headers }));
      expect(wrongHost).toBeInstanceOf(EgressBlockedError);
      expect(calls).toEqual([
        { url: "https://channel.example.test/send", authorization: "Bearer test-token", redirect: "manual" },
        { url: "https://channel.example.test/redirect", authorization: "Bearer test-token", redirect: "manual" },
      ]);
    }).pipe(Effect.provide(EgressHttpClient.testLayer(async (input, init) => {
      const request = new Request(input, init);
      calls.push({ url: request.url, authorization: request.headers.get("authorization"), redirect: request.redirect });
      return new URL(request.url).pathname === "/redirect"
        ? new Response(null, { status: 302, headers: { location: "https://files.example.test/" } })
        : new Response("ok");
    })));
  });
});

describe("Browser and AI bindings", () => {
  it.effect("keeps the native responses and binding receivers", () =>
    Effect.gen(function*() {
      const response = new Response("ok");
      const browser = {
        async quickAction(action: string, payload: Record<string, unknown>) {
          expect(this).toBe(browser);
          expect(action).toBe("screenshot");
          expect(payload.url).toBe("https://example.test");
          return response;
        },
      };
      const search = {
        async websearch(request: { provider: string }) {
          expect(this).toBe(search);
          expect(request.provider).toBe("exa");
          return response;
        },
      };
      expect(yield* browserRunQuickActionEffect({ BROWSER: browser }, "screenshot", { url: "https://example.test" })).toBe(response);
      expect(yield* cloudflareWebSearchEffect(search, { gatewayId: "default", query: "test", provider: "exa" })).toBe(response);
      expect(yield* Effect.flip(browserRunQuickActionEffect({}, "screenshot", {})))
        .toMatchObject({ _tag: "ServiceUnavailableError", code: "browser_not_configured" });
    }));
});
