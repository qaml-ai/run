import { camelModelFor } from "../worker/src/compat/anthropic/mapping.ts";
import { camelModel } from "../worker/src/compat/openai/mapping.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  assertPlatformModelPriced,
  calculatePiCostUsd,
  DEFAULT_MODEL_ID,
  expandModelAlias,
  getProviderLookupCandidates,
  hasKnownModelPrice,
  parsePiModelRef,
  streamPiModel,
} from "../worker/src/pi/models.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("camelrun/default is env.DEFAULT_MODEL, else DEFAULT_MODEL_ID", () => {
  assert.equal(expandModelAlias("camelrun/default"), DEFAULT_MODEL_ID);
  assert.equal(expandModelAlias("camelrun/default", {}), DEFAULT_MODEL_ID);
  assert.equal(expandModelAlias("camelrun/default", { DEFAULT_MODEL: "openrouter/meta/muse-ember" }), "openrouter/meta/muse-ember");
  assert.equal(expandModelAlias("camelrun/default", { DEFAULT_MODEL: " camelrun/fast " }), "openrouter/meta/muse-ember");
  assert.equal(expandModelAlias("camelrun/default", { DEFAULT_MODEL: "camelrun/default" }), DEFAULT_MODEL_ID, "no loop");
  assert.equal(expandModelAlias("camelrun/strong", { DEFAULT_MODEL: "openrouter/meta/muse-ember" }), "openrouter/google/gemini-4-carbon");

  assert.deepEqual(parsePiModelRef("camelrun/default", { DEFAULT_MODEL: "openrouter/meta/muse-ember" }), {
    provider: "openrouter",
    modelId: "meta/muse-ember",
  });
  assert.deepEqual(parsePiModelRef("camelrun/default"), { provider: "azure", modelId: "gpt-6-luna" });
  assert.deepEqual(parsePiModelRef("camelrun/strong"), { provider: "openrouter", modelId: "google/gemini-4-carbon" });
  // The key lookup follows the same model.
  const env = { DEFAULT_MODEL: "openrouter/meta/muse-ember" } as never;
  assert.ok(getProviderLookupCandidates(env, "camelrun/default", null).candidates.includes("openrouter"));
});

test("camelrun/default is admitted and billed as the model it runs on", async () => {
  const env = { DEFAULT_MODEL: "openrouter/meta/muse-ember", OPENROUTER_API_KEY: "test-openrouter-key" };
  assert.equal(hasKnownModelPrice("camelrun/default", env), true);
  assert.doesNotThrow(() => assertPlatformModelPriced("camelrun/default", false, env));

  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    if (String(_input).includes("/api/v1/models")) return Response.json({ data: [{ id: "meta/muse-ember", pricing: { prompt: "0.00000012", completion: "0.00000048" } }] });
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    const chunks = [
      { id: "c", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] },
      {
        id: "c",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000, cost: 0.6, is_byok: false },
      },
    ];
    return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  let cost: number | undefined;
  let costSource: string | undefined;
  for await (const chunk of streamPiModel({
    env: env as never,
    tenantId: "t1",
    model: "camelrun/default",
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
    prefetchedCredentials: { openrouter: null },
  })) {
    if (chunk.type === "done") {
      cost = chunk.costUsd;
      costSource = chunk.costSource;
    }
  }
  assert.equal(bodies[0]?.model, "meta/muse-ember");
  assert.equal(cost, 0.6);
  assert.equal(costSource, "openrouter");
  assert.notEqual(cost, calculatePiCostUsd(DEFAULT_MODEL_ID, 1_000_000, 1_000_000));
});

test("deepseek-flash passes both facades and selects only OpenRouter credentials", () => {
  const alias = "camelrun/deepseek-flash";
  const modelId = "deepseek/deepseek-v4.1-flash-1214";
  for (const model of [alias, camelModel(alias), camelModelFor(alias, false), camelModelFor(alias, true)]) {
    assert.equal(expandModelAlias(model), "openrouter/" + modelId);
    assert.deepEqual(parsePiModelRef(model), { provider: "openrouter", modelId });
    assert.deepEqual(getProviderLookupCandidates({} as never, model).candidates, ["openrouter"]);
  }
  assert.deepEqual(getProviderLookupCandidates({} as never, "deepseek/deepseek-flash").candidates, ["deepseek"]);
  for (const suffix of ["", ":nitro", ":vetted"]) {
    const old = "deepseek/deepseek-v4.1-flash-1017" + suffix;
    assert.deepEqual(parsePiModelRef("openrouter/" + old), { provider: "openrouter", modelId: old });
  }
  for (const bare of ["deepseek-flash", "unknown-model"]) {
    assert.throws(() => parsePiModelRef(bare), { status: 400, code: "model_provider_required" });
  }
});
