import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDeepHealth, deepHealth, resetDeepHealthCache } from "../worker/src/health-deep.ts";
import type { Env } from "../worker/src/types.ts";

const SECRET = "sk-test-SECRET-VALUE-0000";

function env(overrides: Partial<Env> = {}): Env {
  return {
    ADMIN_SECRET: SECRET,
    VAULT_SECRET: SECRET,
    AZURE_OPENAI_SOL_ENDPOINT: "https://sol.openai.azure.com/",
    AZURE_OPENAI_SOL_API_KEY: SECRET,
    AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.openai.azure.com/openai/v1",
    AZURE_OPENAI_LUNA_API_KEY: SECRET,
    OPENAI_API_KEY: SECRET,
    ANTHROPIC_API_KEY: SECRET,
    OPENROUTER_API_KEY: SECRET,
    ELEVENLABS_API_KEY: SECRET,
    STRIPE_SECRET_KEY: SECRET,
    BRAVE_SEARCH_API_KEY: SECRET,
    TENANT_DO: {} as Env["TENANT_DO"],
    AGENT_DO: {} as Env["AGENT_DO"],
    BROWSER: {} as Env["BROWSER"],
    ...overrides,
  } as Env;
}

/** Answers by host; records each request's URL, method and headers. */
function upstream(answers: Record<string, () => Response>) {
  const seen: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body as string | undefined });
    const answer = answers[new URL(url).hostname];
    if (!answer) throw new TypeError("fetch failed");
    return answer();
  }) as typeof fetch;
  return { seen, fetchImpl };
}

const ok = () => Response.json({ data: [] });

test("deep health probes each configured family once, cheaply, and reports status and latency without secrets", async () => {
  const { seen, fetchImpl } = upstream({
    "sol.openai.azure.com": ok,
    "luna.openai.azure.com": () => Response.json({ error: { code: "DeploymentNotFound", message: `bad ${SECRET}` } }, { status: 404 }),
    "api.openai.com": ok,
    "api.anthropic.com": () => Response.json({ type: "error", error: { type: "authentication_error" } }, { status: 401 }),
    "openrouter.ai": ok,
    "api.elevenlabs.io": ok,
    "api.stripe.com": () => Response.json({ error: { type: "invalid_request_error" } }, { status: 403 }),
    "api.search.brave.com": () => Response.json({ web: { results: [] } }),
  });
  const report = await buildDeepHealth(env(), fetchImpl);
  const by = Object.fromEntries(report.providers.map((p) => [p.family, p]));

  assert.equal(seen.length, 8, "every configured family once; Gemini, Exa and Parallel have no key");
  assert.equal(by.search_brave!.status, "failed");
  assert.equal(by.search_brave!.detail, "no results", "a search that answers nothing is a failure");
  assert.equal(by.search_exa!.status, "not_configured");
  const brave = new URL(seen.find((s) => s.url.includes("brave"))!.url);
  assert.equal(brave.searchParams.get("count"), "1");
  assert.equal(seen.find((s) => s.url.includes("brave"))!.headers.get("x-subscription-token"), SECRET);
  assert.deepEqual(by.gemini, { family: "gemini", label: "Gemini", configured: false, status: "not_configured" });
  assert.equal(by.azure_sol!.status, "ok");
  assert.equal(by.azure_luna!.status, "failed");
  assert.equal(by.azure_luna!.detail, "HTTP 404: deployment not found");
  assert.equal(by.anthropic!.detail, "HTTP 401: key rejected");
  assert.equal(by.stripe!.status, "ok", "a restricted Stripe key without balance read is still a valid key");
  assert.ok(report.providers.every((p) => p.status === "not_configured" || typeof p.latencyMs === "number"));
  assert.equal(report.ok, false);

  const sol = seen.find((s) => s.url.startsWith("https://sol."))!;
  assert.equal(sol.url, "https://sol.openai.azure.com/openai/v1/responses");
  assert.deepEqual(JSON.parse(sol.body!), { model: "gpt-6.1-terra", input: "ping", max_output_tokens: 16, store: false });
  assert.equal(seen.find((s) => s.url.startsWith("https://luna."))!.url, "https://luna.openai.azure.com/openai/v1/responses");
  for (const s of seen.filter((s) => !s.url.includes("azure.com") && !s.url.includes("search"))) assert.equal(s.method, "GET", `${s.url} is a read`);
  assert.equal(seen.find((s) => s.url.includes("openrouter"))!.url, "https://openrouter.ai/api/v1/key");

  const text = JSON.stringify(report);
  assert.ok(!text.includes(SECRET) && !text.includes("sk-test"), "no key and no upstream body in the report");
  assert.equal(report.bindings.BROWSER, true);
  assert.equal(report.bindings.IMAGES, false);
  assert.ok(report.config.missingRequired.includes("TOOL_IDENTITY_PRIVATE_JWK"));
  assert.ok(!report.config.missingRequired.includes("OPENROUTER_API_KEY"));
  // Every production Worker's pending names, with an owner and age, so the Health tab can warn on old ones.
  assert.ok(report.config.pending.length > 0);
  assert.ok(report.config.pending.every((p) => p.owner && /^\d{4}-\d{2}-\d{2}$/.test(p.since) && typeof p.overdue === "boolean"));
  assert.equal(report.config.pendingOverdueDays, 3);
});

test("deep health: an unreachable or slow provider fails; a missing key is not configured, not failed", async () => {
  const { fetchImpl } = upstream({});
  const report = await buildDeepHealth(env({ OPENROUTER_API_KEY: undefined, ELEVENLABS_API_KEY: " " }), fetchImpl);
  const by = Object.fromEntries(report.providers.map((p) => [p.family, p]));
  assert.equal(by.openai!.status, "failed");
  assert.equal(by.openai!.detail, "unreachable");
  assert.equal(by.openrouter!.status, "not_configured");
  assert.equal(by.elevenlabs!.status, "not_configured", "a blank key is not a key");
  assert.ok(report.config.missingRequired.includes("OPENROUTER_API_KEY"), "the 2026-11 gap shows as missing config");
});

test("deep health is cached for 10 minutes, shared by concurrent callers, and a refresh is rate-limited", async () => {
  resetDeepHealthCache();
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Response.json({});
  }) as typeof fetch;
  const e = env();
  const [a, b] = await Promise.all([deepHealth(e, { fetchImpl }), deepHealth(e, { fetchImpl })]);
  const perRun = calls;
  assert.equal(perRun, 8);
  assert.equal(a.checkedAt, b.checkedAt);
  await deepHealth(e, { fetchImpl });
  await deepHealth(e, { fetchImpl, refresh: true });
  assert.equal(calls, perRun, "neither a second call nor a refresh within a minute probes again");
  resetDeepHealthCache();
});

test("deep health on a self-host (DEPLOYMENT_KIND=self_host) counts only settings every deployment needs", async () => {
  const { fetchImpl } = upstream({});
  const selfHost = {
    ADMIN_SECRET: SECRET,
    VAULT_SECRET: SECRET,
    CAMELFS_BACKEND: "cloudflare",
    DURABLE_TASK_ENGINE: "cloudflare_workflows",
    DEPLOYMENT_KIND: "self_host",
    STRIPE_MODE: "test",
  } as unknown as Env;
  const report = await buildDeepHealth(selfHost, fetchImpl);
  assert.deepEqual(report.config.missingRequired, [], "no camelAI production keys (Azure, ElevenLabs, Turnstile...) required");
  assert.deepEqual(report.config.missingPending, []);
  assert.deepEqual(report.config.pending, [], "camelAI production's pending names are not a self-host's");
  const { VAULT_SECRET: _gone, ...noVault } = selfHost as unknown as Record<string, unknown>;
  assert.deepEqual((await buildDeepHealth(noVault as unknown as Env, fetchImpl)).config.missingRequired, ["VAULT_SECRET"]);
  // Without the marker the production list applies unchanged.
  const { DEPLOYMENT_KIND: _kind, ...prod } = selfHost as unknown as Record<string, unknown>;
  const prodReport = await buildDeepHealth(prod as unknown as Env, fetchImpl);
  for (const name of ["AZURE_OPENAI_SOL_API_KEY", "ELEVENLABS_API_KEY", "TURNSTILE_SECRET"]) assert.ok(prodReport.config.missingRequired.includes(name), name);
  assert.ok(prodReport.config.pending.length > 0, "production keeps its pending list");
});
