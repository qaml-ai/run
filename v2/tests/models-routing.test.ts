import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { isReasoningModel, modelPriceStatus } from "../worker/src/pi/models.ts";

test("OpenAI /v1/responses routing, BYOK provider defaults, pricing, and full v1 model catalog", async (t) => {
  const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    captured.push({ path: pathname, body });
    res.setHeader("Content-Type", "text/event-stream");
    if (pathname.includes("/responses")) {
      const events = [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
        },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok-responses" },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "message",
            id: "msg_1",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "ok-responses" }],
          },
        },
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            output: [],
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        },
      ];
      res.end(events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("") + "data: [DONE]\n\n");
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "ok-chat" }, finish_reason: "stop" }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const port = (upstream.address() as { port: number }).port;
  const mockUrl = `http://127.0.0.1:${port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-models-routing-"));
  const config = join(dir, "wrangler.json");
  const adminKey = "fixture-models-admin";
  writeFileSync(
    config,
    JSON.stringify({
      name: "models-routing-test",
      main: fileURLToPath(new URL("./fixtures/models-routing-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: adminKey,
        VAULT_SECRET: "fixture-models-vault-32-bytes-min",
        DEFAULT_MODEL: "azure/gpt-6.1-terra",
        OPENAI_API_KEY: "sk-platform-openai-test",
        AZURE_OPENAI_SOL_ENDPOINT: mockUrl,
        AZURE_OPENAI_SOL_API_KEY: "fixture-azure-sol-key",
      },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
        ],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://models-routing.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;

  const resolveEndpoint = async (payload: Record<string, unknown>) => {
    const res = await worker.fetch(`${origin}/_test/resolve`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  await t.test("all OpenAI models route to openai-responses by default (platform and BYOK), honoring explicit openai-chat override", async () => {
    const openAiModels = [
      "openai/gpt-6-luna",
      "openai/gpt-5.4",
      "openai/gpt-5.3-codex",
      "openai/gpt-6.2-sol",
      "openai/gpt-6.3-astra",
      "gpt-6.3-astra",
      "openai/gpt-6.1-terra",
      "openai/gpt-5.6-terra",
      "openai/gpt-4.1",
      "openai/gpt-4o",
      "gpt-5.4",
      "gpt-6.1-terra",
      "gpt-4.1",
    ];

    for (const model of ["openai/gpt-5", "openai/o3", "openai/o4-mini", "o3", "openai-responses/gpt-5-nano"]) {
      for (const credentials of [null, { provider: "openai", apiKey: "fixture" }]) {
        const refused = await resolveEndpoint({ model, credentials });
        assert.equal(refused.status, 400, model);
        assert.equal((refused.json.error as { code: string }).code, "model_retired");
      }
    }

    for (const model of openAiModels) {
      // Platform OPENAI_API_KEY
      const platform = await resolveEndpoint({ model, credentials: null });
      assert.equal(platform.status, 200, `${model}: ${JSON.stringify(platform.json)}`);
      assert.equal(platform.json.protocol, "openai-responses", `${model} should default to openai-responses`);
      assert.equal(platform.json.baseUrl, "https://api.openai.com/v1");
      assert.equal(platform.json.apiKey, "sk-platform-openai-test");

      // BYOK stored under provider "openai" with no apiStyle
      const byok = await resolveEndpoint({
        model,
        credentials: { provider: "openai", apiKey: "sk-byok-openai" },
      });
      assert.equal(byok.status, 200);
      assert.equal(byok.json.protocol, "openai-responses", `${model} BYOK should default to openai-responses`);
      assert.equal(byok.json.apiKey, "sk-byok-openai");
    }

    // Explicit tenant apiStyle: "openai-chat" override is respected
    const forcedChat = await resolveEndpoint({
      model: "openai/gpt-5.4",
      credentials: { provider: "openai", apiKey: "sk-byok-chat", apiStyle: "openai-chat" },
    });
    assert.equal(forcedChat.status, 200);
    assert.equal(forcedChat.json.protocol, "openai-chat");
    assert.equal(forcedChat.json.baseUrl, "https://api.openai.com/v1");
  });

  await t.test("xai and other v1 BYOK providers resolve default endpoints and never leak platform OPENAI_API_KEY", async () => {
    // Missing xai key MUST fail with 400 missing_provider_key (never leak OPENAI_API_KEY!)
    const missingXai = await resolveEndpoint({ model: "xai/grok-4.7", credentials: null });
    assert.equal(missingXai.status, 400);

    const xai = await resolveEndpoint({
      model: "xai/grok-4.7",
      credentials: { provider: "xai", apiKey: "xai-key" },
    });
    assert.equal(xai.status, 200);
    assert.equal(xai.json.protocol, "openai-responses");
    assert.equal(xai.json.baseUrl, "https://api.x.ai/v1");
    assert.equal(xai.json.modelId, "grok-4.7");

    const providerExpectations: Array<[string, string, string]> = [
      ["deepseek/deepseek-flash", "openai-chat", "https://api.deepseek.com"],
      ["deepseek/deepseek-v4-pro", "openai-chat", "https://api.deepseek.com"],
      ["groq/llama-3.3-70b-versatile", "openai-chat", "https://api.groq.com/openai/v1"],
      ["mistral/mistral-large-latest", "openai-chat", "https://api.mistral.ai/v1"],
      ["together/meta-llama/Llama-3.3-70B-Instruct-Turbo", "openai-chat", "https://api.together.ai/v1"],
      ["fireworks/accounts/fireworks/models/deepseek-v3p1", "openai-chat", "https://api.fireworks.ai/inference/v1"],
      ["cerebras/llama3.1-8b", "openai-chat", "https://api.cerebras.ai/v1"],
      ["moonshotai/kimi-k2.5", "openai-chat", "https://api.moonshot.ai/v1"],
      ["minimax/MiniMax-M2.5", "anthropic", "https://api.minimax.io/anthropic"],
      ["zai/glm-5", "openai-chat", "https://api.z.ai/api/coding/paas/v4"],
      ["baseten/deepseek-ai/DeepSeek-V3.2", "openai-chat", "https://inference.baseten.co/v1"],
      ["nvidia/meta/llama-3.3-70b-instruct", "openai-chat", "https://integrate.api.nvidia.com/v1"],
      ["huggingface/deepseek-ai/DeepSeek-V3.2", "openai-chat", "https://router.huggingface.co/v1"],
    ];

    for (const [model, expectedProtocol, expectedBaseUrl] of providerExpectations) {
      const provider = model.split("/")[0]!;
      const missing = await resolveEndpoint({ model, credentials: null });
      assert.equal(missing.status, 400, `${model} must require its own key`);

      // Most of these ids are not in the catalog: a tenant's own model runs on what it declares, never a guessed window.
      const modelId = model.slice(provider.length + 1);
      const undeclared = await resolveEndpoint({ model, credentials: { provider, apiKey: `key-${provider}` } });
      if (undeclared.status !== 200) {
        assert.equal((undeclared.json.error as { code?: string } | undefined)?.code, "model_context_unknown", `${model}: ${JSON.stringify(undeclared.json)}`);
      }
      const resolved = await resolveEndpoint({
        model,
        credentials: { provider, apiKey: `key-${provider}`, models: { [modelId]: { contextWindow: 131_072, maxTokens: 8_192 } } },
      });
      assert.equal(resolved.status, 200, `${model}: ${JSON.stringify(resolved.json)}`);
      assert.equal(resolved.json.protocol, expectedProtocol, model);
      assert.equal(resolved.json.baseUrl, expectedBaseUrl, model);
    }

    // Both google/* and gemini/* resolve to gemini protocol
    for (const model of ["gemini/gemini-3.5-flash", "google/gemini-3.5-flash"]) {
      const resolved = await resolveEndpoint({
        model,
        credentials: { provider: "google", apiKey: "gem-key" },
      });
      assert.equal(resolved.status, 200);
      assert.equal(resolved.json.protocol, "gemini");
      assert.equal(resolved.json.modelId, "gemini-3.5-flash");
    }
  });

  await t.test("streamOpenAiResponses and streamOpenAiChat send compatible payloads for reasoning vs non-reasoning models", async () => {
    const stream = async (body: Record<string, unknown>) => {
      const res = await worker.fetch(`${origin}/_test/stream`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, await res.clone().text());
      return captured.at(-1)!;
    };

    // Reasoning model on OpenAI Responses: store: false, no temperature, prompt_cache_key sent
    const r54 = await stream({
      model: "openai/gpt-5.4",
      temperature: 0.7,
      maxOutputTokens: 256,
      promptCacheKey: "agent-key-123",
      credentials: { provider: "openai", apiKey: "sk-test", baseUrl: `${mockUrl}/v1` },
    });
    assert.equal(r54.path, "/v1/responses");
    assert.equal(r54.body.store, false);
    assert.equal(r54.body.temperature, undefined);
    assert.equal(r54.body.max_output_tokens, 256);
    assert.equal(r54.body.prompt_cache_key, "agent-key-123");

    // Non-reasoning model on OpenAI Responses: includes temperature
    const r41 = await stream({
      model: "openai/gpt-4.1",
      temperature: 0.3,
      maxOutputTokens: 128,
      credentials: { provider: "openai", apiKey: "sk-test", baseUrl: `${mockUrl}/v1` },
    });
    assert.equal(r41.path, "/v1/responses");
    assert.equal(r41.body.temperature, 0.3);
    assert.equal(r41.body.max_output_tokens, 128);
    assert.equal(r41.body.store, false);

    // Forced openai-chat on OpenAI reasoning model: uses max_completion_tokens, omits temperature
    const rChatReasoning = await stream({
      model: "openai/gpt-6-luna",
      temperature: 0.7,
      maxOutputTokens: 512,
      credentials: { provider: "openai", apiKey: "sk-test", baseUrl: `${mockUrl}/v1`, apiStyle: "openai-chat" },
    });
    assert.equal(rChatReasoning.path, "/v1/chat/completions");
    assert.equal(rChatReasoning.body.max_completion_tokens, 512);
    assert.equal(rChatReasoning.body.max_tokens, undefined);
    assert.equal(rChatReasoning.body.temperature, undefined);

    // OpenRouter chat completions keeps temperature and sends a max token cap
    const rOpenRouter = await stream({
      model: "openrouter/openai/gpt-5",
      temperature: 0.5,
      maxOutputTokens: 512,
      credentials: { provider: "openrouter", apiKey: "or-test", baseUrl: `${mockUrl}/v1` },
    });
    assert.equal(rOpenRouter.path, "/v1/chat/completions");
    assert.equal(rOpenRouter.body.max_tokens ?? rOpenRouter.body.max_completion_tokens, 512);
    assert.equal(rOpenRouter.body.temperature, 0.5);
  });

  await t.test("DEFAULT_MODEL_ID is azure/gpt-6-luna and both platform Azure models route to Responses with reasoning low", async () => {
    const defRes = await worker.fetch(`${origin}/_test/default-model`);
    assert.equal(defRes.status, 200);
    assert.deepEqual(await defRes.json(), { defaultModelId: "azure/gpt-6-luna" });

    for (const model of ["azure/gpt-6.1-terra", "camelrun/default", ""]) {
      const resolved = await resolveEndpoint({ model, credentials: null });
      assert.equal(resolved.status, 200, `${model}: ${JSON.stringify(resolved.json)}`);
      assert.equal(resolved.json.protocol, "openai-responses");
      assert.equal(resolved.json.providerName, "azure");
      assert.equal(resolved.json.modelId, "gpt-6.1-terra");
      assert.equal(resolved.json.baseUrl, `${mockUrl}/openai/v1`);
      assert.equal(resolved.json.apiKey, "fixture-azure-sol-key");
    }

    const solResolved = await resolveEndpoint({ model: "azure/gpt-6.2-sol", credentials: null });
    assert.equal(solResolved.status, 200, JSON.stringify(solResolved.json));
    assert.equal(solResolved.json.protocol, "openai-responses");
    assert.equal(solResolved.json.providerName, "azure");
    assert.equal(solResolved.json.modelId, "gpt-6.2-sol");
    assert.equal(solResolved.json.baseUrl, `${mockUrl}/openai/v1`);
    assert.equal(solResolved.json.apiKey, "fixture-azure-sol-key");

    const stream = async (body: Record<string, unknown>) => {
      const res = await worker.fetch(`${origin}/_test/stream`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, await res.clone().text());
      return captured.at(-1)!;
    };

    const terraStream = await stream({ model: "azure/gpt-6.1-terra", temperature: 0.4 });
    assert.equal(terraStream.path, "/openai/v1/responses");
    assert.equal(terraStream.body.model, "gpt-6.1-terra");
    assert.deepEqual(terraStream.body.reasoning, { effort: "low", summary: "auto" });
    assert.deepEqual(terraStream.body.include, ["reasoning.encrypted_content"]);
    assert.equal(terraStream.body.store, false);
    assert.equal(terraStream.body.temperature, undefined);

    const solStream = await stream({ model: "azure/gpt-6.2-sol", temperature: 0.4 });
    assert.equal(solStream.path, "/openai/v1/responses");
    assert.equal(solStream.body.model, "gpt-6.2-sol");
    assert.deepEqual(solStream.body.reasoning, { effort: "low", summary: "auto" });
    assert.deepEqual(solStream.body.include, ["reasoning.encrypted_content"]);
    assert.equal(solStream.body.store, false);
    assert.equal(solStream.body.temperature, undefined);
  });

  await t.test("streamOpenAiResponses normalizes tool call_id > 64 chars deterministically while preserving <= 64-char IDs", async () => {
    const stream = async (body: Record<string, unknown>) => {
      const res = await worker.fetch(`${origin}/_test/stream`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, await res.clone().text());
      return captured.at(-1)!;
    };

    const longIdA = `call_openrouter_a_${"a".repeat(65)}`;
    const longIdB = `call_openrouter_b_${"b".repeat(65)}`;
    const exact64Id = `call_${"x".repeat(59)}`;
    const shortId = "call_short_123";
    assert.equal(longIdA.length, 83);
    assert.equal(longIdB.length, 83);
    assert.equal(exact64Id.length, 64);

    const messages = [
      { role: "user", text: "Run tools" },
      {
        role: "assistant",
        toolCalls: [
          { id: longIdA, name: "tool_a", argumentsJson: "{}", args: {} },
          { id: longIdB, name: "tool_b", argumentsJson: "{}", args: {} },
          { id: exact64Id, name: "tool_64", argumentsJson: "{}", args: {} },
          { id: shortId, name: "tool_short", argumentsJson: "{}", args: {} },
        ],
      },
      { role: "tool", toolCallId: longIdA, text: "out_a" },
      { role: "tool", toolCallId: longIdB, text: "out_b" },
      { role: "tool", toolCallId: exact64Id, text: "out_64" },
      { role: "tool", toolCallId: shortId, text: "out_short" },
    ];

    const first = await stream({ model: "azure/gpt-6.1-terra", messages });
    const second = await stream({ model: "azure/gpt-6.1-terra", messages });
    assert.equal(first.path, "/openai/v1/responses");

    const input1 = first.body.input as Array<{ type?: string; call_id?: string; name?: string; output?: string }>;
    const input2 = second.body.input as Array<{ type?: string; call_id?: string; name?: string; output?: string }>;
    const calls1 = input1.filter((item) => item.type === "function_call");
    const outputs1 = input1.filter((item) => item.type === "function_call_output");
    const calls2 = input2.filter((item) => item.type === "function_call");
    assert.equal(calls1.length, 4);
    assert.equal(outputs1.length, 4);

    // Every emitted call_id must be non-empty and <= 64 chars, and match between call & output.
    for (let i = 0; i < calls1.length; i++) {
      const callId = calls1[i]!.call_id!;
      assert.ok(callId.length > 0 && callId.length <= 64, `invalid call_id length (${callId.length}): ${callId}`);
      assert.equal(outputs1[i]!.call_id, callId, `mismatched function_call_output.call_id at index ${i}`);
      assert.equal(calls2[i]!.call_id, callId, `non-deterministic call_id at index ${i}`);
    }

    // Long IDs normalize to distinct <= 64-char IDs; <= 64-char IDs are preserved verbatim.
    assert.notEqual(calls1[0]!.call_id, longIdA);
    assert.notEqual(calls1[1]!.call_id, longIdB);
    assert.notEqual(calls1[0]!.call_id, calls1[1]!.call_id);
    assert.equal(calls1[0]!.call_id!.length, 64);
    assert.equal(calls1[1]!.call_id!.length, 64);
    assert.equal(calls1[2]!.call_id, exact64Id);
    assert.equal(calls1[3]!.call_id, shortId);
  });

  await t.test("calculatePiCostUsd and getModelContextWindow cover restored v1 catalog models and long-context tiers", async () => {
    const check = async (model: string, inputTokens: number, outputTokens: number, cacheReadTokens = 0) => {
      const res = await worker.fetch(`${origin}/_test/pricing`, {
        method: "POST",
        body: JSON.stringify({ model, inputTokens, outputTokens, cacheReadTokens }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as { contextWindow: number; costUsd: number };
    };

    // openai/gpt-5.4: $2.50 in, $15 out, $0.25 cacheRead; >272k tier $5 in, $22.50 out, $0.50 cacheRead
    const g54 = await check("openai/gpt-5.4", 100_000, 10_000, 50_000);
    assert.equal(g54.contextWindow, 272_000);
    // 50k*2.5 + 50k*0.25 + 10k*15 = 0.125 + 0.0125 + 0.15 = 0.2875
    assert.equal(g54.costUsd, 0.2875);

    const g54Long = await check("openai/gpt-5.4", 300_000, 10_000, 100_000);
    // 200k*5 + 100k*0.5 + 10k*22.5 = 1.0 + 0.05 + 0.225 = 1.275
    assert.equal(g54Long.costUsd, 1.275);

    // openai/gpt-5-mini: $0.25 in, $2 out, $0.025 cacheRead, ctx 400_000
    const g5m = await check("openai/gpt-5-mini", 100_000, 10_000, 0);
    assert.equal(g5m.contextWindow, 400_000);
    assert.equal(g5m.costUsd, 0.045);

    // openai/o3: $2 in, $8 out, $0.50 cacheRead, ctx 200_000
    const o3 = await check("openai/o3", 100_000, 10_000, 0);
    assert.equal(o3.contextWindow, 200_000);
    assert.equal(o3.costUsd, 0.28);

    // anthropic/claude-sonnet-5-5: $2 in, $10 out, $0.10 cacheRead, ctx 1_000_000
    const s55 = await check("anthropic/claude-sonnet-5-5", 100_000, 10_000, 80_000);
    assert.equal(s55.contextWindow, 1_000_000);
    // 20k*2 + 80k*0.1 + 10k*10 = 0.04 + 0.008 + 0.1 = 0.148
    assert.equal(s55.costUsd, 0.148);

    // azure/gpt-6.1-terra: $1 in, $5 out, $0.05 cacheRead, ctx 1_050_000; >272k tier $2 in, $7.50 out, $0.10 cacheRead
    const terraShort = await check("azure/gpt-6.1-terra", 100_000, 10_000, 80_000);
    assert.equal(terraShort.contextWindow, 1_050_000);
    // 20k*1 + 80k*0.05 + 10k*5 = 0.02 + 0.004 + 0.05 = 0.074
    assert.equal(terraShort.costUsd, 0.074);

    const terraLong = await check("azure/gpt-6.1-terra", 300_000, 10_000, 200_000);
    // 100k*2 + 200k*0.10 + 10k*7.5 = 0.20 + 0.02 + 0.075 = 0.295
    assert.equal(terraLong.costUsd, 0.295);

    // gemini/gemini-3.5-flash and google/gemini-3.5-flash: $1.50 in, $9 out, ctx 1_048_576
    const gem35 = await check("gemini/gemini-3.5-flash", 100_000, 10_000, 0);
    const goog35 = await check("google/gemini-3.5-flash", 100_000, 10_000, 0);
    assert.equal(gem35.contextWindow, 1_048_576);
    assert.equal(gem35.costUsd, 0.24);
    assert.deepEqual(goog35, gem35);
  });

  await t.test("GET /v2/models returns full v1 catalog with accurate availability flags", async () => {
    const owner = await CamelRun.createTenant({
      baseUrl: origin,
      fetch: fetcher,
      adminKey,
      name: "catalog-owner",
      initialCreditsUsd: 5,
    });
    const headers = { Authorization: `Bearer ${owner.apiKey}` };

    type View = import("../worker/src/models.ts").V2ModelView;
    const list = async (query: string): Promise<View[]> => {
      const res = await worker.fetch(`${origin}/v2/models${query}`, { headers });
      assert.equal(res.status, 200);
      return (await res.json()) as View[];
    };

    // Default: usable models only.
    const openaiModels = await list("?provider=openai");
    assert.ok(openaiModels.length >= 30, `expected >= 30 usable OpenAI models, got ${openaiModels.length}`);
    assert.ok(openaiModels.every((m) => m.available && !m.unavailableReason), "the default lists usable models only");
    for (const id of ["openai/gpt-6-luna", "openai/gpt-5.4", "openai/gpt-6.1-terra", "openai/gpt-5.3-codex", "openai/gpt-6.2-sol", "openai/gpt-5.6-sol", "openai/gpt-4.1"]) {
      assert.ok(openaiModels.some((m) => m.id === id), `missing ${id}`);
    }
    const astra = openaiModels.find((m) => m.id === "openai/gpt-6.3-astra");
    assert.ok(astra);
    assert.equal(astra.provider, "openai");
    assert.equal(astra.contextWindow, 1_050_000);
    assert.equal(astra.maxTokens, 128_000);
    assert.deepEqual(astra.input, ["text", "image"]);
    assert.equal(astra.reasoning, true);
    assert.equal(isReasoningModel("gpt-6.3-astra"), true);
    // Retired ids keep their billing rows but are not offered; chat-latest is refused for the platform's key.
    const allOpenai = await list("?provider=openai&include=unavailable");
    for (const id of ["gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5-pro", "o3", "o3-pro", "o1", "o1-pro", "o3-mini", "o4-mini", "gpt-4", "gpt-4-turbo", "gpt-4.1-nano", "gpt-4o-2024-05-13", "gpt-5-chat-latest", "gpt-5.3-codex-spark"]) {
      assert.ok(!openaiModels.some((m) => m.id === `openai/${id}`), `openai/${id} must not be offered`);
      const row = allOpenai.find((m) => m.id === `openai/${id}`);
      assert.equal(row?.unavailableReason, id === "gpt-5.3-codex-spark" ? "retired" : "model_retired", `openai/${id}`);
      if (id !== "gpt-5.3-codex-spark") assert.ok(openaiModels.some(m => m.id === row?.replacement));
      assert.equal(row?.available, false);
    }
    const chatLatest = allOpenai.find((m) => m.id === "openai/chat-latest");
    if (chatLatest) assert.equal(chatLatest.unavailableReason, "not_offered_by_provider");
    assert.equal((await list("?provider=openai&available=false")).length, allOpenai.length, "available=false is include=unavailable");
    assert.ok((await list("?provider=openai&available=true")).every((m) => m.available));

    // ?provider=google maps cleanly to gemini catalog; this runtime has no GEMINI_API_KEY.
    const googleModels = await list("?provider=google&include=unavailable");
    assert.ok(googleModels.length >= 23, `expected >= 23 Google/Gemini models, got ${googleModels.length}`);
    assert.ok(googleModels.some((m) => m.id === "gemini/gemini-3.5-flash"));
    assert.ok(googleModels.some((m) => m.id === "gemini/gemini-4-carbon"));
    assert.equal(googleModels.find((m) => m.id === "gemini/gemini-3.5-flash")?.unavailableReason, "platform_key_missing");
    assert.equal((await list("?provider=google")).length, 0);

    // Azure: Terra and Sol run on the Sol endpoint; Luna needs its own (this runtime has none), never Sol's.
    const availAzure = (await list("?provider=azure")).map((m) => m.id).sort();
    assert.deepEqual(availAzure, ["azure/gpt-6.1-terra", "azure/gpt-6.2-sol"]);
    const luna = (await list("?provider=azure&include=unavailable")).find((m) => m.id === "azure/gpt-6-luna");
    assert.equal(luna?.unavailableReason, "platform_key_missing");
    const otherAzure = (await list("?provider=azure&include=unavailable")).find((m) => m.id === "azure/gpt-5");
    if (otherAzure) assert.equal(otherAzure.unavailableReason, "no_tenant_key");

    // A key scope never falls back to platform keys.
    const scoped = await list("?provider=openai&include=unavailable&keyScope=nothing-here");
    assert.equal(scoped.find((m) => m.id === "openai/gpt-6-luna")?.unavailableReason, "scope_excludes_platform");
    assert.equal((await list("?provider=openai&keyScope=nothing-here")).length, 0);

    // Full catalog includes xai, anthropic, openrouter, etc.
    const allModels = await list("?include=unavailable");
    assert.ok(allModels.length >= 500, `expected full v1 catalog, got ${allModels.length}`);
    assert.equal(allModels.filter((m) => m.provider === "xai").length, 4);
    assert.ok(allModels.filter((m) => m.provider === "anthropic").length >= 19);
    // Retired by Anthropic: still listed (its usage keeps its price), unavailable, with the replacement.
    const haiku35 = allModels.find((m) => m.id === "anthropic/claude-3-5-haiku-latest") as (typeof allModels)[number] & { replacement?: string; retiredOn?: string };
    assert.equal(haiku35?.available, false);
    assert.equal(haiku35?.unavailableReason, "model_retired");
    assert.equal(haiku35?.replacement, "anthropic/claude-haiku-5-5");
    assert.equal(haiku35?.retiredOn, "2026-02-19");
    assert.equal(allModels.find((m) => m.id === "anthropic/claude-sonnet-4-0")?.unavailableReason, "model_retired");
    assert.ok(!(await list("")).some((m) => m.id === "anthropic/claude-3-5-haiku-latest"), "a retired model is never offered");
    assert.ok(allModels.some((m) => m.id === "anthropic/claude-fable-5-2"));
    const batch = allModels.filter((m) => m.id.endsWith(":batch"));
    assert.ok(batch.length > 0 && batch.every((m) => m.unavailableReason === "batch_only"));
    assert.ok(allModels.filter((m) => m.provider === "xai").every((m) => m.unavailableReason === "no_tenant_key"));
    const usable = await list("");
    assert.ok(usable.every((m) => m.available));
    assert.ok(!usable.some((m) => m.id.endsWith(":batch")));
    // Guard: nothing offered on the platform key lacks a price to bill (item: zero-priced models).
    for (const m of usable) assert.notEqual(modelPriceStatus(m.id), "unknown", m.id);
  });

  await t.test("GET /v2/models filters by q and reasoning, and pages only when asked (limit/cursor)", async () => {
    const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey, name: "catalog-pager", initialCreditsUsd: 5 });
    const headers = { Authorization: `Bearer ${owner.apiKey}` };
    const get = async (query: string) => {
      const res = await worker.fetch(`${origin}/v2/models${query}`, { headers });
      return { status: res.status, body: (await res.json()) as any };
    };
    type View = { id: string; reasoning: boolean; maxTokens?: number; cost: Record<string, unknown> | null };

    // q and reasoning narrow the array; nothing is merged across providers.
    const luna = (await get("?include=unavailable&q=GPT-6-LUNA")).body as View[];
    assert.ok(luna.length >= 3 && luna.every((m) => m.id.toLowerCase().includes("gpt-6-luna")));
    for (const id of ["azure/gpt-6-luna", "openai/gpt-6-luna"]) assert.ok(luna.some((m) => m.id === id), id);
    const openai = (await get("?provider=openai")).body as View[];
    const reasoning = (await get("?provider=openai&reasoning=true")).body as View[];
    const plain = (await get("?provider=openai&reasoning=false")).body as View[];
    assert.ok(reasoning.length > 0 && plain.length > 0);
    assert.ok(reasoning.every((m) => m.reasoning) && plain.every((m) => !m.reasoning));
    assert.equal(reasoning.length + plain.length, openai.length);
    assert.equal((await get("?reasoning=yes")).status, 400);

    // Without limit or cursor the reply stays the whole array of full objects (SDKs, console, Terraform, Zapier).
    const all = (await get("?include=unavailable")).body as View[];
    assert.ok(Array.isArray(all) && all.length > 100);

    // Paging: every model exactly once, in order, total and defaultModel on each page.
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const { status, body } = await get(`?include=unavailable&limit=100${cursor ? `&cursor=${cursor}` : ""}`);
      assert.equal(status, 200);
      assert.equal(body.total, all.length);
      assert.equal(typeof body.defaultModel, "string");
      assert.ok(body.models.length <= 100);
      assert.ok(typeof body.models[0].maxTokens === "number" || body.models[0].maxTokens === null, "REST pages are full by default");
      seen.push(...(body.models as View[]).map((m) => m.id));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor && pages < 50);
    assert.deepEqual(seen, all.map((m) => m.id), "no duplicates or gaps across pages");
    assert.ok(pages > 1);

    // The default page size, the cap, and the compact view.
    const first = (await get("?cursor=0")).body;
    assert.equal(first.models.length, Math.min(30, first.total));
    assert.equal((await get("?limit=1000")).body.models.length, Math.min(100, first.total));
    const compact = (await get("?limit=5&detail=false")).body;
    assert.deepEqual(Object.keys(compact.models[0]).filter((k) => !["unavailableReason", "replacement"].includes(k)).sort(),
      ["available", "contextWindow", "cost", "id", "modelId", "provider", "reasoning"]);
    assert.equal((await get("?limit=0")).status, 400);
    assert.equal((await get("?detail=maybe&limit=5")).status, 400);
    assert.equal((await get("?detail=maybe")).status, 400, "detail is validated without paging too");
    const compactAll = (await get("?provider=openai&detail=false")).body as View[];
    assert.ok(Array.isArray(compactAll) && compactAll.length === openai.length);
    assert.equal(compactAll[0]!.maxTokens, undefined, "detail=false is honoured on the unpaged array");
    const none = (await get("?q=no-such-model-anywhere&limit=30")).body;
    assert.deepEqual([none.models, none.total, none.nextCursor], [[], 0, undefined]);
    const past = (await get("?cursor=99999")).body;
    assert.deepEqual([past.models.length, past.nextCursor], [0, undefined]);
    const bad = await get("?cursor=abc");
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "invalid_cursor");
  });
});
