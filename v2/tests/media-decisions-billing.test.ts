import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { doStubUrl } from "./helpers/do-stub-hooks.ts";
import test from "node:test";
import { ApiError, type Env, type ProviderCredentials } from "../worker/src/types.ts";

// Replace only the Durable Object transport (same pattern as stateless-response-count.test.ts)
// so media.ts and decisions.ts execute end-to-end against a real local HTTP mock upstream without workerd.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const tenant = doStubUrl("tenant", specifier, context.parentURL, `
      export function getTenantStub(env) { return env.testTenant; }
      export async function assertByokInfraFunds() {}
      export function platformCreditReserve(env, tenantId) {
        if (tenantId === env.BUILDER_CUTOVER_CREDIT_TENANT_ID) {
          return { prefix: "builder-cutover-reserve:", note: "reserve", code: "builder_credit_reserve" };
        }
        return null;
      }
    `);
    if (tenant) return { url: tenant, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { handleImageGenerateRequest, handleSpeechRequest, handleTranscriptionRequest } = await import(
  "../worker/src/media.ts"
);
const { runDecisionClassifier } = await import("../worker/src/decisions.ts");
hooks.deregister();

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const SAMPLE_AUDIO_B64 = Buffer.from(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])).toString("base64");
const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x21, 0xff, 0xfb, 0x90, 0x64]);

function sseOpenAIResponses(text: string, inputTokens = 200, outputTokens = 40): string {
  return (
    `event: response.output_item.added\ndata: ${JSON.stringify({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
    })}\n\n` +
    `event: response.output_text.delta\ndata: ${JSON.stringify({
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      delta: text,
    })}\n\n` +
    `event: response.output_item.done\ndata: ${JSON.stringify({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text }] },
    })}\n\n` +
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
      },
    })}\n\n`
  );
}

interface MockTenantOptions {
  balanceUsd: number;
  /** Extra profile fields (monthly cap, month spend, hard cap). */
  profile?: Record<string, unknown>;
  providers?: Record<string, ProviderCredentials>;
  extraEnv?: Record<string, unknown>;
}

function makeMockEnv(opts: MockTenantOptions) {
  const settlements: Array<Record<string, unknown>> = [];
  const providers = opts.providers ?? {};
  const testTenant = {
    async getProfile() {
      return { id: "t_test", balanceUsd: opts.balanceUsd, ...(opts.profile ?? {}) };
    },
    // abuseMeteredBucket: no quota reservation, so a put goes straight to the bucket.
    async beginAbuseStorageWrite() {
      return null;
    },
    async getProviderSecret(provider: string) {
      return providers[provider] ?? null;
    },
    async getProviderSecretForScope(provider: string) {
      return providers[provider] ?? null;
    },
    async settleUsage(input: Record<string, unknown>) {
      settlements.push(input);
      return { settled: true };
    },
  };
  const env = {
    ...(opts.extraEnv ?? {}),
    TENANT_DO: {
      idFromName(name: string) {
        return name;
      },
      get() {
        return testTenant;
      },
    },
    testTenant,
  } as unknown as Env;
  return { env, settlements };
}

test("media endpoints enforce platform balance gate and settle BYOK at $0 with byok: true", async (t) => {
  let upstreamCalls = 0;
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    upstreamCalls++;
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/v1/audio/transcriptions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "hello world", languages: [{ code: "en" }], usage: { type: "duration", seconds: 30 } }));
      return;
    }
    if (pathname === "/v1/audio/speech") {
      res.writeHead(200, { "content-type": "audio/mpeg" });
      res.end(Buffer.from(MP3_BYTES));
      return;
    }
    if (pathname === "/v1/images/generations") {
      res.writeHead(200, { "content-type": "application/json" });
      // Images are billed per token from the reported usage: 20 text tokens in, 1,000 image tokens out.
      res.end(JSON.stringify({ data: [{ b64_json: PNG_1X1_B64 }], usage: { input_tokens: 20, output_tokens: 1000, input_tokens_details: { text_tokens: 20, image_tokens: 0 } } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;

  const jsonReq = (path: string, body: unknown) =>
    new Request(`https://media.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  // 1. $0 balance on platform key -> 402 insufficient_credits before calling upstream
  const { env: zeroPlatformEnv, settlements: zeroSettlements } = makeMockEnv({
    balanceUsd: 0,
    extraEnv: { OPENAI_API_KEY: "sk-platform", MEDIA_OPENAI_BASE_URL: baseUrl },
  });
  for (const fn of [
    () => handleTranscriptionRequest(zeroPlatformEnv, "t_zero", jsonReq("/v2/transcriptions", { audioBase64: SAMPLE_AUDIO_B64 })),
    () => handleSpeechRequest(zeroPlatformEnv, "t_zero", jsonReq("/v2/speech", { input: "hello" })),
    () => handleImageGenerateRequest(zeroPlatformEnv, "t_zero", jsonReq("/v2/images", { prompt: "a camel" })),
  ]) {
    await assert.rejects(
      fn,
      (err: unknown) => err instanceof ApiError && err.status === 402 && err.code === "insufficient_credits",
    );
  }
  assert.equal(upstreamCalls, 0, "balance gate must block before upstream fetch");
  assert.equal(zeroSettlements.length, 0);

  // 2. Credit-reserve tenant at $0 balance bypasses platform balance gate
  const { env: reserveEnv, settlements: reserveSettlements } = makeMockEnv({
    balanceUsd: 0,
    extraEnv: {
      OPENAI_API_KEY: "sk-platform",
      MEDIA_OPENAI_BASE_URL: baseUrl,
      BUILDER_CUTOVER_CREDIT_TENANT_ID: "t_reserve",
    },
  });
  const reserveRes = await handleImageGenerateRequest(
    reserveEnv,
    "t_reserve",
    jsonReq("/v2/images", { prompt: "reserved" }),
  );
  assert.equal(reserveRes.status, 200);
  assert.equal(reserveSettlements.length, 1);
  assert.equal(reserveSettlements[0]!.costUsd, 0.0301);
  assert.equal(reserveSettlements[0]!.byok, undefined);

  // 3. $0 balance WITH BYOK key bypasses balance gate and settles costUsd: 0 + byok: true
  const { env: byokEnv, settlements: byokSettlements } = makeMockEnv({
    balanceUsd: 0,
    providers: { openai: { provider: "openai", apiKey: "sk-customer-byok", baseUrl } },
    extraEnv: { OPENAI_API_KEY: "sk-platform" },
  });
  const byokTr = await handleTranscriptionRequest(
    byokEnv,
    "t_byok",
    jsonReq("/v2/transcriptions", { audioBase64: SAMPLE_AUDIO_B64, model: "openai/GPT-TRANSCRIBE" }),
  );
  assert.equal(byokTr.status, 200);
  const byokTrJson = (await byokTr.json()) as { costUsd: number };
  assert.equal(byokTrJson.costUsd, 0.00225, "catalog cost remains informational in JSON response");

  const byokImg = await handleImageGenerateRequest(
    byokEnv,
    "t_byok",
    jsonReq("/v2/images", { prompt: "byok camel" }),
  );
  assert.equal(byokImg.status, 200);
  const byokImgJson = (await byokImg.json()) as { costUsd: number };
  assert.equal(byokImgJson.costUsd, 0.0301, "catalog cost remains informational in JSON response");

  const byokSpeech = await handleSpeechRequest(
    byokEnv,
    "t_byok",
    jsonReq("/v2/speech", { input: "byok speech" }),
  );
  assert.equal(byokSpeech.status, 200);
  assert.equal(byokSpeech.headers.get("x-cost-usd"), "0");

  assert.equal(byokSettlements.length, 3);
  for (const s of byokSettlements) {
    assert.equal(s.costUsd, 0, `BYOK settlement ${s.refId} must have platform costUsd = 0`);
    assert.equal(s.byok, true, `BYOK settlement ${s.refId} must set byok: true`);
  }

  // 4. Funded platform-key calls settle full platform costUsd without byok flag
  const { env: fundedEnv, settlements: fundedSettlements } = makeMockEnv({
    balanceUsd: 5,
    extraEnv: { OPENAI_API_KEY: "sk-platform", MEDIA_OPENAI_BASE_URL: baseUrl },
  });
  await handleTranscriptionRequest(
    fundedEnv,
    "t_funded",
    jsonReq("/v2/transcriptions", { audioBase64: SAMPLE_AUDIO_B64, model: " OpenAI-Responses/GPT-TRANSCRIBE " }),
  );
  await handleImageGenerateRequest(
    fundedEnv,
    "t_funded",
    jsonReq("/v2/images", { prompt: "funded camel", model: " OpenAI/GPT-IMAGE-2.5-FLARE " }),
  );
  assert.equal(fundedSettlements.length, 2);
  assert.equal(fundedSettlements[0]!.model, "gpt-transcribe");
  assert.equal(fundedSettlements[1]!.model, "gpt-image-2.5-flare");
  assert.equal(fundedSettlements[0]!.costUsd, 0.00225);
  assert.equal(fundedSettlements[0]!.byok, undefined);
  assert.equal(fundedSettlements[1]!.costUsd, 0.0301);
  assert.equal(fundedSettlements[1]!.byok, undefined);
});

test("#1442: a configured first-party tenant at its hard monthly cap is refused before any media provider call", async (t) => {
  let upstreamCalls = 0;
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    upstreamCalls++;
    res.writeHead(500);
    res.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  const jsonReq = (path: string, body: unknown) =>
    new Request(`https://media.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const { env, settlements } = makeMockEnv({
    balanceUsd: 25,
    profile: { monthlyCapUsd: 100, monthSpendUsd: 100, hardMonthlyCap: true },
    extraEnv: { OPENAI_API_KEY: "sk-platform", MEDIA_OPENAI_BASE_URL: baseUrl, BUILDER_CUTOVER_CREDIT_TENANT_ID: "t_reserve" },
  });
  for (const fn of [
    () => handleTranscriptionRequest(env, "t_reserve", jsonReq("/v2/transcriptions", { audioBase64: SAMPLE_AUDIO_B64 })),
    () => handleSpeechRequest(env, "t_reserve", jsonReq("/v2/speech", { input: "hello" })),
    () => handleImageGenerateRequest(env, "t_reserve", jsonReq("/v2/images", { prompt: "a camel" })),
  ]) {
    await assert.rejects(fn, (err: unknown) => err instanceof ApiError && err.status === 402 && err.code === "monthly_cap_exceeded");
  }
  assert.equal(upstreamCalls, 0, "the hard cap must refuse before the provider is paid");
  assert.equal(settlements.length, 0);
});

test("#1442: a paid image is charged once even when its delivery or validation fails afterwards", async (t) => {
  let upstreamCalls = 0;
  let image = PNG_1X1_B64;
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    upstreamCalls++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ b64_json: image }], usage: { input_tokens: 20, output_tokens: 1000, input_tokens_details: { text_tokens: 20, image_tokens: 0 } } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  const puts: string[] = [];
  const { env, settlements } = makeMockEnv({
    balanceUsd: 5,
    extraEnv: {
      OPENAI_API_KEY: "sk-platform",
      MEDIA_OPENAI_BASE_URL: baseUrl,
      MEDIA_BUCKET: {
        async put(key: string) {
          puts.push(key);
          throw new Error("R2 unavailable");
        },
      },
    },
  });
  const request = () => new Request("https://media.test/v2/images", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "a camel" }),
  });

  // The R2 write fails after the provider returned a valid image with usage: the generation is still billed.
  await assert.rejects(() => handleImageGenerateRequest(env, "t_funded", request()), /R2 unavailable/);
  assert.equal(upstreamCalls, 1);
  assert.equal(puts.length, 1);
  assert.equal(settlements.length, 1, "the paid generation must be charged although delivery failed");
  assert.equal(settlements[0]!.costUsd, 0.0301);
  assert.match(String(settlements[0]!.refId), /^img:img_/);
  assert.equal(settlements[0]!.refId, `img:${puts[0]!.slice("images/".length)}`, "one image id for the charge and the object");

  // The provider returns bytes that fail validation: the generation was paid for, so it is billed and nothing is stored.
  image = Buffer.from("not an image").toString("base64");
  await assert.rejects(
    () => handleImageGenerateRequest(env, "t_funded", request()),
    (err: unknown) => err instanceof ApiError && err.status === 502 && err.code === "image_generation_failed",
  );
  assert.equal(upstreamCalls, 2);
  assert.equal(puts.length, 1, "an invalid image is never written");
  assert.equal(settlements.length, 2);
  assert.notEqual(settlements[1]!.refId, settlements[0]!.refId, "each generation is its own charge");
});

test("decisions enforce balance gate, avoid BYOK double-charge, and settle invalid-JSON 502 usage", async (t) => {
  let upstreamCalls = 0;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    upstreamCalls++;
    const bodyText = Buffer.concat(chunks).toString("utf8");
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (bodyText.includes("__INVALID_JSON__")) {
      res.end(sseOpenAIResponses("not-json {{{", 180, 35));
      return;
    }
    res.end(sseOpenAIResponses(JSON.stringify({ answers: { spam: { noul: 0.9 } } }), 200, 40));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  // 1. $0 balance on platform key is blocked with 402 across legacy, structured single, and batch
  const { env: zeroPlatformEnv, settlements: zeroSettlements } = makeMockEnv({
    balanceUsd: 0,
    extraEnv: {
      AZURE_OPENAI_LUNA_ENDPOINT: origin,
      AZURE_OPENAI_LUNA_API_KEY: "platform-luna-key",
    },
  });
  for (const payload of [
    { input: "refund", choices: ["billing", "sales"], model: "azure/gpt-6-luna" },
    { state: "spam?", questions: { spam: { type: "noul" as const, instructions: "Spam?" } }, model: "azure/gpt-6-luna" },
    { items: [{ state: "spam?", questions: { spam: { type: "noul" as const, instructions: "Spam?" } } }], model: "azure/gpt-6-luna" },
  ]) {
    await assert.rejects(
      () => runDecisionClassifier(zeroPlatformEnv, "t_zero", payload),
      (err: unknown) => err instanceof ApiError && err.status === 402 && err.code === "insufficient_credits",
    );
  }
  assert.equal(upstreamCalls, 0, "balance gate must block before any upstream LLM call");
  assert.equal(zeroSettlements.length, 0);

  // 2. $0 balance WITH BYOK key bypasses balance gate and settles costUsd: 0 + byok: true (no double-charge!)
  const { env: byokEnv, settlements: byokSettlements } = makeMockEnv({
    balanceUsd: 0,
    providers: { openai: { provider: "openai", apiKey: "sk-byok-decisions", baseUrl: `${origin}/v1` } },
    extraEnv: { OPENAI_API_KEY: "sk-platform-unused" },
  });
  const byokOut = await runDecisionClassifier(byokEnv, "t_byok", {
    model: "openai/gpt-4.1-mini",
    state: "suspicious link",
    questions: { spam: { type: "noul", instructions: "Is this spam?" } },
  });
  assert.ok(byokOut.costUsd > 0, "catalog cost stays in response for caller info");
  assert.equal(byokSettlements.length, 1);
  assert.equal(byokSettlements[0]!.costUsd, 0, "BYOK decision must settle at $0 platform cost");
  assert.equal(byokSettlements[0]!.byok, true);
  assert.equal(byokSettlements[0]!.inputTokens, 200);
  assert.equal(byokSettlements[0]!.outputTokens, 40);

  // 3. Invalid JSON on single structured decision throws 502 decision_failed AND settles LLM tokens
  const { env: fundedEnv, settlements: fundedSettlements } = makeMockEnv({
    balanceUsd: 5,
    extraEnv: {
      AZURE_OPENAI_LUNA_ENDPOINT: origin,
      AZURE_OPENAI_LUNA_API_KEY: "platform-luna-key",
    },
  });
  await assert.rejects(
    () =>
      runDecisionClassifier(fundedEnv, "t_funded", {
        model: "azure/gpt-6-luna",
        state: "__INVALID_JSON__ broken",
        questions: { spam: { type: "noul", instructions: "Is this spam?" } },
      }),
    (err: unknown) => err instanceof ApiError && err.status === 502 && err.code === "decision_failed",
  );
  assert.equal(fundedSettlements.length, 1, "invalid JSON after LLM completion must still be settled");
  assert.equal(fundedSettlements[0]!.inputTokens, 180);
  assert.equal(fundedSettlements[0]!.outputTokens, 35);
  assert.ok((fundedSettlements[0]!.costUsd as number) > 0);
  assert.equal(fundedSettlements[0]!.byok, undefined);

  // 4. Invalid JSON inside a structured batch still bills the tokens consumed by that failed item
  fundedSettlements.length = 0;
  const batchOut = await runDecisionClassifier(fundedEnv, "t_funded", {
    model: "azure/gpt-6-luna",
    items: [
      { state: "normal item", questions: { spam: { type: "noul", instructions: "Is this spam?" } } },
      { state: "__INVALID_JSON__ batch item", questions: { spam: { type: "noul", instructions: "Is this spam?" } } },
    ],
  });
  assert.ok("results" in batchOut);
  assert.ok("answers" in batchOut.results[0]!);
  assert.ok("error" in batchOut.results[1]!);
  assert.equal(fundedSettlements.length, 1);
  assert.equal(fundedSettlements[0]!.inputTokens, 200 + 180, "both valid and invalid-JSON item tokens must be billed");
  assert.equal(fundedSettlements[0]!.outputTokens, 40 + 35);
});
