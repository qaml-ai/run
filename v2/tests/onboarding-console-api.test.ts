/**
 * Onboarding (must pass, see AGENTS.md): a brand-new person signs up in the console (email and password with
 * Turnstile, Google, GitHub), makes a first API key, and from code makes a first agent and a first run on the
 * production default model, paid by the starter credit.
 *
 * The new-account protections stay on (Turnstile, signup rate limits, new-tenant quotas, auto-suspend in log mode,
 * disposable domains) and must not block that first action. When they do block, the person gets a reason they can
 * act on, not a 500.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cookieJar, ORIGIN, signUpWithProvider, startOnboardingStack, TURNSTILE_PASS, TURNSTILE_PASS_SIGNIN, type CookieJar, type Stack,
} from "./helpers/onboarding.ts";

const CONSOLE = { "X-Agent-Runtime-Console": "1", Origin: ORIGIN, "Content-Type": "application/json" };

async function passwordSignup(stack: Stack, jar: CookieJar, body: Record<string, unknown>, ip: string) {
  return jar.take(await stack.ingress("/console/auth/signup", { method: "POST", ip, headers: CONSOLE, body: JSON.stringify(body) }));
}

function consoleCall(stack: Stack, jar: CookieJar, path: string, init: { method?: string; body?: unknown; createOnly?: boolean } = {}) {
  return stack.ingress(`/console${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { ...CONSOLE, Cookie: jar.header(), ...(init.createOnly && { "If-None-Match": "*" }) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

async function json(res: Response): Promise<Record<string, any>> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    assert.fail(`expected JSON, got ${res.status}: ${text.slice(0, 300)}`);
  }
}

/** The first steps after sign-up, as the console's quick start shows them. Returns the new API key. */
async function firstKeyAgentRun(stack: Stack, jar: CookieJar, label: string) {
  const me = await consoleCall(stack, jar, "/v2/me");
  assert.equal(me.status, 200);
  const profile = await json(me);
  assert.match(profile.tenantId, /^tnt_/);
  assert.equal(profile.defaultModel, "azure/gpt-6-luna");

  const minted = await consoleCall(stack, jar, "/v2/tokens", { body: { name: `${label} first key` } });
  const key = await json(minted);
  assert.equal(minted.status, 201, JSON.stringify(key));
  assert.match(key.token, /^cr_live_/);

  // From code now: the key alone.
  const agent = await stack.api(key.token, `/v2/agents/${label}-first`, { method: "PUT", body: { instructions: "You are a helpful first agent." } });
  assert.equal(agent.status, 201, await agent.clone().text());
  const run = await stack.api(key.token, `/v2/agents/${label}-first/runs`, { body: { prompt: `hello from ${label}`, wait: true } });
  const result = await json(run);
  assert.equal(run.status, 200, JSON.stringify(result));
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.match(result.text, new RegExp(`luna ok: .*hello from ${label}`));
  assert.ok(result.usage.costUsd > 0, "the first run is billed (to the starter credit)");

  // A stateless first call works too.
  const once = await stack.api(key.token, "/v2/runs", { body: { input: `one-off from ${label}` } });
  const onceBody = await json(once);
  assert.equal(once.status, 200, JSON.stringify(onceBody));
  assert.match(String(onceBody.text ?? ""), /luna ok/);

  const detail = await json(await stack.admin(`/v2/admin/ops/account?tenant=${encodeURIComponent(profile.tenantId)}&days=1`));
  const abuse = detail.account.abuse ?? {};
  assert.equal(abuse.suspended ?? false, false, JSON.stringify(abuse));
  assert.equal(abuse.autoSuspendMode, "log");
  assert.equal(stack.unexpectedOutbound.length, 0, stack.unexpectedOutbound.join("\n"));
  return { apiKey: key.token as string, tenantId: profile.tenantId as string };
}

test("onboarding: console and API sign-up for brand-new accounts through a first agent run", { timeout: 300_000 }, async (t) => {
  const stack = await startOnboardingStack(t);

  await t.test("sign-in page advertises every way in, with Turnstile", async () => {
    const methods = await json(await stack.ingress("/console/auth/methods"));
    assert.deepEqual(
      { github: methods.github, google: methods.google, password: methods.password, signup: methods.signup, mode: methods.signup_mode },
      { github: true, google: true, password: true, signup: true, mode: "open" },
    );
    assert.equal(typeof methods.turnstile_site_key, "string");
  });

  await t.test("email and password with Turnstile, then first key, agent and run", async () => {
    const jar = cookieJar();
    const ip = "203.0.113.11";
    const base = { email: "first.email.user@example.com", password: "a-long-enough-password", name: "Email User" };

    // Blocked cases first: each a 4xx with a message the form can show.
    const noToken = await passwordSignup(stack, jar, base, ip);
    assert.equal(noToken.status, 403);
    assert.equal((await json(noToken)).error.code, "turnstile_required");
    const badToken = await passwordSignup(stack, jar, { ...base, turnstileToken: "expired-widget-token" }, ip);
    assert.equal(badToken.status, 403);
    const bad = await json(badToken);
    assert.equal(bad.error.code, "turnstile_failed");
    assert.match(bad.error.message, /Complete it again/);
    const disposable = await passwordSignup(stack, jar, { ...base, email: "throwaway@mailinator.com", turnstileToken: TURNSTILE_PASS }, ip);
    assert.equal(disposable.status, 400);
    const disposableBody = await json(disposable);
    assert.equal(disposableBody.error.code, "disposable_email");
    assert.match(disposableBody.error.message, /permanent email/);
    const shortPassword = await passwordSignup(stack, jar, { ...base, password: "short", turnstileToken: TURNSTILE_PASS }, ip);
    assert.equal(shortPassword.status, 400);
    assert.match((await json(shortPassword)).error.message, /8 and 256 characters/);
    assert.equal(jar.get("cr_console"), undefined, "no session from a refused sign-up");

    const ok = await passwordSignup(stack, jar, { ...base, turnstileToken: TURNSTILE_PASS }, ip);
    const okBody = await json(ok);
    assert.equal(ok.status, 201, JSON.stringify(okBody));
    assert.ok(jar.get("cr_console"), "signed in");
    await firstKeyAgentRun(stack, jar, "email");

    const again = await passwordSignup(stack, cookieJar(), { ...base, turnstileToken: TURNSTILE_PASS }, "203.0.113.12");
    assert.equal(again.status, 409);
    assert.equal((await json(again)).error.code, "email_exists");
  });

  await t.test("Get started: create a definition and its bound session once through the console, then read both through v3", async () => {
    const jar = cookieJar();
    const signup = await passwordSignup(stack, jar, {
      email: "definition.signup@example.com", password: "a-long-enough-password", turnstileToken: TURNSTILE_PASS,
    }, "203.0.113.61");
    assert.equal(signup.status, 201);
    const slug = "reading-list";
    const config = {
      model: "azure/gpt-6-luna", instructions: "Prepare a reading list.", builtins: ["files", "bash", "web_fetch", "web_search"],
    };
    const put = (path: string, body: unknown) => consoleCall(stack, jar, path, { method: "PUT", createOnly: true, body });
    const definitionPath = `/v2/definitions/${slug}`;
    const sessionPath = `/v2/agents/${slug}`;
    assert.equal((await put(definitionPath, config)).status, 200);
    const created = await put(sessionPath, { definition: slug });
    assert.equal(created.status, 201);
    const { id } = await json(created);
    assert.match(id, /^agt_/);
    assert.equal((await put(definitionPath, { ...config, instructions: "Replacement" })).status, 412);
    assert.equal((await put(sessionPath, { instructions: "Replacement" })).status, 412);

    const agents = await json(await consoleCall(stack, jar, "/v3/agents"));
    const agent = agents.agents.find((row: { slug: string }) => row.slug === slug);
    assert.ok(agent?.id);
    assert.equal(agent.config.instructions, config.instructions);
    const sessions = await json(await consoleCall(stack, jar, "/v3/sessions?order=recent&limit=12"));
    const session = sessions.sessions.find((row: { id: string }) => row.id === id);
    assert.equal(session.key, slug);
    assert.equal(session.agent, slug);
    assert.equal(session.agentId, agent.id);
    const detail = await json(await consoleCall(stack, jar, `/v3/sessions/${id}`));
    assert.equal(detail.agent, slug);
    assert.equal(detail.instructions, config.instructions);
  });

  for (const provider of ["google", "github"] as const) {
    await t.test(`${provider}: sign-up, then first key, agent and run`, async () => {
      const jar = cookieJar();
      const identity = provider === "google"
        ? { provider, id: "g-console-1", email: "first.google.user@gmail.com", name: "Google User" }
        : { provider, id: "88001", email: "first.github.user@example.org", name: "GitHub User" };
      const landed = await signUpWithProvider(stack, jar, identity, undefined, provider === "google" ? "203.0.113.21" : "203.0.113.22");
      assert.equal(landed.url.pathname, "/console/", `landed on ${landed.url.href}`);
      assert.ok(jar.get("cr_console"));
      const { tenantId } = await firstKeyAgentRun(stack, jar, provider);

      // Signing in again later is the same account, not a second one.
      const later = cookieJar();
      await signUpWithProvider(stack, later, identity, undefined, "203.0.113.23");
      assert.equal((await json(await consoleCall(stack, later, "/v2/me"))).tenantId, tenantId);
    });
  }

  await t.test("a provider account without a verified email is told why", async () => {
    const jar = cookieJar();
    const landed = await signUpWithProvider(stack, jar, { provider: "google", id: "g-unverified", email: "unverified@gmail.com", emailVerified: false }, undefined, "203.0.113.31");
    assert.equal(landed.url.pathname, "/console/sign-in");
    assert.match(landed.url.searchParams.get("error") ?? "", /verified/);
    assert.equal(jar.get("cr_console"), undefined);
  });

  await t.test("a disposable address at Google or GitHub is refused with the reason", async () => {
    const jar = cookieJar();
    const landed = await signUpWithProvider(stack, jar, { provider: "github", id: "88002", email: "someone@mailinator.com" }, undefined, "203.0.113.32");
    assert.equal(landed.url.pathname, "/console/sign-in");
    assert.match(landed.url.searchParams.get("error") ?? "", /Disposable email addresses cannot be used/);
  });

  await t.test("too many sign-ups from one address: a wait, in seconds, and existing accounts still sign in", async () => {
    const ip = "203.0.113.41";
    // Three new accounts an hour per address (SIGNUP_IP_LIMIT); the fourth waits.
    for (let i = 1; i <= 3; i++) {
      const res = await passwordSignup(stack, cookieJar(), { email: `same.ip.${i}@example.com`, password: "a-long-enough-password", turnstileToken: TURNSTILE_PASS }, ip);
      assert.equal(res.status, 201, `sign-up ${i}: ${await res.text()}`);
    }
    const limited = await passwordSignup(stack, cookieJar(), { email: "same.ip.4@example.com", password: "a-long-enough-password", turnstileToken: TURNSTILE_PASS }, ip);
    assert.equal(limited.status, 429);
    const body = await json(limited);
    assert.equal(body.error.code, "auth_rate_limited");
    assert.match(body.error.message, /Try again in \d+ seconds/);
    const oauthLimited = await signUpWithProvider(stack, cookieJar(), { provider: "google", id: "g-same-ip", email: "same.ip.google@gmail.com" }, undefined, ip);
    assert.equal(oauthLimited.url.pathname, "/console/sign-in");
    assert.match(oauthLimited.url.searchParams.get("error") ?? "", /Too many signup attempts\. Try again in \d+ seconds/);
    // An existing account is not a sign-up: it is never held back by the sign-up limit.
    const existing = await stack.ingress("/console/auth/password", {
      method: "POST", ip, headers: CONSOLE,
      body: JSON.stringify({ email: "same.ip.1@example.com", password: "a-long-enough-password", turnstileToken: TURNSTILE_PASS_SIGNIN }),
    });
    assert.equal(existing.status, 200, await existing.clone().text());
  });

  await t.test("starter credit covers the default model only, and a paid model says how to fix it", async () => {
    const jar = cookieJar();
    await passwordSignup(stack, jar, { email: "paid.model.user@example.com", password: "a-long-enough-password", turnstileToken: TURNSTILE_PASS }, "203.0.113.51");
    const { apiKey } = await firstKeyAgentRun(stack, jar, "starter");
    const put = await stack.api(apiKey, "/v2/agents/paid-model", { method: "PUT", body: { model: "openai/gpt-5.5" } });
    assert.ok(put.status === 201 || put.status === 402, `create with a paid model: ${put.status} ${await put.clone().text()}`);
    const run = await stack.api(apiKey, "/v2/agents/paid-model/runs", { body: { prompt: "hi", wait: true } });
    const body = await json(run);
    const error = run.status === 402 ? body.error : body.error;
    assert.ok(run.status === 402 || body.status === "failed", `paid model without credit: ${run.status} ${JSON.stringify(body)}`);
    assert.equal(error?.code, "insufficient_credits", JSON.stringify(body));
    assert.match(error.message, /add your own provider key \(BYOK\); your starter credit still covers agent time and VM\. Or add credits/);
  });
});
