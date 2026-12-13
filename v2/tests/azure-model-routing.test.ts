import assert from "node:assert/strict";
import { test } from "node:test";
import { modelUnavailableReason } from "../worker/src/model-availability.ts";
import { buildPiModels, resolveTenantByokProvider } from "../worker/src/pi/models.ts";
import type { Env, ProviderCredentials } from "../worker/src/types.ts";

const solEndpoint = "https://platform-sol.example.test";
const lunaEndpoint = "https://platform-luna.example.test";
const tenantKey: ProviderCredentials = {
  provider: "azure",
  baseUrl: "https://tenant.example.test",
  apiKey: "unscoped-tenant-key",
  headers: { "x-tenant-gateway": "unscoped" },
  apiStyle: "openai-responses",
  modelAliases: { "gpt-6.1-terra": "wrong-terra-deployment", "custom-model": "custom-deployment" },
  models: { "custom-model": { contextWindow: 16_384, maxTokens: 4096 } },
};
const scopedKey: ProviderCredentials = {
  provider: "azure",
  baseUrl: "https://org.example.test",
  apiKey: "scoped-tenant-key",
  headers: { "x-tenant-gateway": "scoped" },
  modelAliases: { "gpt-6.1-terra": "org-terra-deployment" },
};

test("Azure wake-up uses the same credentials as billing without prefetched secrets", async (t) => {
  const tenantId = "tnt_azure_test";
  const lookups: Array<string | null> = [];
  const env = {
    AZURE_OPENAI_SOL_ENDPOINT: solEndpoint,
    AZURE_OPENAI_SOL_API_KEY: "sol-platform-key",
    AZURE_OPENAI_LUNA_ENDPOINT: lunaEndpoint,
    AZURE_OPENAI_LUNA_API_KEY: "luna-platform-key",
    TENANT_DO: {
      idFromName: (name: string) => name,
      get: () => ({
        async getProviderSecret(provider: string, scope: string | null) {
          assert.equal(provider, "azure");
          lookups.push(scope);
          return scope === "org-a" ? scopedKey : scope === null ? tenantKey : null;
        },
      }),
    },
  } as unknown as Env;

  for (const [modelId, keyScope, endpoint, apiKey, deployment, gateway] of [
    ["gpt-6.1-terra", null, solEndpoint, "sol-platform-key", "gpt-6.1-terra", null],
    ["gpt-6.2-sol", "  ", solEndpoint, "sol-platform-key", "gpt-6.2-sol", null],
    ["gpt-6-luna", null, lunaEndpoint, "luna-platform-key", "gpt-6-luna", null],
    ["gpt-6.1-terra", " org-a ", scopedKey.baseUrl!, scopedKey.apiKey, "org-terra-deployment", "scoped"],
    ["custom-model", null, tenantKey.baseUrl!, tenantKey.apiKey, "custom-deployment", "unscoped"],
  ] as const) {
    await t.test(`${modelId} with scope ${JSON.stringify(keyScope)}`, async () => {
      lookups.length = 0;
      const rawModel = `azure/${modelId}`;
      const billing = await resolveTenantByokProvider(env, tenantId, rawModel, undefined, keyScope);
      assert.equal(billing.isByok, gateway !== null);

      // Rebuild as AgentDO does after waking, without any prefetched credentials.
      const models = await buildPiModels({ env, tenantId, rawModel, keyScope });
      const model = models.getModel("azure", modelId);
      assert.ok(model);
      assert.equal(model.baseUrl, `${endpoint}/openai/v1`);
      assert.equal(model.api, gateway === "unscoped" ? "openai-responses" : "azure-openai-responses");
      assert.equal((await models.getAuth(model))?.auth.apiKey, apiKey);
      assert.equal((await models.getAuth("azure"))?.auth.apiKey, apiKey);

      const requests: Array<{ url: string; key: string | null; deployment: string; gateway: string | null }> = [];
      const result = await models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, {
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          const body = await request.json() as { model: string };
          requests.push({
            url: `${url.origin}${url.pathname}`,
            key: request.headers.get("api-key") ?? request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
            deployment: body.model,
            gateway: request.headers.get("x-tenant-gateway"),
          });
          const item = { type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text: "ok" }] };
          const events = [
            { type: "response.output_item.done", output_index: 0, item },
            { type: "response.completed", response: { id: "resp_test", status: "completed", output: [item] } },
          ];
          return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
            headers: { "content-type": "text/event-stream" },
          });
        },
      }).result();
      assert.equal(result.stopReason, "stop");
      assert.deepEqual(requests, [{ url: `${endpoint}/openai/v1/responses`, key: apiKey, deployment, gateway }]);
      assert.deepEqual(lookups, gateway === null ? [] : [keyScope?.trim() || null, keyScope?.trim() || null]);

      if (gateway === "unscoped") {
        // The same registry may also stream a platform deployment.
        const luna = models.getModel("azure", "gpt-6-luna");
        assert.ok(luna);
        assert.equal(luna.baseUrl, `${lunaEndpoint}/openai/v1`);
        const auth = await models.getAuth(luna);
        assert.equal(auth?.auth.apiKey, "luna-platform-key");
        assert.equal(auth?.auth.headers?.["x-tenant-gateway"], undefined);
      }
    });
  }

  await t.test("an unscoped tenant key cannot substitute for a missing platform key", async () => {
    const rawModel = "azure/gpt-6-luna";
    const billing = await resolveTenantByokProvider(env, tenantId, rawModel, { model: rawModel, credentials: tenantKey });
    assert.equal(billing.isByok, false);
    assert.equal(billing.prefetchedProvider?.credentials, null);

    const models = await buildPiModels({
      env: { ...env, AZURE_OPENAI_LUNA_API_KEY: undefined },
      tenantId,
      rawModel,
      prefetchedCredentials: { azure: tenantKey },
    });
    const model = models.getModel("azure", "gpt-6-luna");
    assert.ok(model);
    assert.equal(await models.getAuth(model), undefined);
    assert.equal(await models.getAuth("azure"), undefined);
  });
});

test("Azure model availability follows the credential scope", () => {
  const configured = new Set(["azure"]);
  const luna = { provider: "azure", id: "azure/gpt-6-luna", modelId: "gpt-6-luna" };
  const custom = { provider: "azure", id: "azure/custom-model", modelId: "custom-model" };
  assert.equal(modelUnavailableReason(luna, {}, configured, null), "platform_key_missing");
  assert.equal(modelUnavailableReason(luna, {}, configured, "  "), "platform_key_missing");
  assert.equal(modelUnavailableReason(luna, {}, configured, "org-a"), undefined);
  assert.equal(modelUnavailableReason(luna, {}, new Set(), "org-a"), "scope_excludes_platform");
  assert.equal(modelUnavailableReason(custom, {}, configured, null), undefined);
});
