/**
 * Onboarding (must pass, see AGENTS.md): a brand-new account's starter credit funds runs on its own provider key
 * (BYOK) for every provider, while platform-billed models other than the starter model stay refused.
 *
 * On BYOK the provider bills the account for model calls; camelRun charges only agent time and VM, which the starter
 * credit pays for once the BYOK infra credit is spent. On our keys (our hosted OpenRouter included, `:free` models
 * too) the starter credit covers only `azure/gpt-6-luna`, and the refusal names the BYOK path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cookieJar, ORIGIN, startOnboardingStack, TURNSTILE_PASS, type Stack } from "./helpers/onboarding.ts";

const CONSOLE = { "X-Agent-Runtime-Console": "1", Origin: ORIGIN, "Content-Type": "application/json" };

async function json(res: Response): Promise<Record<string, any>> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    assert.fail(`expected JSON, got ${res.status}: ${text.slice(0, 300)}`);
  }
}

/** A new self-serve account (email sign-up, Turnstile passed), its first API key and tenant. */
async function newAccount(stack: Stack, email: string, ip: string): Promise<{ apiKey: string; tenantId: string }> {
  const jar = cookieJar();
  const signup = jar.take(await stack.ingress("/console/auth/signup", {
    method: "POST", ip, headers: CONSOLE, body: JSON.stringify({ email, password: "a-long-enough-password", turnstileToken: TURNSTILE_PASS }),
  }));
  assert.equal(signup.status, 201, await signup.clone().text());
  const minted = await stack.ingress("/console/v2/tokens", { method: "POST", headers: { ...CONSOLE, Cookie: jar.header() }, body: JSON.stringify({ name: "first key" }) });
  assert.equal(minted.status, 201, await minted.clone().text());
  const apiKey = (await json(minted)).token as string;
  const me = await json(await stack.api(apiKey, "/v2/me"));
  assert.equal(me.starterCreditUsd, 1, JSON.stringify(me));
  assert.equal(me.balanceUsd, 0);
  return { apiKey, tenantId: me.tenantId };
}

/** Spends the sign-up BYOK infra credit, so only the starter credit can pay for agent time and VM. */
async function spendInfraCredit(stack: Stack, tenantId: string) {
  const res = await stack.admin("/v2/admin/ops/account/credits", {
    method: "POST", body: { tenantId, amountUsd: -5, creditType: "infra", note: "onboarding test: infra credit spent" },
  });
  const body = await json(res);
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.infraCreditUsd, 0, JSON.stringify(body));
}

async function starterCreditUsd(stack: Stack, apiKey: string): Promise<number> {
  return (await json(await stack.api(apiKey, "/v2/me"))).starterCreditUsd;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T;
  do {
    last = await read();
    if (done(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  assert.fail(`${what}: still ${JSON.stringify(last)}`);
}

/** A key of the account's own, an agent on a model other than Luna, and a first run paid by the starter credit. */
async function byokRunOnStarterCredit(stack: Stack, input: {
  email: string; ip: string; provider: "openrouter" | "anthropic"; apiKey: string; baseUrl: string; model: string;
}) {
  const account = await newAccount(stack, input.email, input.ip);
  await spendInfraCredit(stack, account.tenantId);
  const put = await stack.api(account.apiKey, `/v2/providers/${input.provider}`, { method: "PUT", body: { apiKey: input.apiKey, baseUrl: input.baseUrl } });
  assert.equal(put.status, 200, await put.clone().text());

  const agent = await stack.api(account.apiKey, `/v2/agents/${input.provider}-own-key`, { method: "PUT", body: { model: input.model, instructions: "Answer briefly." } });
  assert.equal(agent.status, 201, await agent.clone().text());
  const callsBefore = stack.byok.calls[input.provider];
  const run = await stack.api(account.apiKey, `/v2/agents/${input.provider}-own-key/runs`, { body: { prompt: `hello on my own ${input.provider} key`, wait: true } });
  const result = await json(run);
  assert.equal(run.status, 200, JSON.stringify(result));
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.match(result.text, new RegExp(`byok ${input.provider} ok: .*hello on my own ${input.provider} key`));
  assert.equal(result.usage.byok, true, JSON.stringify(result.usage));
  assert.ok(stack.byok.calls[input.provider] > callsBefore, `the run called the account's own ${input.provider} key`);

  // The starter credit pays for the run's agent time: it draws down, and the balance never goes below zero.
  const left = await until(() => starterCreditUsd(stack, account.apiKey), (usd) => usd < 1, "starter credit draws down for BYOK agent time");
  assert.ok(left > 0.99, `a short BYOK run costs only agent time, not model tokens: ${left} left`);
  const me = await json(await stack.api(account.apiKey, "/v2/me"));
  assert.equal(me.balanceUsd, 0);

  // A stateless one-off call on the account's own key is admitted on starter credit too.
  const once = await stack.api(account.apiKey, "/v2/runs", { body: { model: input.model, input: "one-off on my own key" } });
  const onceBody = await json(once);
  assert.equal(once.status, 200, JSON.stringify(onceBody));
  assert.match(String(onceBody.text ?? ""), new RegExp(`byok ${input.provider} ok`));
  assert.equal(stack.unexpectedOutbound.length, 0, stack.unexpectedOutbound.join("\n"));
}

test("onboarding: starter credit funds runs on the account's own provider key, for every provider", { timeout: 300_000 }, async (t) => {
  const stack = await startOnboardingStack(t);

  await t.test("own OpenRouter key: a model other than Luna runs on starter credit", async () => {
    await byokRunOnStarterCredit(stack, {
      email: "byok.openrouter.user@example.com", ip: "198.51.100.61", provider: "openrouter",
      apiKey: "sk-or-tenant-own-key", baseUrl: stack.byok.openrouterBaseUrl, model: "openrouter/anthropic/claude-haiku-5.5",
    });
  });

  await t.test("own Anthropic key: a model other than Luna runs on starter credit", async () => {
    await byokRunOnStarterCredit(stack, {
      email: "byok.anthropic.user@example.com", ip: "198.51.100.62", provider: "anthropic",
      apiKey: "sk-ant-tenant-own-key", baseUrl: stack.byok.anthropicBaseUrl, model: "anthropic/claude-sonnet-5-5",
    });
  });

  await t.test("our hosted OpenRouter, even a :free model, is refused on starter credit with the BYOK path named", async () => {
    const { apiKey } = await newAccount(stack, "platform.free.user@example.com", "198.51.100.63");
    const put = await stack.api(apiKey, "/v2/agents/hosted-free", { method: "PUT", body: { model: "openrouter/google/gemma-4-31b-it:free" } });
    assert.ok(put.status === 201 || put.status === 402, `create with a platform model: ${put.status} ${await put.clone().text()}`);
    const run = await stack.api(apiKey, "/v2/agents/hosted-free/runs", { body: { prompt: "hi", wait: true } });
    const body = await json(run);
    assert.ok(run.status === 402 || body.status === "failed", `platform :free model on starter credit: ${run.status} ${JSON.stringify(body)}`);
    assert.equal(body.error?.code, "insufficient_credits", JSON.stringify(body));
    assert.match(body.error.message, /Starter credit covers azure\/gpt-6-luna on our keys/);
    assert.match(body.error.message, /add your own provider key \(BYOK\); your starter credit still covers agent time and VM/);
    assert.equal(await starterCreditUsd(stack, apiKey), 1, "a refused run spends nothing");
    assert.equal(stack.unexpectedOutbound.length, 0, stack.unexpectedOutbound.join("\n"));
  });
});
