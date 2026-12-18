/**
 * Onboarding (must pass, see AGENTS.md): a brand-new person connects camelRun's Hosted MCP server from Codex,
 * ChatGPT or Claude, the way those clients do it, and makes and runs a first agent.
 *
 * Discovery (RFC 9728 and RFC 8414) on run.camelai.com and agents.camelai.dev, dynamic client registration (RFC 7591)
 * with each client's redirect URI, authorize with PKCE S256 and state, sign-up at the provider (Google or GitHub, faked)
 * for an account that does not exist yet, consent, code for tokens, initialize, tools/list, tools/call (whoami,
 * upsert_agent, send_message, get_run) on the production default model with the new account's starter credit, and a
 * refresh. Then the failures a client meets, each an OAuth error and never a 500, and three authorizations in a row by
 * the same person.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENTS_ORIGIN, approveConsent, callTool, cookieJar, MCP_CLIENTS, mcpPost, ORIGIN, pkce, readMcp,
  signUpWithProvider, startOnboardingStack, tokenRequest, type IdpIdentity, type Stack,
} from "./helpers/onboarding.ts";

/** The tools a first session needs. A client that cannot see these cannot onboard. */
const FIRST_SESSION_TOOLS = [
  "whoami", "list_models", "read_docs", "list_agents", "upsert_agent", "start_agent", "get_agent", "configure_agent",
  "send_message", "create_default_agent", "create_agent", "run_agent", "get_run", "get_history", "abort_agent", "list_skills", "list_definitions",
];

async function register(stack: Stack, client: { client_name: string; redirect_uris: readonly string[] }, origin = ORIGIN) {
  const res = await stack.ingress("/oauth/register", {
    origin,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...client, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  const body = (await res.json()) as Record<string, any>;
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.match(body.client_id, /^mcp_[0-9a-f]+$/);
  assert.deepEqual(body.redirect_uris, client.redirect_uris);
  assert.equal(body.token_endpoint_auth_method, "none");
  return body as { client_id: string; redirect_uris: string[] };
}

function authorizePath(params: Record<string, string>): string {
  return `/oauth/authorize?${new URLSearchParams(params)}`;
}

/** Discovery as an MCP client does it from nothing but the server URL. Returns the AS metadata it would use. */
async function discover(stack: Stack, mcpOrigin: string) {
  const unauth = await stack.ingress("/mcp", {
    origin: mcpOrigin,
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1" } } }),
  });
  assert.equal(unauth.status, 401);
  const challenge = unauth.headers.get("www-authenticate") ?? "";
  assert.match(challenge, /^Bearer /);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  assert.equal(metadataUrl, `${mcpOrigin}/.well-known/oauth-protected-resource/mcp`);
  await unauth.body?.cancel();

  const prmRes = await stack.ingress(new URL(metadataUrl!).pathname, { origin: mcpOrigin });
  assert.equal(prmRes.status, 200);
  assert.match(prmRes.headers.get("content-type") ?? "", /application\/json/);
  const prm = (await prmRes.json()) as Record<string, any>;
  // RFC 9728 §3.3: the resource is the URL the client asked about.
  assert.equal(prm.resource, `${mcpOrigin}/mcp`);
  assert.ok(Array.isArray(prm.authorization_servers) && prm.authorization_servers.length >= 1);
  assert.deepEqual(prm.bearer_methods_supported, ["header"]);
  assert.ok(prm.scopes_supported.includes("agents"));
  // The root document too (clients that do not insert the path).
  const rootPrm = (await (await stack.ingress("/.well-known/oauth-protected-resource", { origin: mcpOrigin })).json()) as Record<string, any>;
  assert.equal(rootPrm.resource, `${mcpOrigin}/mcp`);

  const issuer = prm.authorization_servers[0] as string;
  const asRes = await stack.ingress("/.well-known/oauth-authorization-server", { origin: issuer });
  assert.equal(asRes.status, 200);
  const as = (await asRes.json()) as Record<string, any>;
  // RFC 8414 §3.3: the issuer in the document is the one the client fetched it for.
  assert.equal(as.issuer, issuer);
  for (const endpoint of ["authorization_endpoint", "token_endpoint", "registration_endpoint", "revocation_endpoint"]) {
    assert.ok(String(as[endpoint]).startsWith(`${issuer}/oauth/`), `${endpoint}: ${as[endpoint]}`);
  }
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.ok(as.grant_types_supported.includes("authorization_code") && as.grant_types_supported.includes("refresh_token"));
  assert.ok(as.token_endpoint_auth_methods_supported.includes("none"), "public clients (Codex, Claude Code) register without a secret");
  assert.deepEqual(as.response_types_supported, ["code"]);
  assert.equal(as.authorization_response_iss_parameter_supported, true);
  assert.ok(as.scopes_supported.includes("agents") && as.scopes_supported.includes("mcp"));
  // The metadata on the MCP host itself agrees (older clients look there instead of at authorization_servers).
  const local = (await (await stack.ingress("/.well-known/oauth-authorization-server", { origin: mcpOrigin })).json()) as Record<string, any>;
  assert.equal(local.issuer, mcpOrigin);
  return { as, resource: prm.resource as string, issuer };
}

interface Connected {
  clientId: string;
  redirectUri: string;
  access: string;
  refresh: string;
  scope: string;
}

/**
 * The whole connection for one client: authorize (signing up at the IdP when there is no console session), consent,
 * exchange. `jar` is the browser.
 */
async function connect(stack: Stack, opts: {
  client: { client_name: string; redirect_uris: readonly string[] };
  identity: IdpIdentity;
  jar: ReturnType<typeof cookieJar>;
  issuer?: string;
  mcpOrigin?: string;
  scope?: string;
  ip?: string;
}): Promise<Connected> {
  const issuer = opts.issuer ?? ORIGIN;
  const mcpOrigin = opts.mcpOrigin ?? issuer;
  const registered = await register(stack, opts.client, issuer);
  const redirectUri = registered.redirect_uris[0]!;
  const { verifier, challenge } = pkce();
  const state = `st_${Math.random().toString(36).slice(2)}`;
  const params: Record<string, string> = {
    response_type: "code", client_id: registered.client_id, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", state, resource: `${mcpOrigin}/mcp`,
  };
  if (opts.scope !== undefined) params.scope = opts.scope;
  const path = authorizePath(params);

  // The browser opens the authorize URL. Without a session it lands on sign-in with this request as `next`.
  const first = opts.jar.take(await stack.ingress(path, { origin: issuer, ip: opts.ip, headers: { Cookie: opts.jar.header() } }));
  let consentPath = path;
  if (first.status === 302) {
    const signIn = new URL(first.headers.get("location")!, issuer);
    assert.equal(signIn.pathname, "/console/sign-in");
    const next = signIn.searchParams.get("next")!;
    assert.equal(next, path, "sign-in keeps the exact authorize request");
    // The sign-in page renders (the SPA) and offers Turnstile and both providers.
    const methods = (await (await stack.ingress("/console/auth/methods", { origin: issuer })).json()) as Record<string, any>;
    assert.equal(methods[opts.identity.provider], true);
    assert.equal(methods.signup, true);
    assert.ok(methods.turnstile_site_key);
    const landed = await signUpWithProvider(stack, opts.jar, opts.identity, next, opts.ip);
    assert.equal(landed.url.pathname, "/oauth/authorize", `after sign-up the browser returns to authorize, not ${landed.url.href}`);
    assert.equal(landed.res.status, 200, "the consent page shows");
    await landed.res.body?.cancel();
    consentPath = landed.url.pathname + landed.url.search;
  } else {
    assert.equal(first.status, 200, `authorize with a session shows consent, got ${first.status}`);
    await first.body?.cancel();
  }

  const callback = await approveConsent(stack, opts.jar, consentPath, { origin: issuer });
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get("state"), state, "state comes back unchanged");
  assert.equal(callback.searchParams.get("iss"), issuer, "RFC 9207 iss names the issuer the client used");
  assert.equal(callback.searchParams.get("error"), null, callback.href);
  const code = callback.searchParams.get("code")!;
  assert.match(code, /^arc_/);

  const exchanged = await tokenRequest(stack, {
    grant_type: "authorization_code", client_id: registered.client_id, code, redirect_uri: redirectUri,
    code_verifier: verifier, resource: `${mcpOrigin}/mcp`,
  }, issuer);
  assert.equal(exchanged.status, 200, JSON.stringify(exchanged.body));
  assert.equal(exchanged.body.token_type, "Bearer");
  assert.match(exchanged.body.access_token, /^aro_/);
  assert.match(exchanged.body.refresh_token, /^arr_/);
  assert.ok(exchanged.body.expires_in > 0);
  return { clientId: registered.client_id, redirectUri, access: exchanged.body.access_token, refresh: exchanged.body.refresh_token, scope: exchanged.body.scope };
}

/** initialize, tools/list, and a first agent and run on the default model, as a new account. */
async function firstSession(stack: Stack, token: string, label: string, mcpOrigin = ORIGIN) {
  const init = await mcpPost(stack, token, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: label, version: "1.0.0" } },
  }, { origin: mcpOrigin });
  assert.equal(init.status, 200);
  const sessionId = init.headers.get("mcp-session-id") ?? undefined;
  const initMsg = await readMcp(init);
  assert.equal(initMsg.result?.serverInfo?.name, "camelrun");
  assert.ok(initMsg.result?.capabilities?.tools, "the server offers tools");
  assert.ok(initMsg.result?.capabilities?.resources, "the server offers resources");
  // The instructions open with the first-time path, so an assistant knows what to do after connecting.
  assert.match(String(initMsg.result?.instructions ?? ""), /^First time\?.*create_default_agent.*run_agent.*get_run/s);
  const initialized = await mcpPost(stack, token, { jsonrpc: "2.0", method: "notifications/initialized" }, { origin: mcpOrigin, sessionId });
  assert.ok(initialized.status === 202 || initialized.status === 200, `notifications/initialized: ${initialized.status}`);
  await initialized.body?.cancel();

  const resources = await readMcp(await mcpPost(stack, token, { jsonrpc: "2.0", id: 20, method: "resources/list", params: {} }, { origin: mcpOrigin, sessionId }));
  assert.ok(Array.isArray(resources.result?.resources) && resources.result.resources.length > 0, "resources/list returns docs");
  const prompts = await readMcp(await mcpPost(stack, token, { jsonrpc: "2.0", id: 21, method: "prompts/list", params: {} }, { origin: mcpOrigin, sessionId }));
  assert.ok(Array.isArray(prompts.result?.prompts), "prompts/list succeeds");

  const list = await readMcp(
    await mcpPost(stack, token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, {
      origin: mcpOrigin, sessionId, headers: { "MCP-Protocol-Version": "2026-11-05" },
    }),
  );
  const tools = (list.result?.tools ?? []) as Array<{ name: string; inputSchema?: Record<string, any> }>;
  const names = new Set(tools.map((tool) => tool.name));
  for (const name of FIRST_SESSION_TOOLS) assert.ok(names.has(name), `tools/list for ${label} is missing ${name}: ${[...names].join(", ")}`);
  for (const tool of tools) assert.equal(tool.inputSchema?.type, "object", `${tool.name} has an object input schema`);
  // OAuth consent covers agents and MCP tools, not billing: get_billing is not offered (it could only answer 403).
  assert.ok(!names.has("get_billing"), `tools/list for ${label} offers get_billing to an OAuth session`);
  // A create-only call must not overwrite a key. Upsert and config patches can replace settings.
  const annotations = (name: string) => (tools.find((tool) => tool.name === name) as { annotations?: Record<string, unknown> } | undefined)?.annotations;
  for (const name of ["create_default_agent", "create_agent", "run_agent", "send_message"]) {
    assert.equal(annotations(name)?.destructiveHint, false, `${name} does not replace agent settings`);
  }
  for (const name of ["upsert_agent", "start_agent", "configure_agent", "delete_agent"]) {
    assert.equal(annotations(name)?.destructiveHint, true, `${name} can replace or delete settings`);
  }
  assert.equal(annotations("run_agent")?.openWorldHint, true, "the configured agent can use external tools");

  const me = await callTool(stack, token, "whoami", {}, { origin: mcpOrigin });
  assert.match(me.tenantId, /^tnt_/);
  assert.equal(me.defaultModel, "azure/gpt-6-luna");
  assert.equal(me.agentCount, 0, "whoami counts the agents");
  assert.match(String(me.next_step), /create_default_agent.*run_agent/, "with no agents, whoami says what to do next");
  const before = await callTool(stack, token, "list_agents", {}, { origin: mcpOrigin });
  assert.deepEqual(before.agents, [], "a brand-new account has no agents");
  assert.equal(before.total, 0);
  assert.equal(before.next_step, me.next_step, "list_agents gives the same guidance as whoami");
  const blankFilters = await callTool(stack, token, "list_agents", { prefix: "  ", definitionId: "\t" }, { origin: mcpOrigin });
  assert.equal(blankFilters.next_step, me.next_step, "blank filters are treated as unfiltered");
  for (const filter of [{ prefix: "missing" }, { definitionId: "missing" }]) {
    const filtered = await callTool(stack, token, "list_agents", filter, { origin: mcpOrigin });
    assert.deepEqual(filtered.agents, []);
    assert.equal(filtered.total, 0);
    assert.ok(!Object.hasOwn(filtered, "next_step"), "filtered lists omit first-agent guidance");
  }

  // The first agent: what an assistant does when told "make me an agent". No model: the account default.
  const key = `${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-first`;
  const opts = { origin: mcpOrigin };
  const isStore = /chatgpt/i.test(label);
  const instructions = "You are a helpful first agent.";
  const callsBeforeCreate = stack.luna.calls;
  const created = isStore
    ? await callTool(stack, token, "create_default_agent", { key }, opts)
    : await callTool(stack, token, "upsert_agent", { key, instructions }, opts);
  assert.ok(created.id || created.agentId || created.key, JSON.stringify(created));
  if (isStore) {
    const schema = tools.find((tool) => tool.name === "create_default_agent")!.inputSchema!;
    assert.deepEqual(Object.keys(schema.properties), ["key"]);
    assert.deepEqual(schema.required, ["key"]);
    assert.equal(schema.additionalProperties, false);
    assert.equal(annotations("create_default_agent")?.openWorldHint, false);
    assert.deepEqual(Object.keys(created).sort(), ["id", "key"]);
    assert.equal(created.key, key);
    assert.equal(stack.luna.calls, callsBeforeCreate, "creation does not run a model");
    await assert.rejects(callTool(stack, token, "create_default_agent", { key }, opts), /412.*agent_exists/);
    await assert.rejects(callTool(stack, token, "create_default_agent", { key: key + "-extra", message: "Do not run" }, opts));
    await assert.rejects(callTool(stack, token, "create_agent", { key, systemPrompt: "Unexpected overwrite" }, opts), /412.*agent_exists/);
    const oneTimeAt = "2035-02-13T12:00:00-06:00";
    const oneTime = await callTool(stack, token, "add_schedule", {
      agent: key, text: "Reply with SCHEDULE-QA and use no tools.", at: oneTimeAt, enabled: false,
    }, opts);
    assert.ok(oneTime.id);
    assert.equal(oneTime.nextDueAt, Date.parse(oneTimeAt));
    assert.equal(oneTime.intervalSeconds, null);
    assert.equal(oneTime.cronExpr, null);
    await assert.rejects(callTool(stack, token, "add_schedule", {
      agent: key, text: "Do not run", at: oneTimeAt, everySeconds: 3600,
    }, opts), /400.*cannot be combined/);
    await assert.rejects(callTool(stack, token, "add_schedule", {
      agent: key, text: "Do not run", at: "2035-02-13T12:00:00",
    }, opts), /400.*explicit timezone offset/);
    const schedules = await callTool(stack, token, "list_schedules", { agent: key }, opts);
    assert.deepEqual(schedules.schedules.map((schedule: { id: string }) => schedule.id), [oneTime.id]);
    await callTool(stack, token, "delete_schedule", { agent: key, scheduleId: oneTime.id }, opts);
    assert.equal(stack.luna.calls, callsBeforeCreate, "schedule setup does not run a model");
    const unchanged = await callTool(stack, token, "get_agent", { agent: key }, opts);
    assert.equal(unchanged.id, created.id);
    assert.notEqual(unchanged.instructions, "Unexpected overwrite");
    const legacyInstructions = "Start every reply with QA verified.";
    const configSchema = tools.find((tool) => tool.name === "configure_agent")!.inputSchema!;
    assert.equal(configSchema.properties.systemPrompt.type, "string");
    await callTool(stack, token, "configure_agent", { agent: key, systemPrompt: legacyInstructions }, opts);
    await assert.rejects(callTool(stack, token, "configure_agent", {
      agent: key, systemPrompt: "A conflicting legacy value", instructions: "A conflicting new value",
    }, opts), /400.*when they differ/);
    await assert.rejects(callTool(stack, token, "configure_agent", {
      agent: key, systemPromptAppend: "This must not overwrite the original text",
    }, opts), /400.*not supported in v2/);
    const configured = await callTool(stack, token, "get_agent", { agent: key }, opts);
    assert.equal(configured.id, created.id);
    assert.equal(configured.instructions, legacyInstructions);
    assert.equal(configured.model, unchanged.model);
    assert.deepEqual(configured.builtins, unchanged.builtins);
    assert.equal(stack.luna.calls, callsBeforeCreate, "saving instructions does not run a model");
    await assert.rejects(callTool(stack, token, "run_agent", { agent: key, message: "Do not run", allowDisconnected: true }, opts), /400.*allowDisconnected/);
  }
  const lunaBefore = stack.luna.calls;
  const requestId = `onboarding-${key}`;
  const ran = isStore
    ? await callTool(stack, token, "run_agent", { agent: key, message: `hello from ${label}`, requestId, wait: 50 }, opts)
    : await callTool(stack, token, "send_message", { agent: key, message: `hello from ${label}`, wait: true }, opts);
  assert.equal(ran.status, "completed", JSON.stringify(ran));
  assert.match(ran.text, new RegExp(`luna ok: .*hello from ${label}`));
  assert.ok(stack.luna.calls > lunaBefore, "the run called the default model");
  const run = await callTool(stack, token, "get_run", { agent: key, runId: ran.runId }, { origin: mcpOrigin });
  assert.equal(run.status, "completed", JSON.stringify(run));
  if (isStore) {
    const legacyLookup = await callTool(stack, token, "get_run", { agent: key, requestId, wait: 50 }, opts);
    assert.equal(legacyLookup.runId, ran.runId);
  }
  const after = await callTool(stack, token, "list_agents", {}, { origin: mcpOrigin });
  assert.deepEqual(after.agents.map((a: { key: string }) => a.key), [key]);
  assert.ok(!Object.hasOwn(after, "next_step"), "list_agents omits guidance once an agent exists");
  const meAfter = await callTool(stack, token, "whoami", {}, { origin: mcpOrigin });
  assert.equal(meAfter.agentCount, 1);
  assert.equal(meAfter.next_step, undefined, "no next_step once the account has an agent");

  // The one-call path: start_agent creates an agent on the default model and returns its first reply.
  const quickKey = `${key}-quick`;
  const started = await callTool(stack, token, "start_agent", { key: quickKey, message: `quick hello from ${label}` }, { origin: mcpOrigin });
  assert.equal(started.agent.key, quickKey, JSON.stringify(started));
  assert.equal(started.agent.created, true);
  assert.equal(started.run.status, "completed", JSON.stringify(started));
  assert.match(started.run.text, new RegExp(`luna ok: .*quick hello from ${label}`));
  return { tenantId: me.tenantId as string, agentKey: key };
}

async function accountDetail(stack: Stack, tenantId: string) {
  const res = await stack.admin(`/v2/admin/ops/account?tenant=${encodeURIComponent(tenantId)}&days=1`);
  assert.equal(res.status, 200);
  return (await res.json()) as { account: Record<string, any> };
}

test("onboarding: Hosted MCP OAuth for brand-new users (Codex, ChatGPT, Claude) through a first agent run", { timeout: 300_000 }, async (t) => {
  const stack = await startOnboardingStack(t);

  await t.test("discovery is RFC-compliant on run.camelai.com and agents.camelai.dev", async () => {
    for (const origin of [ORIGIN, AGENTS_ORIGIN]) await discover(stack, origin);
    // Lookups clients make that are not ours answer 404 JSON, not a page or a 500, so the client falls back.
    for (const path of ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server/mcp"]) {
      const res = await stack.ingress(path);
      assert.ok(res.status === 404 || res.status === 200, `${path}: ${res.status}`);
      if (res.status === 200) {
        const doc = (await res.json()) as Record<string, any>;
        assert.equal(doc.issuer, ORIGIN, `${path} must describe the same issuer`);
      } else {
        assert.match(res.headers.get("content-type") ?? "", /json/, `${path} is JSON`);
        await res.body?.cancel();
      }
    }
  });

  const cases = [
    { label: "Codex", client: MCP_CLIENTS.codex, identity: { provider: "google", id: "g-codex-1", email: "new.codex.user@gmail.com" }, ip: "198.51.100.21" },
    { label: "ChatGPT", client: MCP_CLIENTS.chatgpt, identity: { provider: "google", id: "g-chatgpt-1", email: "new.chatgpt.user@gmail.com" }, scope: "agents mcp", ip: "198.51.100.22" },
    { label: "Claude", client: MCP_CLIENTS.claude, identity: { provider: "github", id: "71001", email: "new.claude.user@example.org" }, scope: "agents", ip: "198.51.100.23" },
  ] as const;
  for (const c of cases) {
    await t.test(`${c.label}: sign-up during authorize, consent, tokens, tools, first agent and run, refresh`, async () => {
      const jar = cookieJar();
      const conn = await connect(stack, { client: c.client, identity: c.identity, jar, scope: "scope" in c ? c.scope : undefined, ip: c.ip });
      const scopes = conn.scope.split(" ");
      assert.ok(scopes.includes("agents"), `granted scope ${conn.scope}`);
      const { tenantId } = await firstSession(stack, conn.access, c.label);

      // The new account: self-serve, starter credit spent on Luna, not suspended, abuse only logged.
      const detail = await accountDetail(stack, tenantId);
      assert.equal(detail.account.abuse?.suspended ?? false, false, JSON.stringify(detail.account.abuse));
      // Ops sees what pays for this account: its starter credit, not "$0.00, refused".
      const funding = detail.account.funding as Record<string, any>;
      assert.ok(funding, "the account report has funding");
      assert.ok(funding.starterCreditUsd > 0, `starter credit left after the first runs: ${JSON.stringify(funding)}`);
      assert.match(funding.funding, /^starter credit \$\d+\.\d\d \(default model azure\/gpt-6-luna only\)/);
      assert.equal(funding.status, "ok", JSON.stringify(funding.reasons));
      assert.equal(stack.unexpectedOutbound.length, 0, stack.unexpectedOutbound.join("\n"));

      // Refresh rotates both tokens, and the new access token works.
      const refreshed = await tokenRequest(stack, { grant_type: "refresh_token", client_id: conn.clientId, refresh_token: conn.refresh, resource: `${ORIGIN}/mcp` });
      assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
      assert.notEqual(refreshed.body.access_token, conn.access);
      assert.notEqual(refreshed.body.refresh_token, conn.refresh);
      const again = await callTool(stack, refreshed.body.access_token, "whoami", {});
      assert.equal(again.tenantId, tenantId);
      // A client that retries the refresh within the grace window (a lost response) is not logged out.
      const retried = await tokenRequest(stack, { grant_type: "refresh_token", client_id: conn.clientId, refresh_token: conn.refresh });
      assert.equal(retried.status, 200, `refresh retry inside the grace window: ${JSON.stringify(retried.body)}`);
    });
  }

  await t.test("Codex on agents.camelai.dev: follows the protected-resource metadata to the issuer it names", async () => {
    const { issuer, resource } = await discover(stack, AGENTS_ORIGIN);
    const jar = cookieJar();
    const conn = await connect(stack, {
      client: MCP_CLIENTS.claudeCode, jar, issuer, mcpOrigin: AGENTS_ORIGIN,
      identity: { provider: "google", id: "g-agents-host-1", email: "agents.host.user@gmail.com" }, ip: "198.51.100.24",
    });
    assert.equal(resource, `${AGENTS_ORIGIN}/mcp`);
    await firstSession(stack, conn.access, "AgentsHost", AGENTS_ORIGIN);
  });

  await t.test("errors a client meets are OAuth errors, never a 500", async () => {
    const jar = cookieJar();
    const conn = await connect(stack, {
      client: MCP_CLIENTS.codex, jar, identity: { provider: "google", id: "g-negative-1", email: "negative.cases@gmail.com" }, ip: "198.51.100.25",
    });
    const { verifier, challenge } = pkce();
    const good = {
      response_type: "code", client_id: conn.clientId, redirect_uri: conn.redirectUri,
      code_challenge: challenge, code_challenge_method: "S256", state: "neg-state", resource: `${ORIGIN}/mcp`,
    };
    const withSession = (path: string) => stack.ingress(path, { headers: { Cookie: jar.header() } });

    // Registration: a redirect URI no client may use.
    for (const bad of [["http://evil.example/cb"], ["https://chatgpt.com/cb#frag"], [], "not-a-list"]) {
      const res = await stack.ingress("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "x", redirect_uris: bad }) });
      assert.equal(res.status, 400, `register ${JSON.stringify(bad)}`);
      assert.equal(((await res.json()) as { error: string }).error, "invalid_redirect_uri");
    }
    const notJson = await stack.ingress("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    assert.equal(notJson.status, 400);
    assert.equal(((await notJson.json()) as { error: string }).error, "invalid_client_metadata");

    // Authorize: a redirect URI the client did not register is shown to the user, never redirected to.
    for (const redirect of ["https://evil.example/callback", "http://127.0.0.1:51234/other", `${conn.redirectUri}/../x`]) {
      const res = await withSession(authorizePath({ ...good, redirect_uri: redirect }));
      assert.equal(res.status, 400, `wrong redirect ${redirect}`);
      assert.equal(res.headers.get("location"), null);
      assert.match(await res.text(), /redirect URI is not one this application registered/);
    }
    const unknownClient = await withSession(authorizePath({ ...good, client_id: "mcp_00000000000000000000000000000000" }));
    assert.equal(unknownClient.status, 400);
    assert.match(await unknownClient.text(), /not registered here/);

    // Authorize: errors the client must handle come back on its redirect URI with its state.
    const redirected = async (params: Record<string, string>, error: string) => {
      const res = await withSession(authorizePath(params));
      assert.equal(res.status, 302, JSON.stringify(params));
      const back = new URL(res.headers.get("location")!);
      assert.equal(back.origin + back.pathname, conn.redirectUri);
      assert.equal(back.searchParams.get("error"), error);
      assert.equal(back.searchParams.get("state"), params.state);
      assert.ok(back.searchParams.get("error_description"));
    };
    const { code_challenge: _c, code_challenge_method: _m, ...noPkce } = good;
    await redirected(noPkce, "invalid_request");
    await redirected({ ...good, code_challenge_method: "plain" }, "invalid_request");
    await redirected({ ...good, response_type: "token" }, "unsupported_response_type");
    await redirected({ ...good, resource: "https://evil.example/mcp" }, "invalid_target");
    // Denying consent is access_denied with the state.
    const denied = await approveConsent(stack, jar, authorizePath(good), { decision: "deny" });
    assert.equal(denied.searchParams.get("error"), "access_denied");
    assert.equal(denied.searchParams.get("state"), "neg-state");

    // A scope that is missing or unknown is the default "agents" scope, which runs every first-session tool.
    for (const scope of [undefined, "", "openid profile", "bogus"]) {
      const params: Record<string, string> = { ...good };
      if (scope !== undefined) params.scope = scope;
      const back = await approveConsent(stack, jar, authorizePath(params));
      const exchanged = await tokenRequest(stack, { grant_type: "authorization_code", client_id: conn.clientId, code: back.searchParams.get("code")!, redirect_uri: conn.redirectUri, code_verifier: verifier });
      assert.equal(exchanged.status, 200, `scope ${scope}: ${JSON.stringify(exchanged.body)}`);
      assert.equal(exchanged.body.scope, "agents");
      assert.ok((await callTool(stack, exchanged.body.access_token, "list_agents", {})).agents);
    }
    // A key without the MCP scopes is refused with 403 and a reason, not a 500.
    const keyHolder = await stack.admin("/v2/tenants", { method: "POST", body: { name: "scoped-key-holder" } });
    const keyHolderBody = (await keyHolder.json()) as { apiKey: string };
    const minted = await stack.api(keyHolderBody.apiKey, "/v2/tokens", { body: { name: "read-only", scopes: ["tenant:read"] } });
    assert.equal(minted.status, 201, await minted.clone().text());
    const narrow = ((await minted.json()) as { token: string }).token;
    const refused = await mcpPost(stack, narrow, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } });
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /scope/i);

    // Token endpoint: each misuse of a code is invalid_grant (400 JSON), never a 500.
    const issue = async () => {
      const back = await approveConsent(stack, jar, authorizePath(good));
      return back.searchParams.get("code")!;
    };
    const exchange = (code: string, extra: Record<string, string> = {}) => tokenRequest(stack, {
      grant_type: "authorization_code", client_id: conn.clientId, code, redirect_uri: conn.redirectUri, code_verifier: verifier, ...extra,
    });
    const expectGrantError = (r: { status: number; body: Record<string, any> }, why: string, error = "invalid_grant") => {
      assert.equal(r.status, 400, `${why}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, error, why);
      assert.ok(r.body.error_description, why);
    };
    expectGrantError(await exchange(await issue(), { redirect_uri: "http://127.0.0.1:51234/elsewhere" }), "wrong redirect_uri at the token endpoint");
    expectGrantError(await exchange(await issue(), { code_verifier: pkce().verifier }), "wrong code_verifier");
    const used = await issue();
    assert.equal((await exchange(used)).status, 200);
    expectGrantError(await exchange(used), "reused code");
    const expiring = await issue();
    const aged = await stack.admin(`/_onboarding/expire-oauth-code?code=${encodeURIComponent(expiring)}`);
    assert.equal(aged.status, 200, "test hook aged the code");
    expectGrantError(await exchange(expiring), "expired code");
    expectGrantError(await exchange("arc_not_a_real_code"), "unknown code");
    expectGrantError(await exchange("garbage"), "malformed code");
    const other = await register(stack, MCP_CLIENTS.chatgpt);
    expectGrantError(await tokenRequest(stack, { grant_type: "authorization_code", client_id: other.client_id, code: await issue(), redirect_uri: conn.redirectUri, code_verifier: verifier }), "code of another client");
    const unknown = await tokenRequest(stack, { grant_type: "authorization_code", client_id: "mcp_ffffffffffffffffffffffffffffffff", code: await issue(), code_verifier: verifier });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, "invalid_client");
    expectGrantError(await tokenRequest(stack, { grant_type: "password", client_id: conn.clientId }), "unsupported grant", "unsupported_grant_type");
    expectGrantError(await tokenRequest(stack, { grant_type: "refresh_token", client_id: conn.clientId, refresh_token: "arr_unknown" }), "unknown refresh token");

    // A dead or wrong token on /mcp is 401 with a challenge that starts discovery again.
    for (const token of ["aro_not_a_token", "cr_live_tnt_x.y", conn.refresh]) {
      const res = await mcpPost(stack, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
      assert.equal(res.status, 401, token.slice(0, 4));
      assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata="https:\/\/run\.camelai\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
      await res.body?.cancel();
    }
  });

  await t.test("stale sign-in state: an old provider callback sends the person back to sign-in with the request kept", async () => {
    const jar = cookieJar();
    const registered = await register(stack, MCP_CLIENTS.chatgpt);
    const { challenge } = pkce();
    const path = authorizePath({
      response_type: "code", client_id: registered.client_id, redirect_uri: registered.redirect_uris[0]!,
      code_challenge: challenge, code_challenge_method: "S256", state: "stale-1", resource: `${ORIGIN}/mcp`,
    });
    const identity = { provider: "google", id: "g-stale-1", email: "stale.state@gmail.com" } as const;
    stack.idp.signInAs(identity);
    // Attempt 1 starts and reaches Google, but its callback arrives after attempt 2 started (two tabs, a double click).
    const start1 = jar.take(await stack.ingress(`/console/auth/google?next=${encodeURIComponent(path)}`, { ip: "198.51.100.26" }));
    const idp1 = await fetch(start1.headers.get("location")!, { redirect: "manual" });
    const callback1 = new URL(idp1.headers.get("location")!);
    const start2 = jar.take(await stack.ingress(`/console/auth/google?next=${encodeURIComponent(path)}`, { ip: "198.51.100.26", headers: { Cookie: jar.header() } }));
    const stale = jar.take(await stack.ingress(callback1.pathname + callback1.search, { ip: "198.51.100.26", headers: { Cookie: jar.header() } }));
    assert.equal(stale.status, 302);
    const back = new URL(stale.headers.get("location")!, ORIGIN);
    assert.equal(back.pathname, "/console/sign-in");
    assert.match(back.searchParams.get("error") ?? "", /try again/i);
    assert.equal(back.searchParams.get("next"), path, "the authorize request survives a stale callback");
    assert.equal(jar.get("cr_console"), undefined, "a stale callback signs nobody in");
    // The person tries again and gets through.
    const retry = await signUpWithProvider(stack, jar, identity, back.searchParams.get("next")!, "198.51.100.26");
    assert.equal(retry.url.pathname, "/oauth/authorize");
    assert.equal(retry.res.status, 200);
    await retry.res.body?.cancel();
    void start2;
  });

  await t.test("the same person authorizing three times in a row has one account and three working connections", async () => {
    const identity = { provider: "google", id: "g-retry-1", email: "retry.three.times@gmail.com" } as const;
    const tenants = new Set<string>();
    const tokens: string[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      // A fresh browser each time (the 78-second retries in production came from new windows), same Google account.
      const jar = cookieJar();
      const conn = await connect(stack, { client: MCP_CLIENTS.chatgpt, identity, jar, ip: "198.51.100.27" });
      const me = await callTool(stack, conn.access, "whoami", {});
      tenants.add(me.tenantId);
      tokens.push(conn.access);
      if (attempt === 1) await firstSession(stack, conn.access, "Retry");
    }
    assert.equal(tenants.size, 1, `one tenant for one person, got ${[...tenants].join(", ")}`);
    for (const token of tokens) {
      const agents = await callTool(stack, token, "list_agents", {});
      assert.equal(agents.agents.length, 2, "every connection sees the same first agents (upsert_agent's and start_agent's)");
    }
    const [tenantId] = [...tenants];
    const listed = (await (await stack.admin("/v2/admin/ops/tenants?source=live")).json()) as { tenants: Array<{ tenantId: string; email: string | null }> };
    const mine = listed.tenants.filter((row) => row.email === identity.email);
    assert.deepEqual(mine.map((row) => row.tenantId), [tenantId], "no duplicate account for the email");
    const detail = await accountDetail(stack, tenantId!);
    assert.equal(detail.account.abuse?.suspended ?? false, false, "retries do not lock or suspend the account");
    // Signing in to the console afterwards lands in the same account.
    const consoleJar = cookieJar();
    const signedIn = await signUpWithProvider(stack, consoleJar, identity, undefined, "198.51.100.27");
    assert.equal(signedIn.url.pathname, "/console/");
    const me = await stack.ingress("/console/v2/me", { headers: { Cookie: consoleJar.header() } });
    assert.equal(me.status, 200);
    assert.equal(((await me.json()) as { tenantId?: string; id?: string }).tenantId ?? null, tenantId);
  });
});
