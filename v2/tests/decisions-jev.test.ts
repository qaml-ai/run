import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { doStubUrl } from "./helpers/do-stub-hooks.ts";
import { afterEach, test } from "node:test";
import { EGRESS_DEADLINES } from "../worker/src/lib/egress.ts";
import { ApiError, type Env, type ProviderCredentials } from "../worker/src/types.ts";

// Replace only the Durable Object transport (as media-decisions-billing.test.ts does) so decisions.ts runs end to end.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const tenant = doStubUrl("tenant", specifier, context.parentURL, `
      export function getTenantStub(env) { return env.testTenant; }
      export async function assertByokInfraFunds() {}
      export function platformCreditReserve() { return null; }
    `);
    if (tenant) return { url: tenant, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { runExtraction } = await import("../worker/src/extractions.ts");
const { DEFAULT_DECISION_MODEL_ID, resolveDecisionModel, runCodemodeDecision, runDecisionClassifier } = await import("../worker/src/decisions.ts");
const { hasKnownModelPrice, calculatePiCostUsd, estimatePiCostUsd } = await import("../worker/src/pi/models.ts");
const { resetOpenRouterPriceCache } = await import("../worker/src/pi/openrouter-prices.ts");
hooks.deregister();

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockEnv(opts: { starterOnly?: boolean; providers?: Record<string, ProviderCredentials>; extraEnv?: Record<string, unknown> } = {}) {
  const settlements: Array<Record<string, unknown>> = [];
  const testTenant = {
    async noteFundingBlocked() {},
    async getProfile() {
      return opts.starterOnly ? { id: "t_test", balanceUsd: 0, starterCreditUsd: 1, defaultModel: "azure/gpt-6-luna" } : { id: "t_test", balanceUsd: 5, defaultModel: "mock/account", accountDefaultModel: "mock/account", platformDefaultModel: "azure/gpt-6.1-terra" };
    },
    async getProviderSecret(provider: string) {
      return opts.providers?.[provider] ?? null;
    },
    async settleUsage(input: Record<string, unknown>) {
      settlements.push(input);
      return { settled: true };
    },
    async hasUnresolvedModelCost() {
      return false;
    },
    async assertModelCostResolved() {},
    async owePendingCost() {},
  };
  const env = {
    ...(opts.extraEnv ?? {}),
    TENANT_DO: { idFromName: (n: string) => n, get: () => testTenant },
    testTenant,
  } as unknown as Env;
  return { env, settlements };
}

type Captured = { url: string; auth: string | null; body: Record<string, any> };
function stubSystemOne(reply: (body: Record<string, any>) => Response): Captured[] {
  const calls: Captured[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    // The OpenRouter price table warm-up (uncatalogued openrouter/* id): an empty list.
    if (url.startsWith("https://openrouter.ai/api/v1/models")) return Response.json({ data: [] });
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ url, auth: headers.get("authorization"), body });
    return reply(body);
  }) as typeof fetch;
  return calls;
}

test("the decision model is exactly the one named, else one fixed default", () => {
  const { env } = mockEnv({ extraEnv: { AZURE_OPENAI_LUNA_ENDPOINT: "https://x", AZURE_OPENAI_LUNA_API_KEY: "k" } });
  assert.equal(DEFAULT_DECISION_MODEL_ID, "cloudflare/clef-2");
  assert.equal(resolveDecisionModel({ DEFAULT_MODEL: "mock/default" } as Env), "mock/default");
  assert.equal(resolveDecisionModel(env), DEFAULT_DECISION_MODEL_ID);
  assert.equal(resolveDecisionModel({ DEFAULT_MODEL: "azure/gpt-6.1-terra" } as never), DEFAULT_DECISION_MODEL_ID);
  assert.equal(resolveDecisionModel(env, "azure/gpt-6-luna"), "azure/gpt-6-luna");
  assert.equal(resolveDecisionModel(env, "typesafe/jev-1.14"), "openrouter/typesafe/jev-1.14");
  assert.equal(resolveDecisionModel(env, "openrouter/typesafe/jev-1.13"), "openrouter/typesafe/jev-1.13");
  assert.equal(resolveDecisionModel(env, "typesafe/jev-9"), "typesafe/jev-9", "unknown versions are not mapped");
});

test("Jev is priced at OpenRouter's $0.042 per million input tokens", () => {
  assert.equal(hasKnownModelPrice("openrouter/typesafe/jev-1.14"), true);
  assert.equal(hasKnownModelPrice("typesafe/jev-1.14"), true);
  assert.equal(calculatePiCostUsd("openrouter/typesafe/jev-1.14", 1_000_000, 1_000_000), 0.042);
  assert.equal(hasKnownModelPrice("typesafe/jev-9"), false);
});

test("a structured decision on typesafe/jev-1.14 calls OpenRouter's System One API and bills its reported cost", async () => {
  const { env, settlements } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "platform-or-key" } });
  const calls = stubSystemOne(() =>
    Response.json({
      id: "gen-1",
      answers: {
        spam: { type: "noul", noul: 0.93 },
        topic: { type: "choice", choice: "billing", confidence: 0.8, probabilities: { billing: 0.8, sales: 0.2 } },
        urgency: { type: "score", score: 3, confidence: 0.7 },
      },
      usage: { input_tokens: 120, output_tokens: 0, cost: 0.000005, is_byok: false },
    }),
  );
  const out = (await runDecisionClassifier(env, "t_test", {
    model: "typesafe/jev-1.14",
    state: { message: "Win a prize now" },
    questions: {
      spam: { type: "noul", instructions: "Is this spam?" },
      topic: { type: "choice", instructions: "Topic?", criteria: { billing: "Billing", sales: "Sales" } },
      urgency: { type: "score", instructions: "Urgency 1-5", criteria: ["1", "2", "3", "4", "5"] },
    },
  })) as { model: string; answers: Record<string, any>; costUsd: number; usage: { inputTokens: number } };
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://openrouter.ai/api/v1/systemone");
  assert.equal(calls[0]!.auth, "Bearer platform-or-key");
  assert.equal(calls[0]!.body.model, "typesafe/jev-1.14");
  assert.deepEqual(calls[0]!.body.state, { message: "Win a prize now" });
  assert.equal(calls[0]!.body.questions.spam.type, "noul");
  assert.equal(out.model, "openrouter/typesafe/jev-1.14");
  assert.deepEqual(out.answers.spam, { type: "noul", noul: 0.93 });
  assert.equal(out.answers.topic.choice, "billing");
  assert.deepEqual(out.answers.urgency, { type: "score", score: 3, confidence: 0.7 });
  assert.equal(out.usage.inputTokens, 120);
  assert.equal(out.costUsd, 0.000005);
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]!.costUsd, 0.000005);
  assert.equal(settlements[0]!.model, "openrouter/typesafe/jev-1.14");
});

test("explicit Jev 1.14 runs on OpenRouter, and without an OpenRouter key fails with missing_provider_key", async () => {
  const { env } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "platform-or-key" } });
  const calls = stubSystemOne(() =>
    Response.json({ answers: { spam: { type: "noul", noul: 0.2 } }, usage: { input_tokens: 10, output_tokens: 0, cost: 0.00000042, is_byok: false } }),
  );
  const out = (await runDecisionClassifier(env, "t_test", {
    model: "typesafe/jev-1.14",
    state: "hello",
    questions: { spam: { type: "noul", instructions: "Spam?" } },
  })) as { model: string; costUsd: number };
  assert.equal(calls[0]!.body.model, "typesafe/jev-1.14");
  assert.equal(out.model, "openrouter/typesafe/jev-1.14");
  assert.equal(out.costUsd, 0.00000042);
  const { env: noKey } = mockEnv({ extraEnv: { OPENAI_API_KEY: "sk-platform" } });
  await assert.rejects(
    () => runDecisionClassifier(noKey, "t_test", { model: "typesafe/jev-1.14", state: "hello", questions: { spam: { type: "noul", instructions: "Spam?" } } }),
    (err: unknown) => err instanceof ApiError && err.code === "missing_provider_key",
    "never another model",
  );
});

test("the legacy choices shape works on Jev; the tenant's OpenRouter key is used and billed $0", async () => {
  const { env, settlements } = mockEnv({
    providers: { openrouter: { provider: "openrouter", apiKey: "tenant-or-key" } as ProviderCredentials },
    extraEnv: { OPENROUTER_API_KEY: "platform-or-key" },
  });
  const calls = stubSystemOne(() =>
    Response.json({
      answers: { choice: { type: "choice", choice: "sales", confidence: 0.9, probabilities: { billing: 0.1, sales: 0.9 } } },
      usage: { input_tokens: 50, output_tokens: 0 },
    }),
  );
  const out = (await runDecisionClassifier(env, "t_test", {
    model: "typesafe/jev-1.14",
    input: "I want to buy 100 seats",
    choices: ["billing", "sales"],
  })) as { choice: string; scores: Record<string, number> };
  assert.equal(calls[0]!.auth, "Bearer tenant-or-key");
  assert.deepEqual(calls[0]!.body.state, { input: "I want to buy 100 seats" });
  assert.equal(out.choice, "sales");
  assert.ok(Math.abs(out.scores.sales! - 0.9) < 1e-9);
  assert.equal(settlements[0]!.byok, true);
  assert.equal(settlements[0]!.costUsd, 0);
});

test("a System One failure is a 502 model_error with the provider's message; no key is a clear error", async () => {
  const { env } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "platform-or-key" } });
  stubSystemOne(() => Response.json({ error: { message: "Question 'spam' is invalid", code: 400 } }, { status: 400 }));
  await assert.rejects(
    () =>
      runDecisionClassifier(env, "t_test", {
        model: "typesafe/jev-1.14",
        state: "x",
        questions: { spam: { type: "noul", instructions: "Spam?" } },
      }),
    (err: unknown) => err instanceof ApiError && err.status === 502 && err.code === "model_error" && /is invalid/.test(err.message),
  );
  const { env: noKey } = mockEnv();
  await assert.rejects(
    () =>
      runDecisionClassifier(noKey, "t_test", {
        model: "typesafe/jev-1.14",
        state: "x",
        questions: { spam: { type: "noul", instructions: "Spam?" } },
      }),
    (err: unknown) => err instanceof ApiError && err.code === "missing_provider_key",
  );
});

test("decision hosts: cloudflare/* runs on the AI binding with its own price, pinned to its version", async () => {
  const calls: Array<{ model: string; input: any }> = [];
  let reported = "jev-1.14.0";
  const AI = {
    async run(model: string, input: unknown) {
      calls.push({ model, input: input as never });
      return {
        model: model.startsWith("@cf/") ? model : reported,
        answers: { spam: { type: "noul", noul: 0.7 } },
        usage: { input_tokens: 1000, output_tokens: 0 },
      };
    },
  };
  const { env, settlements } = mockEnv({
    extraEnv: { AI },
    providers: { openrouter: { provider: "openrouter", apiKey: "tenant-or-key" } as ProviderCredentials },
  });
  globalThis.fetch = (async () => {
    throw new Error("no HTTP: Workers AI goes through the binding");
  }) as typeof fetch;
  const ask = (model?: string) =>
    runDecisionClassifier(env, "t_test", { model, state: "x", questions: { spam: { type: "noul", instructions: "Spam?" } } }) as Promise<{
      model: string; host: string; costUsd: number; answers: Record<string, unknown>;
    }>;
  const jev = await ask("cloudflare/typesafe/jev-1.14.0");
  assert.equal(calls[0]!.model, "typesafe/jev-1.14.0", "the exact id, no gateway alias");
  assert.equal(calls[0]!.input.questions.spam.type, "noul");
  assert.equal(jev.model, "cloudflare/typesafe/jev-1.14.0");
  assert.equal(jev.host, "cloudflare");
  assert.equal(jev.costUsd, Number((1000 * 0.042 / 1e6).toFixed(8)));
  const clef = await ask("cloudflare/clef-flash");
  assert.equal(calls[1]!.model, "@cf/cloudflare/clef-flash");
  assert.equal(clef.costUsd, Number((1000 * 0.038 / 1e6).toFixed(8)));
  assert.equal(settlements.at(-1)!.model, "cloudflare/clef-flash");
  const clef2 = await ask();
  assert.equal(calls[2]!.model, "@cf/cloudflare/clef-2");
  assert.equal(calls[2]!.input.state, "x");
  assert.equal(clef2.model, "cloudflare/clef-2");
  assert.equal(clef2.host, "cloudflare");
  assert.equal(clef2.costUsd, 0.00024);
  assert.equal(settlements.at(-1)!.model, "cloudflare/clef-2");
  assert.equal(settlements.at(-1)!.costUsd, 0.00024);
  assert.equal((await ask("cloudflare/clef-2")).model, clef2.model);
  // The pin is checked: Workers AI answering 1.13 for the 1.14 id fails, never passes as 1.14.
  reported = "jev-1.13.0";
  await assert.rejects(() => ask("cloudflare/typesafe/jev-1.14.0"), (e: unknown) => e instanceof ApiError && e.code === "decision_model_mismatch");
  // No binding at all: unavailable, never another host.
  const { env: noAi } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "platform-or-key" } });
  await assert.rejects(
    () => runDecisionClassifier(noAi, "t_test", { state: "x", questions: { spam: { type: "noul", instructions: "Spam?" } } }),
    (e: unknown) => e instanceof ApiError && e.code === "decision_model_unavailable",
  );
});

test("fallbackModels: only when asked, reported in fallbackFrom; explicit OpenRouter Jev never needs AI", async () => {
  const AI = { async run(model: string) { return { model, answers: { spam: { type: "noul", noul: 0.4 } }, usage: { input_tokens: 10, output_tokens: 0 } }; } };
  // No OpenRouter key: explicit Jev fails with missing_provider_key...
  const { env } = mockEnv({ extraEnv: { AI } });
  const q = { model: "typesafe/jev-1.14", state: "x", questions: { spam: { type: "noul" as const, instructions: "Spam?" } } };
  await assert.rejects(() => runDecisionClassifier(env, "t_test", q), (e: unknown) => e instanceof ApiError && e.code === "missing_provider_key");
  // ...and runs on a fallback only when the caller lists one.
  const out = (await runDecisionClassifier(env, "t_test", { ...q, fallbackModels: ["cloudflare/clef-flash"] })) as {
    model: string; host: string; fallbackFrom?: Array<{ model: string; code: string }>;
  };
  assert.equal(out.model, "cloudflare/clef-flash");
  assert.equal(out.host, "cloudflare");
  assert.deepEqual(out.fallbackFrom?.map((f) => [f.model, f.code]), [["openrouter/typesafe/jev-1.14", "missing_provider_key"]]);
  // A served request without a fallback says so by omission.
  const direct = (await runDecisionClassifier(env, "t_test", { ...q, model: "cloudflare/clef-flash" })) as { fallbackFrom?: unknown; host: string };
  assert.equal(direct.fallbackFrom, undefined);
  // An unbound default can use OpenRouter only by explicit fallback.
  const { env: noAi } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "platform-or-key" } });
  stubSystemOne(() => Response.json({ answers: { spam: { type: "noul", noul: 0.2 } }, usage: { input_tokens: 10, output_tokens: 0 } }));
  const fallback = await runDecisionClassifier(noAi, "t_test", { state: q.state, questions: q.questions, fallbackModels: [q.model] });
  assert.equal(fallback.model, "openrouter/typesafe/jev-1.14");
  assert.equal(fallback.fallbackFrom?.[0]?.code, "decision_model_unavailable");
  // Validation errors never fall back.
  await assert.rejects(
    () => runDecisionClassifier(env, "t_test", { state: "x", questions: {}, fallbackModels: ["cloudflare/clef-flash"] }),
    (e: unknown) => e instanceof ApiError && e.code === "invalid_request",
  );
});

test("a default batch without Workers AI falls back once for the whole request", async () => {
  const { env, settlements } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "platform-or-key" } });
  const calls = stubSystemOne(() => Response.json({
    answers: { spam: { type: "noul", noul: 0.2 } }, usage: { input_tokens: 100, output_tokens: 0 },
  }));
  const items = ["one", "two"].map(state => ({ state, questions: { spam: { type: "noul" as const, instructions: "Spam?" } } }));
  await assert.rejects(() => runDecisionClassifier(env, "t_test", { items }),
    (e: unknown) => e instanceof ApiError && e.code === "decision_model_unavailable");
  const out = await runDecisionClassifier(env, "t_test", { items, fallbackModels: ["typesafe/jev-1.14"] });
  assert.equal(out.model, "openrouter/typesafe/jev-1.14");
  assert.deepEqual(out.fallbackFrom?.map(f => [f.model, f.code]), [["cloudflare/clef-2", "decision_model_unavailable"]]);
  assert.ok("results" in out);
  assert.equal(out.results.length, 2);
  assert.ok(out.results.every(item => "answers" in item));
  assert.equal(calls.length, 2);
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]?.responseCount, 2);
});

test("explicit Jev decisions preserve scoped and tenant-wide Jev keys on starter accounts", async () => {
  for (const keyScope of [undefined, "team"]) {
    const { env } = mockEnv({ starterOnly: true, providers: { openrouter: { provider: "openrouter", apiKey: "own-key" } as ProviderCredentials } });
    const calls = stubSystemOne(() => Response.json({
      answers: { spam: { type: "noul", noul: 0.5 } }, usage: { input_tokens: 100, output_tokens: 0 },
    }));
    const response = await runDecisionClassifier(env, "t_test", { model: "typesafe/jev-1.14", keyScope, state: "hi", questions: { spam: { type: "noul", instructions: "Spam?" } } });
    assert.equal(response.model, "openrouter/typesafe/jev-1.14");
    assert.equal(calls[0]?.auth, "Bearer own-key");
  }
});

test("codemode decisions inherit the run's key scope and actor and report actual spend", async () => {
  const { env, settlements } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "platform-or-key" } });
  const request = {
    model: "openrouter/typesafe/jev-1.14", keyScope: "other", actor: "other", subject: "other",
    state: "hi", questions: { spam: { type: "noul", instructions: "Spam?" } },
  };
  const calls = stubSystemOne(() => Response.json({
    answers: { spam: { type: "noul", noul: 0.5 } }, usage: { input_tokens: 1000, output_tokens: 0 },
  }));
  const costs: number[] = [];
  const decide = (scope?: string) => runCodemodeDecision(env, "t_test", request, scope, "owner", undefined,
    (_model, cost) => costs.push(cost));
  await assert.rejects(() => decide("team"), (e: unknown) => e instanceof ApiError && e.code === "missing_provider_key");
  assert.equal(calls.length, 0);
  await decide();
  assert.equal(settlements[0]?.actor, "owner");
  assert.deepEqual(costs, [0.000042]);
});

test("decisions warm cold OpenRouter prices on demand and enforce conservative estimates on routers/cold tables", async () => {
  const sseReply = (cost: number) => {
    const chunks = [
      { id: "gen-d1", choices: [{ index: 0, delta: { role: "assistant", content: JSON.stringify({ answers: { spam: { type: "noul", noul: 0.2 } } }) } }] },
      { id: "gen-d1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, cost, is_byok: false } },
    ];
    return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  const q = { state: "hello world", questions: { spam: { type: "noul" as const, instructions: "Spam?" } } };

  // 1. Cold table -> loaded on demand -> live price enforced (platform & BYOK maxUsd).
  resetOpenRouterPriceCache();
  let modelsFetches = 0;
  let llmCalls = 0;
  const { env: e1, settlements: s1 } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "or-key" } });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://openrouter.ai/api/v1/models")) {
      modelsFetches++;
      return Response.json({ data: [{ id: "deepseek/deepseek-v4.1-flash", pricing: { prompt: "0.00000012", completion: "0.00000048" } }] });
    }
    llmCalls++;
    return sseReply(0.0012);
  }) as typeof fetch;
  await assert.rejects(
    () => runDecisionClassifier(e1, "t_test", { ...q, model: "openrouter/deepseek/deepseek-v4.1-flash", maxUsd: 1e-6 }),
    (e: unknown) => e instanceof ApiError && e.status === 402 && e.code === "spend_limit",
  );
  assert.equal(modelsFetches, 1);
  assert.equal(llmCalls, 0);
  // Between live (~$0.000035) and conservative (~$0.0048): succeeds, proving live price was used.
  const rLive = await runDecisionClassifier(e1, "t_test", { ...q, model: "openrouter/deepseek/deepseek-v4.1-flash", maxUsd: 0.001 });
  assert.equal(rLive.costUsd, 0.0012);
  assert.equal(s1.at(-1)?.costSource, "openrouter");
  assert.equal(llmCalls, 1);

  resetOpenRouterPriceCache();
  modelsFetches = 0;
  llmCalls = 0;
  const { env: eByok } = mockEnv({ providers: { openrouter: { provider: "openrouter", apiKey: "own-key" } as ProviderCredentials } });
  await assert.rejects(
    () => runDecisionClassifier(eByok, "t_test", { ...q, model: "openrouter/deepseek/deepseek-v4.1-flash", maxUsd: 1e-6 }),
    (e: unknown) => e instanceof ApiError && e.status === 402 && e.code === "spend_limit",
  );
  assert.equal(modelsFetches, 1);
  assert.equal(llmCalls, 0);

  // 2. Variable router (openrouter/openrouter/auto, -1 pricing) -> cached live max rate ($50/$250) enforced, never 0 or 400.
  resetOpenRouterPriceCache();
  llmCalls = 0;
  const { env: e2, settlements: s2 } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "or-key" } });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://openrouter.ai/api/v1/models")) {
      return Response.json({
        data: [
          { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
          { id: "acme/expensive-pro", pricing: { prompt: "0.000050", completion: "0.000250" } },
        ],
      });
    }
    llmCalls++;
    return sseReply(0.0021);
  }) as typeof fetch;
  // Between $30/$180 cold floor (~$0.01035) and $50/$250 live max (~$0.01585): proves live max is enforced.
  await assert.rejects(
    () => runDecisionClassifier(e2, "t_test", { ...q, model: "openrouter/openrouter/auto", maxUsd: 0.012 }),
    (e: unknown) => e instanceof ApiError && e.status === 402 && e.code === "spend_limit",
  );
  assert.equal(llmCalls, 0);
  const rRouter = await runDecisionClassifier(e2, "t_test", { ...q, model: "openrouter/openrouter/auto", maxUsd: 0.5 });
  assert.equal(rRouter.costUsd, 0.0021);
  assert.equal(s2.at(-1)?.costSource, "openrouter");
  assert.equal(llmCalls, 1);

  // 3. Cold unreachable table (/api/v1/models 503) -> $30/$180 cold floor enforced, never 0 or 400.
  resetOpenRouterPriceCache();
  llmCalls = 0;
  const { env: e3, settlements: s3 } = mockEnv({ extraEnv: { OPENROUTER_API_KEY: "or-key" } });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://openrouter.ai/api/v1/models")) return new Response("down", { status: 503 });
    llmCalls++;
    return sseReply(0.0042);
  }) as typeof fetch;
  await assert.rejects(
    () => runDecisionClassifier(e3, "t_test", { ...q, model: "openrouter/deepseek/deepseek-v4.1-flash", maxUsd: 0.008 }),
    (e: unknown) => e instanceof ApiError && e.status === 402 && e.code === "spend_limit",
  );
  assert.equal(llmCalls, 0);
  const rCold = await runDecisionClassifier(e3, "t_test", { ...q, model: "openrouter/deepseek/deepseek-v4.1-flash", maxUsd: 0.5 });
  assert.equal(rCold.costUsd, 0.0042);
  assert.equal(s3.at(-1)?.costSource, "openrouter");
  assert.equal(llmCalls, 1);

  assert.equal(estimatePiCostUsd("openrouter/openrouter/auto", 1_000_000, 1_000_000), 210);
  assert.equal(estimatePiCostUsd("openrouter/meta/muse-ember-1.1:free", 1000, 500), 0);
});

const invoice = { state: "Invoice INV-2291", fields: { invoice_number: { type: "text" } } };
const clairicUsage = { state_tokens: 61, image_tokens: 0, schema_tokens: 472, input_tokens: 655, output_tokens: 0, passes: 3 };

test("Clairic bills the documented 61 × 3 + 472 = 655 input tokens once, on either model", async () => {
  const answers = { invoice_number: { type: "text", span: [8, 16], value: "INV-2291", confidence: 1 } };
  for (const [selector, expected] of [["clairic", 0.0001572], ["clairic-flash", 0.0000655]] as const) {
    const model = `cloudflare/${selector}`;
    const { env, settlements } = mockEnv({ extraEnv: { AI: {
      async run(id: string, payload: unknown) {
        assert.equal(id, `@cf/${model}`);
        assert.deepEqual(payload, { ...invoice, model: selector });
        return { model: selector, answers, truncated: false, usage: clairicUsage };
      },
    } } });
    const costs: number[] = [];
    const out = await runExtraction(env, "t_test", {
      ...invoice, ...(selector === "clairic" ? {} : { model }), maxUsd: 1,
    }, { actor: "alice", onCost: usd => costs.push(usd) });
    assert.deepEqual(out.answers, answers);
    assert.deepEqual(out.usage, clairicUsage);
    assert.equal(out.model, model);
    assert.equal(out.costUsd, expected);
    assert.deepEqual(costs, [expected]);
    assert.equal(settlements.length, 1);
    const charge = settlements[0]!;
    assert.match(String(charge.refId), /^ext:/);
    assert.equal(charge.model, model);
    assert.equal(charge.actor, "alice");
    assert.equal(charge.inputTokens, 655);
    assert.equal(charge.costUsd, expected);
  }
});

test("Clairic forwards media, date, options and open field specs without requiring state", async () => {
  const input = {
    images: ["data:image/png;base64,AAAA", { content_type: "image/webp", base64: "AAAA", rotation: 90 }],
    documents: [{ content_type: "application/pdf", base64: "JVBERg==" }],
    reference_date: "2026-09-02", options: { include_quantiles: true, return_state_text: true },
    fields: { days: { type: "estimate", min: 0, max: 120, step: 1 }, contacts: { type: "list", items: "text" } },
  };
  const { env } = mockEnv({ extraEnv: { AI: {
    async run(_id: string, payload: unknown) {
      assert.deepEqual(payload, { ...input, model: "clairic" });
      return { model: "clairic-27b", state_text: "30 days", answers: { days: { type: "estimate", value: 30, median: 30 }, contacts: { type: "list", value: [] } },
        truncated: true, usage: { ...clairicUsage, output_tokens: 123 } };
    },
  } } });
  const result = await runExtraction(env, "t_test", input);
  assert.equal(result.state_text, "30 days");
  assert.equal(result.answers.days!.median, 30);
  assert.equal(result.truncated, true);
  assert.equal(result.costUsd, 0.0001572);
});

test("Clairic refuses invalid or unfunded requests before inference", async () => {
  let calls = 0;
  const extraEnv = { AI: { async run() { calls++; } } };
  const { env, settlements } = mockEnv({ extraEnv });
  const image = "data:image/jpeg;base64,AAAA";
  for (const patch of [
    { model: "cloudflare/clef" }, { state: " " }, { state: {} }, { fields: {} }, { fields: [] },
    { fields: { x: {} } }, { fields: { x: { type: 1 } } }, { reference_date: "2026-02-30" },
    { images: ["https://example.com/a.png"] }, { documents: [image] }, { images: ["data:image/png;base64,!!"] },
    { images: Array(32).fill(image), documents: ["data:application/pdf;base64,AAAA"] },
    { options: [] }, { maxUsd: -1 }, { actor: "spoof" },
  ]) await assert.rejects(runExtraction(env, "t_test", { ...invoice, ...patch }), { code: "invalid_request" });
  for (const patch of [{ state: "x".repeat(16 << 20) }, { images: [image + "A".repeat(6 << 20)] }]) {
    await assert.rejects(runExtraction(env, "t_test", { ...invoice, ...patch }), { code: "payload_too_large" });
  }
  await assert.rejects(runExtraction(env, "t_test", { ...invoice, maxUsd: 0 }), { code: "spend_limit" });
  await assert.rejects(runExtraction(mockEnv({ starterOnly: true, extraEnv }).env, "t_test", invoice), { code: "insufficient_credits" });
  assert.equal(calls, 0);
  assert.equal(settlements.length, 0);
});

test("Clairic maps binding errors and settles metered malformed answers", async () => {
  const replies = [
    () => { throw Object.assign(new Error("schema"), { status: 422 }); },
    () => { throw new Error("host failed"); },
    () => ({ usage: {} }),
    () => ({ usage: clairicUsage, answers: null }),
  ];
  const { env, settlements } = mockEnv({ extraEnv: { AI: { async run() { return replies.shift()!(); } } } });
  for (const code of ["invalid_request", "model_error", "model_error", "model_error"]) {
    await assert.rejects(runExtraction(env, "t_test", invoice), { code });
  }
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]!.costUsd, 0.0001572);
});

test("Workers AI Jev settles a metered reply after the caller aborts", async () => {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<unknown>();
  const { env, settlements } = mockEnv({ extraEnv: { AI: {
    run() { started.resolve(); return reply.promise; },
  } } });
  const controller = new AbortController();
  const call = runDecisionClassifier(env, "t_test", {
    model: "cloudflare/typesafe/jev-1.14.0", state: "x", questions: { spam: { type: "noul", instructions: "Spam?" } },
  }, controller.signal);
  await started.promise;
  controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  reply.resolve({
    model: "jev-1.14.0", answers: { spam: { type: "noul", noul: 0.7 } },
    usage: { input_tokens: 1000, output_tokens: 0 },
  });
  await call;
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]!.costUsd, 0.000042);
});

test("Clairic settles exactly once when metered usage arrives after abort or timeout", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const abort of [true, false]) {
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<unknown>();
    const { env, settlements } = mockEnv({ extraEnv: { AI: {
      run() { started.resolve(); return reply.promise; },
    } } });
    const controller = new AbortController();
    const pending: Promise<void>[] = [];
    const costs: number[] = [];
    const call = runExtraction(env, "t_test", invoice, {
      signal: controller.signal, waitUntil: work => pending.push(work), onCost: usd => costs.push(usd),
    });
    await started.promise;
    if (abort) controller.abort();
    else t.mock.timers.tick(EGRESS_DEADLINES.decisionsMs);
    await assert.rejects(call, abort ? { name: "AbortError" } : { code: "deadline_exceeded" });
    assert.equal(settlements.length, 0);
    assert.equal(pending.length, 1);
    reply.resolve({ model: "clairic", usage: clairicUsage, answers: {}, truncated: false });
    await Promise.all(pending);
    assert.deepEqual(costs, [0.0001572]);
    assert.equal(settlements.length, 1);
    assert.equal(settlements[0]!.costUsd, 0.0001572);
    assert.equal(settlements[0]!.inputTokens, 655);
  }
});

test("Clairic rejects excessive media counts without reading any array entries", async () => {
  const { env } = mockEnv();
  const malformed = (length: number) => Object.defineProperty(new Array(length), 0, {
    get() { assert.fail("media traversed before count check"); },
  });
  for (const media of [
    { images: malformed(1_000_000) },
    { documents: malformed(1_000_000) },
    { images: malformed(17), documents: malformed(16) },
  ]) {
    await assert.rejects(runExtraction(env, "t_test", { ...invoice, ...media }), {
      code: "invalid_request", message: /At most 32/,
    });
  }
});
