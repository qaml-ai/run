/**
 * The models production used, the environment and credentials, and the body pi-ai builds for a model with what an agent
 * turn passes, shared by in-use-request-bodies.test.ts (the source) and split-build-request-bodies.test.ts (the deployed
 * split build). `deps` is the code under test: camelRun's pi/models.ts and pi-ai's normalizeContext.
 */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { agentThinkingLevel as AgentThinkingLevel, buildPiModels as BuildPiModels, parsePiModelRef as ParsePiModelRef } from "../../worker/src/pi/models.ts";
import type { normalizeContext as NormalizeContext } from "@earendil-works/pi-ai";
import type { Env, ProviderCredentials } from "../../worker/src/types.ts";

export interface BodyDeps {
  buildPiModels: typeof BuildPiModels;
  parsePiModelRef: typeof ParsePiModelRef;
  agentThinkingLevel: typeof AgentThinkingLevel;
  normalizeContext: typeof NormalizeContext;
}

export const PLATFORM = [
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

export const BYOK = [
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

export const ENV = {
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

export function record(provider: string): ProviderCredentials {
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

export async function modelsFor(id: string, byok: boolean, deps?: BodyDeps) {
  const { parsePiModelRef, buildPiModels, agentThinkingLevel } = deps ?? (await sourceDeps());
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

/** The body pi-ai builds for `id` with what an agent turn passes: a system prompt, a tool, and the agent's level. */
export async function bodyFor(id: string, byok: boolean, opts: { pinned?: boolean } = {}, deps?: BodyDeps): Promise<unknown> {
  const { parsePiModelRef, buildPiModels, agentThinkingLevel, normalizeContext } = deps ?? (await sourceDeps());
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


/** The source modules (the default): camelRun's pi/models.ts and pi-ai, as the Node tests load them. */
export async function sourceDeps(): Promise<BodyDeps> {
  const [m, ai] = await Promise.all([import("../../worker/src/pi/models.ts"), import("@earendil-works/pi-ai")]);
  return { buildPiModels: m.buildPiModels, parsePiModelRef: m.parsePiModelRef, agentThinkingLevel: m.agentThinkingLevel, normalizeContext: ai.normalizeContext };
}
