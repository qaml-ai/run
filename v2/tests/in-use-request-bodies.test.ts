/**
 * The provider request body pi-ai builds for every model and billing mode production ran in the 7 days to 2026-12-02
 * (Analytics Engine, camelrun_runs_prod, blob6 model and blob10 billing; mock/ and tenant-defined providers left
 * out), compared with the bodies recorded on main before the retired-model change (fixtures/in-use-request-bodies.json).
 * A change to how models are called must leave these unchanged, or update the fixture on purpose.
 *
 * The same for a compaction's bounded summary request (fixtures/in-use-compaction-request-bodies.json, recorded on main
 * before #1440). A platform-funded run rebuilt for its resume (#1441) must send the same platform bodies.
 *
 * Re-record (on the commit whose bodies are the reference): RECORD_REQUEST_BODIES=1 node --test tests/in-use-request-bodies.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { normalizeContext, type Api, type Message, type Model } from "@earendil-works/pi-ai";
import { summarizeBounded } from "../worker/src/pi/bounded-compaction.ts";
import { agentThinkingLevel, buildPiModels, parsePiModelRef } from "../worker/src/pi/models.ts";
import type { Env, ProviderCredentials } from "../worker/src/types.ts";

const FIXTURE = new URL("./fixtures/in-use-request-bodies.json", import.meta.url);
const COMPACTION_FIXTURE = new URL("./fixtures/in-use-compaction-request-bodies.json", import.meta.url);

const PLATFORM = [
  "azure/gpt-6-luna",
  "azure/gpt-6.1-terra",
  "azure/gpt-6.2-sol",
  "anthropic/claude-sonnet-5-5",
  "openai/gpt-5.5",
  "anthropic/claude-haiku-5-5",
  "gemini/gemini-4-neon",
  "openai/gpt-4.1",
  "anthropic/claude-opus-5-5",
  "openrouter/anthropic/claude-haiku-5.5",
  "openrouter/deepseek/deepseek-v4.1-flash",
  "camelrun/strong",
  "openrouter/anthropic/claude-sonnet-5.5",
  "openai/gpt-4o-mini",
];

const BYOK = [
  "openrouter/openai/gpt-6-luna",
  "openai-codex/gpt-6-luna",
  "amazon-bedrock/anthropic.claude-opus-5-5",
  "anthropic/claude-sonnet-5-5",
  "openai-codex/gpt-6.1-sol",
  "amazon-bedrock/us.anthropic.claude-opus-5-5",
  "anthropic/claude-opus-5-5",
  "openrouter/anthropic/claude-sonnet-5.5:nitro",
  "anthropic/claude-haiku-5-5",
  "openrouter/deepseek/deepseek-v4.1-flash",
  "amazon-bedrock/global.anthropic.claude-sonnet-5-5",
  "amazon-bedrock/global.anthropic.claude-haiku-5-5",
  "openrouter/google/gemini-3.8-flash",
  "amazon-bedrock/us.anthropic.claude-fable-5-1",
  "openrouter/anthropic/claude-opus-5.5",
  "amazon-bedrock/global.anthropic.claude-fable-5-2",
  "amazon-bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0",
  "openrouter/z-ai/glm-5.3-flash:nitro",
  "amazon-bedrock/anthropic.claude-sonnet-5-5",
  "openrouter/anthropic/claude-fable-5.1:nitro",
  "openrouter/z-ai/glm-5.3:nitro",
  "amazon-bedrock/anthropic.claude-fable-5-1",
  "amazon-bedrock/anthropic.claude-haiku-5-5",
  "openrouter/x-ai/grok-4.7:nitro",
  "openai/gpt-6-luna",
];

const ENV = {
  OPENROUTER_API_KEY: "sk-or-platform",
  OPENAI_API_KEY: "sk-openai-platform",
  ANTHROPIC_API_KEY: "sk-ant-platform",
  GEMINI_API_KEY: "gemini-platform",
  AZURE_OPENAI_SOL_ENDPOINT: "https://sol.example.openai.azure.com",
  AZURE_OPENAI_SOL_API_KEY: "sol-key",
  AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.openai.azure.com",
  AZURE_OPENAI_LUNA_API_KEY: "luna-key",
  CAMELFS_BACKEND: "cloudflare",
  STRIPE_MODE: "live",
} as unknown as Env;

function record(provider: string): ProviderCredentials {
  switch (provider) {
    case "amazon-bedrock":
      return { provider, apiKey: "bedrock-api-key", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", apiStyle: "anthropic" };
    case "openai-codex":
      return {
        provider,
        apiKey: `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_internal" } })).toString("base64url")}.sig`,
      };
    default:
      return { provider, apiKey: `${provider}-tenant-key` };
  }
}

async function modelsFor(id: string, byok: boolean) {
  const ref = parsePiModelRef(id, ENV);
  const models = await buildPiModels({
    env: ENV,
    tenantId: "t_body",
    rawModel: id,
    prefetchedCredentials: { [ref.provider]: byok ? record(ref.provider) : null },
    credentialLookup: async () => null,
  });
  const model = models.getModel(ref.provider, ref.modelId);
  assert.ok(model, `${id}: not registered`);
  return { models, model: model as Model<Api>, level: agentThinkingLevel(null, `${ref.provider}/${ref.modelId}`, model.reasoning) };
}

/** The body of a compaction's first bounded summary request for `id`: a short thread, the agent's level. */
async function compactionBodyFor(id: string, byok: boolean): Promise<unknown> {
  const { models, model, level } = await modelsFor(id, byok);
  let body: unknown;
  const messages: Message[] = [
    { role: "user", content: "Summarize the order ORDER-7731.", timestamp: 1 },
    { role: "toolResult", toolCallId: "c1", toolName: "lookup", content: [{ type: "text", text: "ORDER-7731 shipped" }], isError: false, timestamp: 2 },
  ];
  await summarizeBounded({
    models: {
      completeSimple: (m, context, options) => {
        const ctl = new AbortController();
        return models.completeSimple(m, context, {
          ...options,
          signal: ctl.signal,
          onPayload: (payload: unknown) => {
            body ??= payload;
            ctl.abort();
            return undefined;
          },
          fetch: (async () => new Response("{}", { status: 400 })) as typeof fetch,
        });
      },
    },
    model,
    messages,
    reasoning: level ?? "off",
    sessionId: "session-fixture",
    now: () => 1,
    sleep: async () => {},
  }).catch(() => undefined);
  return body ?? { error: "no request" };
}

/** The body pi-ai builds for `id` with what an agent turn passes: a system prompt, a tool, and the agent's level. */
async function bodyFor(id: string, byok: boolean, opts: { pinned?: boolean } = {}): Promise<unknown> {
  const ref = parsePiModelRef(id, ENV);
  const models = await buildPiModels({
    env: ENV,
    tenantId: "t_body",
    rawModel: id,
    ...(opts.pinned ? {} : { prefetchedCredentials: { [ref.provider]: byok ? record(ref.provider) : null } }),
    // Every other key lookup (openai-responses, google): the tenant has none.
    credentialLookup: async () => null,
  });
  const model = models.getModel(ref.provider, ref.modelId);
  assert.ok(model, `${id}: not registered`);
  const level = agentThinkingLevel(null, `${ref.provider}/${ref.modelId}`, model.reasoning);
  const ctl = new AbortController();
  let body: unknown;
  let error: string | undefined;
  const context = normalizeContext({
    systemPrompt: "You are a fixture agent.",
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
    tools: [{ name: "lookup", description: "Look a thing up", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } as never }],
  });
  const stream = models.streamSimple(model, context, {
    signal: ctl.signal,
    ...(level ? { reasoning: level as "low" } : {}),
    onPayload: (payload: unknown) => {
      body = payload;
      ctl.abort();
      return undefined;
    },
    fetch: (async () => new Response("{}", { status: 400 })) as typeof fetch,
  });
  for await (const ev of stream) {
    if (ev.type === "error" && body === undefined) error = ev.error.errorMessage;
  }
  return body ?? { error };
}

test("the request body of every model production used last week is unchanged", async () => {
  const bodies: Record<string, unknown> = {};
  for (const [ids, byok] of [[PLATFORM, false], [BYOK, true]] as const) {
    for (const id of ids) bodies[`${byok ? "byok" : "platform"} ${id}`] = await bodyFor(id, byok);
  }
  if (process.env.RECORD_REQUEST_BODIES === "1") {
    writeFileSync(FIXTURE, `${JSON.stringify(bodies, null, 1)}\n`);
    return;
  }
  const recorded = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
  // As sent: JSON drops undefined fields, as the recording did.
  const sent = JSON.parse(JSON.stringify(bodies)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(bodies).sort(), Object.keys(recorded).sort());
  for (const key of Object.keys(recorded)) {
    assert.ok(!(recorded[key] as { error?: unknown }).error, `${key}: the reference has no body (${JSON.stringify(recorded[key])})`);
    assert.deepEqual(sent[key], recorded[key], key);
  }
});

test("the bounded compaction request of every model production used last week is unchanged", async () => {
  const bodies: Record<string, unknown> = {};
  for (const [ids, byok] of [[PLATFORM, false], [BYOK, true]] as const) {
    for (const id of ids) bodies[`${byok ? "byok" : "platform"} ${id}`] = await compactionBodyFor(id, byok);
  }
  if (process.env.RECORD_REQUEST_BODIES === "1") {
    writeFileSync(COMPACTION_FIXTURE, `${JSON.stringify(bodies, null, 1)}\n`);
    return;
  }
  const recorded = JSON.parse(readFileSync(COMPACTION_FIXTURE, "utf8")) as Record<string, unknown>;
  const sent = JSON.parse(JSON.stringify(bodies)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(bodies).sort(), Object.keys(recorded).sort());
  for (const key of Object.keys(recorded)) {
    assert.ok(!(recorded[key] as { error?: unknown }).error, `${key}: the reference has no body (${JSON.stringify(recorded[key])})`);
    assert.deepEqual(sent[key], recorded[key], key);
  }
});

test("a platform-funded run rebuilt for its resume sends the body it started with, for every model (#1441)", async () => {
  // refreshModels for a resumed platform run: no prefetched key, and every provider lookup (aliases too) answers none.
  const recorded = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
  for (const id of PLATFORM) {
    const body = await bodyFor(id, false, { pinned: true });
    assert.deepEqual(JSON.parse(JSON.stringify(body)), recorded[`platform ${id}`], id);
  }
});
