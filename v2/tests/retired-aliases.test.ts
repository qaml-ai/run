import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { listV2Models, listV2ModelsPage } from "../worker/src/models.ts";
import { buildPiModels, resolveAzurePlatformConfig } from "../worker/src/pi/models.ts";
import { parseProviderUpsertBody } from "../worker/src/providers.ts";
import type { Env, ProviderCredentials } from "../worker/src/types.ts";

const limits = { contextWindow: 64_000, maxTokens: 4096 };
const retired = "gpt-5-nano";
const replacement = "openai/gpt-6-luna";

test("BYOK writes check both names in a model alias against that provider's retirements", () => {
  for (const provider of ["openai", "openai-responses"]) {
    for (const modelAliases of [{ team: retired }, { [retired]: "active" }]) {
      assert.throws(() => parseProviderUpsertBody(provider, { apiKey: "fixture", modelAliases }), {
        status: 400, code: "model_retired", replacement,
      });
    }
  }
  assert.throws(() => parseProviderUpsertBody("google", { apiKey: "fixture", modelAliases: { team: "gemini-2.5-pro" } }),
    { status: 400, code: "model_retired", replacement: "gemini/gemini-3.8-flash" });
  assert.throws(() => parseProviderUpsertBody("openrouter", { apiKey: "fixture", modelAliases: { team: "openai/o3:nitro" } }),
    { status: 400, code: "model_retired", replacement: "openrouter/openai/gpt-6.1-sol:nitro" });
  assert.throws(() => parseProviderUpsertBody("openai", { apiKey: "fixture", models: { [retired]: limits } }),
    { status: 400, code: "model_retired", replacement });
  for (const [provider, id] of [["gemini", "gemini-3-pro-image-preview"], ["google", "text-embedding-004"],
    ["openai", "gpt-image-1"], ["openai-responses", "sora-2"]] as const) {
    for (const spec of [{ modelAliases: { team: id } }, { models: { [id]: limits } }]) {
      assert.throws(() => parseProviderUpsertBody(provider, { apiKey: "fixture", ...spec }), { status: 400, code: "model_retired" });
    }
  }
  const modelAliases = { team: "o3" };
  for (const provider of ["azure", "private"]) {
    assert.deepEqual(parseProviderUpsertBody(provider, { apiKey: "fixture", modelAliases }).modelAliases, modelAliases);
  }
  const byok = { provider: "azure", apiKey: "fixture", modelAliases };
  assert.equal(resolveAzurePlatformConfig({}, "team", { byok, keyScope: "org" })?.deploymentName, "o3");
});

test("the scoped catalog hides retired alias keys and targets, including overrides of catalog rows", async () => {
  const old = {
    provider: "openai-responses",
    modelAliases: { team: retired, "gpt-5.4": retired, "gpt-5-nano-2025-08-07": "active" },
    models: { team: limits, "gpt-5-nano-2025-08-07": limits },
  };
  const env = {
    TENANT_DO: {
      idFromName: () => "t",
      get: () => ({
        listProviders: async (scope: string) => scope === "org" ? [old] : [{ provider: "openai" }, old],
        getMe: async () => ({ defaultModel: retired }),
      }),
    },
  } as unknown as Env;
  for (const exactId of ["openai-responses/team", "openai-responses/gpt-5-nano-2025-08-07", "openai/gpt-5.4"]) {
    const options = { exactId, keyScope: "org" };
    const [row] = await listV2Models(env, "t", options);
    assert.deepEqual([row.available, row.unavailableReason, row.replacement, row.retiredOn],
      [false, "model_retired", replacement, "2026-12-11"], exactId);
    assert.deepEqual(await listV2Models(env, "t", { ...options, availableOnly: true }), []);
  }
  const page = await listV2ModelsPage(env, "t", { exactId: "openai/gpt-5.4", availableOnly: true });
  assert.equal(page.defaultModel, replacement);
  assert.equal(page.models[0]?.id, "openai/gpt-5.4", "the direct key takes precedence over the legacy key");
  const scoped = await listV2ModelsPage(env, "t", { exactId: "openai/gpt-5.4", keyScope: "org" });
  assert.equal(scoped.models[0]?.retiredOn, "2026-12-11");
  assert.equal(scoped.models[0]?.replacement, replacement);
});

test("stored BYOK targets use active wire IDs without changing the tenant's alias or another provider's IDs", async () => {
  for (const [provider, expected] of [["openai", "gpt-6-luna"], ["private", retired]]) {
    const credentials: ProviderCredentials = {
      provider, apiKey: "fixture", baseUrl: "https://fixture.invalid/v1",
      modelAliases: { team: retired }, models: { team: limits },
    };
    const models = await buildPiModels({
      env: {} as Env, tenantId: "t", rawModel: `${provider}/team`, keyScope: "org",
      prefetchedCredentials: { [provider]: credentials },
    });
    const model = models.getModel(provider, "team");
    assert.ok(model);
    const sent: unknown[] = [];
    const ctl = new AbortController();
    await models.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
      signal: ctl.signal,
      onPayload: (payload) => {
        sent.push((payload as { model?: unknown }).model);
        ctl.abort();
        return undefined;
      },
      fetch: async () => { throw new Error("unexpected request"); },
    }).result();
    assert.deepEqual(sent, [expected]);
    assert.equal(credentials.modelAliases?.team, retired);
    assert.equal(model.id, "team");
  }
});
