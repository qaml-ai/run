import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildPiModels, concreteModelId, getProviderLookupCandidates, parsePiModelRef,
  prefetchedCredentialsFor, resolveTenantByokProvider,
} from "../worker/src/pi/models.ts";
import type { Env, ProviderCredentials, StartRunHints } from "../worker/src/types.ts";
import { oldPrefetchedCredentialsFor } from "./helpers/old-byok-prefetch.ts";

const fast = "openrouter/meta/muse-ember";
const claude = "anthropic/claude-sonnet-4-0";
const openai = "openai/gpt-4o";
const google = "google/gemini-2.5-flash";
const records: Record<string, ProviderCredentials> = Object.fromEntries(
  ["openai", "anthropic", "openrouter", "gemini"].map(provider => [provider, {
    provider, apiKey: `fixture-${provider}`, baseUrl: `https://${provider}.example.test/v1`, apiStyle: "openai-chat",
  }]),
);

function family(provider: string): string {
  if (provider === "google") return "gemini";
  if (provider === "openai-responses") return "openai";
  return provider;
}

type Prefetch = NonNullable<StartRunHints["prefetchedProvider"]>;

async function checkRun(rawModel: string, hint: Prefetch, expectedProvider: string, accepted: boolean, keyScope?: string) {
  const lookups: Array<[string, string | null]> = [];
  const env = {
    DEFAULT_MODEL: claude,
    OPENROUTER_API_KEY: "fixture-platform-openrouter",
    TENANT_DO: {
      idFromName: (name: string) => name,
      get: () => ({
        async getProviderSecret(provider: string, scope: string | null) {
          lookups.push([provider, scope]);
          return records[provider] ?? null;
        },
      }),
    },
  } as unknown as Env;
  const scope = keyScope?.trim() || null;
  const expected = accepted ? hint.credentials : records[expectedProvider];
  const direct = prefetchedCredentialsFor(env, rawModel, keyScope, hint);
  assert.deepEqual(direct, accepted ? { [expectedProvider]: expected } : undefined);

  const resolved = await resolveTenantByokProvider(env, "tenant", rawModel, hint, keyScope);
  assert.equal(resolved.isByok, expected !== null);
  assert.deepEqual(resolved.prefetchedProvider, accepted ? hint : {
    model: concreteModelId(rawModel, env), keyScope: scope, credentials: expected,
  });
  const prefetchedCredentials = prefetchedCredentialsFor(env, rawModel, keyScope, resolved.prefetchedProvider);
  const models = await buildPiModels({ env, tenantId: "tenant", rawModel, keyScope, prefetchedCredentials });
  const ref = parsePiModelRef(rawModel, env);
  assert.equal(ref.provider, expectedProvider);
  const model = models.getModel(ref.provider, ref.modelId);
  assert.ok(model);
  const requests: Request[] = [];
  const result = await models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, {
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      const chunk = { choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  }).result();
  assert.equal(result.stopReason, "stop");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `${expected?.baseUrl ?? "https://openrouter.ai/api/v1"}/chat/completions`);
  assert.equal(requests[0].headers.get("authorization"), `Bearer ${expected?.apiKey ?? env.OPENROUTER_API_KEY}`);
  assert.deepEqual(lookups, accepted ? [] : [[expectedProvider, scope]]);

  // Looking up the other providers now exercises their lazy auth as well.
  for (const { id } of models.getProviders()) {
    const auth = await models.getAuth(id);
    const record = Object.values(records).find(row => row.apiKey === auth?.auth.apiKey);
    if (record) assert.equal(family(id), family(record.provider));
  }
}

test("old default label and OpenAI record are refused when the agent default is Anthropic", async () => {
  await checkRun("camelrun/default", { model: "camelrun/default", credentials: records.openai }, "anthropic", false);
});

test("a prefetch for the previous concrete OpenAI default requires the new Anthropic default's own key", async () => {
  await checkRun("camelrun/default", { model: openai, credentials: records.openai }, "anthropic", false);
});

test("old fast label and OpenAI record are refused when the agent routes fast to OpenRouter", async () => {
  await checkRun("camelrun/fast", { model: "camelrun/fast", credentials: records.openai }, "openrouter", false);
});

test("a concrete label cannot vouch for a different provider's record", async () => {
  await checkRun("camelrun/fast", { model: fast, credentials: records.openai }, "openrouter", false);
});

test("different concrete models from the same provider still require a fresh lookup", async () => {
  await checkRun("camelrun/fast", { model: "openrouter/google/gemini-4-carbon", credentials: records.openrouter }, "openrouter", false);
});

test("a different key scope requires a lookup in the run's own scope", async () => {
  await checkRun(openai, {
    model: openai, keyScope: "org-b", credentials: { ...records.openai, apiKey: "fixture-other-org" },
  }, "openai", false, " org-a ");
});

test("a record missing its provider requires a fresh lookup", async () => {
  const { provider: _provider, ...unnamed } = records.openai;
  await checkRun(claude, { model: claude, credentials: unnamed as ProviderCredentials }, "anthropic", false);
});

test("a concrete prefetch with a matching provider and normalized scope needs no lookup", async () => {
  await checkRun("camelrun/fast", { model: fast, keyScope: " org-a ", credentials: records.openrouter }, "openrouter", true, "org-a");
});

test("Google and OpenAI Responses accept records from their respective lookup families", async () => {
  await checkRun(google, { model: google, credentials: { ...records.gemini, provider: "Gemini" } }, "gemini", true);
  const responses = "openai-responses/gpt-4o";
  await checkRun(responses, { model: responses, credentials: records.openai }, "openai", true);
});

test("a matching null prefetch uses the platform key without a tenant lookup", async () => {
  await checkRun("camelrun/fast", { model: fast, keyScope: "   ", credentials: null }, "openrouter", true);
});

test("mock and unscoped platform Azure models never file a prefetched record", async () => {
  // No TENANT_DO binding: either path would fail if it attempted a lookup.
  const env = {} as Env;
  for (const model of ["mock/echo", "azure/gpt-6.1-terra"]) {
    for (const credentials of [records.openai, null]) {
      const hint = { model, credentials };
      assert.equal(prefetchedCredentialsFor(env, model, null, hint), undefined);
      const resolved = await resolveTenantByokProvider(env, "tenant", model, hint);
      assert.equal(resolved.isByok, false);
      assert.deepEqual(resolved.prefetchedProvider, model === "mock/echo" ? undefined : { model, keyScope: null, credentials: null });
      assert.equal(prefetchedCredentialsFor(env, model, null, resolved.prefetchedProvider), undefined);
    }
  }
});

test("an old AgentDO refuses new concrete labels for aliases and files accepted records in their own family", () => {
  for (const [workerDefault, agentDefault] of [[openai, claude], [google, "camelrun/strong"]]) {
    const workerEnv = { DEFAULT_MODEL: workerDefault } as Env;
    for (const stored of ["camelrun/default", "camelrun/fast", "camelrun/strong", "muse-ember", openai, claude, fast, google, "openai-responses/gpt-4o"]) {
      const model = concreteModelId(stored, workerEnv);
      const credentials = getProviderLookupCandidates(workerEnv, model).candidates.map(p => records[p]).find(Boolean);
      assert.ok(credentials);
      const filed = oldPrefetchedCredentialsFor({ DEFAULT_MODEL: agentDefault }, stored, null, { model, credentials });
      if (stored.startsWith("camelrun/") || stored === "muse-ember") {
        assert.equal(filed, undefined, stored);
      } else {
        assert.deepEqual(filed, { [family(credentials.provider)]: credentials }, stored);
      }
    }
  }
});
