/**
 * Chiridion (tnt_04332d8555aa96b3) keeps a tenant-wide `azure` provider record. Until b22dfbe55 (deployed
 * 2026-12-01 ~21:00 UTC), resolveAzurePlatformConfig preferred any tenant azure record, so its platform
 * `azure/gpt-6.1-terra` and `azure/gpt-6.2-sol` calls went to the tenant's own Azure endpoint (DeploymentNotFound 404
 * where that endpoint lacks the deployment) while the run was billed as platform. A platform model on an unscoped run
 * goes to the platform deployment with the platform key, and is billed as platform; a scoped record is the tenant's
 * key (BYOK), billed as BYOK.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { buildPiModels, parsePiModelRef } from "../worker/src/pi/models.ts";
import type { Env, ProviderCredentials } from "../worker/src/types.ts";

const ENV = {
  AZURE_OPENAI_SOL_ENDPOINT: "https://sol.example.openai.azure.com",
  AZURE_OPENAI_SOL_API_KEY: "sol-key",
  AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.openai.azure.com",
  AZURE_OPENAI_LUNA_API_KEY: "luna-key",
  CAMELFS_BACKEND: "cloudflare",
  STRIPE_MODE: "live",
} as unknown as Env;

const TENANT_AZURE: ProviderCredentials = {
  provider: "azure",
  apiKey: "tenant-azure-key",
  baseUrl: "https://tenant-own.example.openai.azure.com",
};

async function sent(id: string, keyScope: string | null, records: Record<string, ProviderCredentials>) {
  const ref = parsePiModelRef(id, ENV);
  const models = await buildPiModels({
    env: ENV,
    tenantId: "t_chiridion",
    rawModel: id,
    keyScope,
    credentialLookup: async (provider, scope) => records[`${scope ?? ""}:${provider}`] ?? null,
  });
  const model = models.getModel(ref.provider, ref.modelId)!;
  let url = "";
  let apiKey: string | null = null;
  let body: Record<string, unknown> | undefined;
  const stream = models.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
    reasoning: "low",
    onPayload: (payload: unknown) => {
      body = payload as Record<string, unknown>;
      return undefined;
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      url = String(input instanceof Request ? input.url : input);
      apiKey = new Headers(input instanceof Request ? input.headers : init?.headers).get("api-key");
      return new Response("{}", { status: 400 });
    }) as typeof fetch,
  });
  for await (const _ of stream) {
    // drain
  }
  return { url, apiKey, deployment: body?.model, byok: await models.usesTenantKey(ref.provider, ref.modelId) };
}

for (const id of ["azure/gpt-6.1-terra", "azure/gpt-6.2-sol"]) {
  test(`${id}: an unscoped run ignores the tenant-wide azure record (platform route, platform billing)`, async () => {
    const r = await sent(id, null, { ":azure": TENANT_AZURE });
    assert.match(r.url, /^https:\/\/sol\.example\.openai\.azure\.com\//, r.url);
    assert.equal(r.apiKey, "sol-key");
    assert.equal(r.deployment, id.slice("azure/".length));
    assert.equal(r.byok, false);
  });

  test(`${id}: a key-scoped azure record is the tenant's own key (tenant route, BYOK billing)`, async () => {
    const r = await sent(id, "org_x", { "org_x:azure": TENANT_AZURE, ":azure": TENANT_AZURE });
    assert.match(r.url, /^https:\/\/tenant-own\.example\.openai\.azure\.com\//, r.url);
    assert.equal(r.apiKey, "tenant-azure-key");
    assert.equal(r.byok, true);
  });
}
