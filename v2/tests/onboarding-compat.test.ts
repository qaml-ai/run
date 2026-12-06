/**
 * Onboarding (must pass, see AGENTS.md): a brand-new account's first agent and first session through the
 * compatibility facades, with the vendors' own SDKs pointed at camelRun (only `baseURL` and `apiKey` change).
 *
 * Claude Managed Agents (`/anthropic/v1`) and OpenAI Agents (`/openai/v1`), each through the public ingress, on the
 * starter credit's model. A model the starter credit does not cover is refused with a reason the person can act on.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { cookieJar, ORIGIN, startOnboardingStack, TURNSTILE_PASS, type Stack } from "./helpers/onboarding.ts";

/** The SDKs' fetch, sent through the ingress the way the internet reaches camelRun. */
function viaIngress(stack: Stack) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
    return stack.ingress(url.pathname + url.search, { origin: url.origin, method: req.method, headers: req.headers, body });
  }) as typeof fetch;
}

/** A new self-serve account (email sign-up, Turnstile passed) and its first API key. */
async function newAccount(stack: Stack, email: string, ip: string): Promise<string> {
  const jar = cookieJar();
  const headers = { "X-Agent-Runtime-Console": "1", Origin: ORIGIN, "Content-Type": "application/json" };
  const signup = jar.take(await stack.ingress("/console/auth/signup", {
    method: "POST", ip, headers, body: JSON.stringify({ email, password: "a-long-enough-password", turnstileToken: TURNSTILE_PASS }),
  }));
  assert.equal(signup.status, 201, await signup.clone().text());
  const minted = await stack.ingress("/console/v2/tokens", { method: "POST", headers: { ...headers, Cookie: jar.header() }, body: JSON.stringify({ name: "sdk" }) });
  assert.equal(minted.status, 201, await minted.clone().text());
  return ((await minted.json()) as { token: string }).token;
}

/** How many v2 agents the account has (each facade session runs on one). */
async function v2AgentCount(stack: Stack, apiKey: string): Promise<number> {
  const res = await stack.ingress("/v2/agents?limit=1", { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(res.status, 200, await res.clone().text());
  return ((await res.json()) as { total: number }).total;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T;
  do {
    last = await read();
    if (done(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  assert.fail(`${what}: still ${JSON.stringify(last).slice(0, 800)}`);
}

test("onboarding: first agent and session through the Claude Managed Agents and OpenAI Agents facades", { timeout: 300_000 }, async (t) => {
  const stack = await startOnboardingStack(t);

  await t.test("Claude Managed Agents: environment, agent, session, first reply", async () => {
    const apiKey = await newAccount(stack, "first.cma.user@example.com", "192.0.2.11");
    const client = new Anthropic({ baseURL: `${ORIGIN}/anthropic`, apiKey, maxRetries: 0, fetch: viaIngress(stack) });
    const environment = await client.beta.environments.create({ name: "default", config: { type: "cloud", networking: { type: "unrestricted" } } } as never);
    const agent = await client.beta.agents.create({ name: "first-agent", model: "azure/gpt-6-luna", system: "Answer briefly." } as never);
    assert.match(agent.id, /^agent_/);
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: environment.id } as never);
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hello from managed agents" }] }] } as never);
    const events = await until(async () => {
      const page = await client.beta.sessions.events.list(session.id, { limit: 1000 } as never);
      return (page.data ?? []) as unknown as Array<Record<string, any>>;
    }, (list) => list.some((e) => e.type === "session.error") || (list.some((e) => e.type === "agent.message") && list.at(-1)?.type === "session.status_idle"), "managed agents session");
    const error = events.find((e) => e.type === "session.error");
    assert.equal(error, undefined, `session.error: ${JSON.stringify(error)}`);
    const reply = events.find((e) => e.type === "agent.message")!;
    assert.match(JSON.stringify(reply.content), /luna ok: .*hello from managed agents/);

    // Claude on platform credit needs credit the starter grant does not give: the session create is refused with the
    // run's own 402, saying what to do (production has the platform Anthropic key, so it is credit, not a missing key),
    // before the session or its agent exists, not on the first message.
    const claude = await client.beta.agents.create({ name: "claude-agent", model: "claude-haiku-5-5", system: "x" } as never);
    const agentsBefore = await v2AgentCount(stack, apiKey);
    const refusal = await client.beta.sessions.create({ agent: claude.id, environment_id: environment.id } as never).then(
      (s) => assert.fail(`session ${JSON.stringify(s)} was created for a model the account cannot pay for`),
      (error: unknown) => error as { status?: number; message?: string },
    );
    assert.equal(refusal.status, 402, String(refusal.message));
    assert.match(String(refusal.message), /insufficient_credits.*add your own provider key \(BYOK\); your starter credit still covers agent time and VM/);
    assert.equal(await v2AgentCount(stack, apiKey), agentsBefore, "a refused session create leaves no agent behind");
    // With its own Anthropic key (BYOK) the account can run Claude: the same session create succeeds (no message is
    // sent, so nothing reaches the key's host).
    const byok = await stack.ingress("/v2/providers/anthropic", {
      method: "PUT", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "sk-ant-onboarding-byok", baseUrl: "https://byok-anthropic.invalid" }),
    });
    assert.ok(byok.status === 200 || byok.status === 201, await byok.clone().text());
    const byokSession = await client.beta.sessions.create({ agent: claude.id, environment_id: environment.id } as never);
    assert.match(byokSession.id, /^sesn_/);
    assert.equal(stack.unexpectedOutbound.length, 0, stack.unexpectedOutbound.join("\n"));
  });

  await t.test("OpenAI Agents: agent, session with input, first answer", async () => {
    const apiKey = await newAccount(stack, "first.openai.user@example.com", "192.0.2.12");
    const client = new OpenAI({ baseURL: `${ORIGIN}/openai/v1`, apiKey, maxRetries: 0, fetch: viaIngress(stack) });
    const agents = client.beta.agents;
    const agent = await agents.create({ model: "azure/gpt-6-luna", name: "first-agent", instructions: "Answer briefly." });
    assert.match(agent.id, /^agent_/);
    const session = await agents.sessions.create({ agent_id: agent.id, environment: { type: "none" }, input: "hello from openai agents" });
    const idle = await until(() => agents.sessions.retrieve(session.id), (s) => s.status === "idle" || s.status === "failed" as never, "openai session");
    assert.equal(idle.status, "idle", JSON.stringify(idle));
    const items: Array<Record<string, any>> = [];
    for await (const item of agents.sessions.items.list(session.id, { order: "asc" })) items.push(item as never);
    const last = items.at(-1)!;
    assert.equal(last.role, "assistant", JSON.stringify(items));
    assert.match(last.content[0].text, /luna ok: .*hello from openai agents/);

    // An OpenAI model on platform credit with only the starter grant: the session create is refused with a 402 and a
    // reason, and leaves no session and no agent behind (with or without a first input).
    const gpt = await agents.create({ model: "gpt-5.5", name: "gpt-agent" });
    const agentsBefore = await v2AgentCount(stack, apiKey);
    const sessionsBefore = (await agents.sessions.list()).data.length;
    for (const input of ["hi", undefined]) {
      const refused = await agents.sessions.create({ agent_id: gpt.id, environment: { type: "none" }, ...(input ? { input } : {}) }).then(
        (s) => assert.fail(`session ${s.id} was created for a model the account cannot pay for`),
        (error: unknown) => error as { status?: number; message?: string },
      );
      assert.equal(refused.status, 402, String(refused.message));
      assert.match(String(refused.message), /Add credits|BYOK/, String(refused.message));
    }
    assert.equal(await v2AgentCount(stack, apiKey), agentsBefore, "a refused session create leaves no agent behind");
    assert.equal((await agents.sessions.list()).data.length, sessionsBefore, "nor a session");
    assert.equal(stack.unexpectedOutbound.length, 0, stack.unexpectedOutbound.join("\n"));
  });
});
