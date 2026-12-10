/**
 * Hosted MCP account, usage, provider, credential-metadata, team-read, token-metadata, and v1-migration tools
 * (`hosted-mcp-account.ts`):
 * - Unit tests for `boundAccountReply` (head-key ordering, <= 40 KB valid JSON bounding, cursor repair) and team audit
 *   actor helpers (`teamActorId`, `formatTeamAuditActor`).
 * - End-to-end tests over the real Worker, TenantDO, and OAuth AS (`AgentCoreWorld`) covering every `account_read`
 *   and `account_settings_write` action, `confirm: true` enforcement, secret redaction guarantees, cursor pagination,
 *   bounded replies, and full scope + OAuth denial matrix.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it, test } from "node:test";
import { assertAccountActionScope, boundAccountReply } from "../worker/src/hosted-mcp-account.ts";
import { formatTeamAuditActor } from "../worker/src/teams.ts";
import { teamActorId, teamAuditActor } from "../worker/src/team-service.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../worker/src/tenant/shared.ts";
import type { TenantDO } from "../worker/src/tenant-do.ts";
import { ADMIN_SECRET, AgentCoreWorld, createTenant } from "./helpers/agentcore-harness.ts";

describe("hosted-mcp-account helpers", () => {
  it("boundAccountReply puts metadata/pagination keys first and stays valid JSON under maxBytes", () => {
    const bigItems = Array.from({ length: 80 }, (_, i) => ({
      id: `item_${i}`,
      payload: "x".repeat(400),
    }));
    const bounded = boundAccountReply(
      {
        providers: bigItems,
        action: "list_providers",
        total: 80,
        limit: 80,
        nextCursor: "80",
        extraNote: "y".repeat(2_000),
      },
      "GET /v2/providers",
      { maxBytes: 4_000, offsetArrayKey: "providers", offset: 10 },
    );

    const encoded = JSON.stringify(bounded);
    assert.ok(Buffer.byteLength(encoded, "utf8") <= 4_000, `got ${Buffer.byteLength(encoded, "utf8")} bytes`);
    assert.deepEqual(JSON.parse(encoded), bounded);
    const keys = Object.keys(bounded);
    assert.ok(keys.indexOf("action") < keys.indexOf("providers"));
    assert.ok(keys.indexOf("total") < keys.indexOf("providers"));
    assert.ok(keys.indexOf("nextCursor") < keys.indexOf("providers"));
    assert.ok(keys.indexOf("truncated") < keys.indexOf("providers"));
    const keptCount = (bounded.providers as unknown[]).length;
    assert.ok(keptCount > 0 && keptCount < 80);
    assert.equal(bounded.nextCursor, String(10 + keptCount), "offset nextCursor advances only by kept items");
    assert.match(String((bounded.truncated as Record<string, string>).providers), /GET \/v2\/providers/);
  });

  it("boundAccountReply clears opaque nextCursor on trimmed credentials/events and handles single oversized element", () => {
    const singleHuge = boundAccountReply(
      {
        action: "list_credentials",
        limit: 50,
        nextCursor: "100:crd_next",
        credentials: [{ key: "huge", note: "z".repeat(5_000) }],
      },
      "GET /v2/credentials",
      { maxBytes: 500 },
    );
    assert.ok(Buffer.byteLength(JSON.stringify(singleHuge), "utf8") <= 500);
    assert.equal(singleHuge.nextCursor, undefined);
    assert.deepEqual(singleHuge.credentials, []);
    assert.match(String((singleHuge.truncated as Record<string, string>).credentials), /GET \/v2\/credentials/);
  });

  it("teamActorId, teamAuditActor, and assertAccountActionScope enforce attribution and OAuth denial", () => {
    assert.equal(teamActorId({ kind: "tenant", keyId: "key_1", accountId: "usr_a", createdByAccountId: "usr_b" }), "usr_a");
    assert.equal(teamActorId({ kind: "tenant", keyId: "key_1", createdByAccountId: "usr_b" }), "usr_b");
    assert.equal(teamActorId({ kind: "tenant", keyId: "key_1" }), "key:key_1");
    assert.equal(teamAuditActor({ kind: "tenant", keyId: "key_1", accountId: "usr_a", createdByAccountId: "usr_b" }), "account:usr_a");
    assert.equal(teamAuditActor({ kind: "tenant", keyId: "key_1", createdByAccountId: "usr_b" }), "key:key_1 (createdBy:usr_b)");
    assert.equal(teamAuditActor({ kind: "tenant", keyId: "key_1" }), "key:key_1");
    assert.equal(formatTeamAuditActor("usr_a"), "account:usr_a");
    assert.equal(formatTeamAuditActor("account:usr_a"), "account:usr_a");
    assert.equal(formatTeamAuditActor("key:key_1 (createdBy:usr_b)"), "key:key_1 (createdBy:usr_b)");
    assert.equal(formatTeamAuditActor("key:key_1"), "key:key_1");
    assert.equal(formatTeamAuditActor("admin"), "admin");

    for (const scope of ["tenant:read", "*", "billing:read", "team:read", "tokens:read"] as const) {
      assert.throws(
        () => assertAccountActionScope({ kind: "oauth", tenantId: "tnt_1", keyId: "grant_1", scopes: ["agents", "mcp"] }, scope),
        /OAuth tokens cannot access this endpoint/,
      );
    }
  });
});

test("account_read and account_settings_write cover every action, scope, OAuth rule, and bounded reply end-to-end", { timeout: 120_000 }, async (t) => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const h = await world.start({
    TEAMS_ENABLED: "true",
    STRIPE_AUTO_TOP_UP: "on",
    ALLOW_MOCK_MODELS: "1",
    PUBLIC_HOSTNAMES: "primary.example",
    EMAIL_OUTBOX: "memory",
  });

  const { tenantId, apiKey } = await createTenant(h, "MCP Account Team");
  const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
  const stub = (id: string) => ns.get(ns.idFromName(id)) as unknown as TenantDO;
  const tenant = stub(tenantId);
  const dir = stub(CONSOLE_ACCOUNTS_DO_NAME);

  const founderId = "usr_mcp_founder";
  const memberId = "usr_mcp_member";
  await dir.saveConsoleAccount({
    accountId: founderId,
    tenantId,
    name: "Founder",
    email: "founder@example.org",
    identityKeys: ["google:mcp-founder"],
    verifiedEmails: ["founder@example.org"],
  });
  await dir.saveConsoleAccount({
    accountId: memberId,
    tenantId: "",
    name: "Member",
    email: "member@example.org",
    identityKeys: ["github:mcp-member"],
    verifiedEmails: ["member@example.org"],
  });
  const founderApply = await tenant.applyMember((await dir.getMembership(tenantId, founderId))!);
  const founderConsoleKey = founderApply.apiKey!;
  const memberSync = await dir.changeMembershipWithOAuthCutoffs({
    tenantId,
    accountId: memberId,
    action: "add",
    role: "member",
    invitedBy: founderId,
    inviteId: "tinv_seed",
  });
  const memberKey = (await tenant.applyMember(memberSync)).apiKey!;

  let rpcId = 1;
  const postMcp = async (bearer: string, method: string, params: Record<string, unknown> = {}) => {
    const res = await h.fetch("/v2/mcp", {
      method: "POST",
      bearer,
      headers: { accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    });
    const text = await res.text();
    const line = res.headers.get("content-type")?.includes("text/event-stream")
      ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).find((l) => l.includes('"result"') || l.includes('"error"')) ?? "{}"
      : text;
    return { status: res.status, body: text ? JSON.parse(line) : {} };
  };

  const callTool = async (bearer: string, name: string, args: Record<string, unknown>) => {
    const { status, body } = await postMcp(bearer, "tools/call", { name, arguments: args });
    assert.equal(status, 200, `${name} HTTP ${status}: ${JSON.stringify(body)}`);
    const result = body.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    const raw = result?.content?.[0]?.text ?? JSON.stringify(body.error ?? body);
    let parsed: Record<string, any> = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      // error responses are plain text
    }
    return { isError: Boolean(result?.isError || body.error), raw, json: parsed };
  };

  // 1. tools/list checks
  const listRes = await postMcp(apiKey, "tools/list", {});
  assert.equal(listRes.status, 200);
  const tools = (listRes.body.result?.tools ?? []) as Array<{ name: string; annotations?: Record<string, unknown> }>;
  const accRead = tools.find((tl) => tl.name === "account_read");
  const accWrite = tools.find((tl) => tl.name === "account_settings_write");
  assert.ok(accRead, "account_read present in tools/list");
  assert.ok(accWrite, "account_settings_write present in tools/list");
  assert.equal(accRead.annotations?.readOnlyHint, true);
  assert.equal(accRead.annotations?.destructiveHint, false);
  assert.equal(accWrite.annotations?.readOnlyHint, false);
  assert.equal(accWrite.annotations?.destructiveHint, false);

  // 2. Seed providers, credentials, agents, usage, tokens, invites, v1 migration notice
  const OPENAI_SECRET = "sk-test-secret-openai-999";
  const SCOPED_SECRET = "sk-test-secret-scoped-888";
  const CRED_SECRET = "cred-secret-value-xyz123";
  assert.equal((await h.fetch("/v2/providers/openai", {
    method: "PUT",
    bearer: apiKey,
    body: JSON.stringify({ apiKey: OPENAI_SECRET }),
  })).status, 200);
  assert.equal((await h.fetch("/v2/key-scopes/prod/providers/anthropic", {
    method: "PUT",
    bearer: apiKey,
    body: JSON.stringify({ apiKey: SCOPED_SECRET, baseUrl: "https://api.anthropic.com" }),
  })).status, 200);

  for (const keyName of ["cred-alpha", "cred-beta", "cred-gamma"]) {
    const putCred = await h.fetch(`/v2/credentials/${keyName}`, {
      method: "PUT",
      bearer: apiKey,
      body: JSON.stringify({
        value: CRED_SECRET,
        envName: `ENV_${keyName.replace("-", "_").toUpperCase()}`,
        allowedHosts: ["api.example.com"],
        description: `Credential ${keyName}`,
      }),
    });
    assert.equal(putCred.status, 201);
  }
  assert.equal((await h.fetch("/v2/credentials/cred-alpha", {
    method: "PUT",
    bearer: apiKey,
    body: JSON.stringify({ description: "Updated credential alpha" }),
  })).status, 200);

  const agent1Res = await h.fetch("/v2/agents/usage-one", {
    method: "PUT",
    bearer: apiKey,
    body: JSON.stringify({ model: "mock/default", instructions: "one" }),
  });
  const agent2Res = await h.fetch("/v2/agents/usage-two", {
    method: "PUT",
    bearer: apiKey,
    body: JSON.stringify({ model: "mock/default", instructions: "two" }),
  });
  const agent1 = await agent1Res.json<{ id: string }>();
  const agent2 = await agent2Res.json<{ id: string }>();
  await tenant.settleUsage({
    agentId: agent1.id, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0,
    vmMs: 20, agentMs: 40, refId: "u-1", model: "openai/gpt-4o-mini", costUsd: 0.30,
  });
  await tenant.settleUsage({
    agentId: agent2.id, inputTokens: 40, outputTokens: 20, cacheReadTokens: 0,
    vmMs: 10, agentMs: 15, refId: "u-2", model: "mock/default", costUsd: 0.10,
  });

  const extraTokens: string[] = [];
  for (const name of ["tok-one", "tok-two", "tok-three"]) {
    const res = await h.fetch("/v2/tokens", {
      method: "POST",
      bearer: founderConsoleKey,
      body: JSON.stringify({ name, scopes: ["agent:read"] }),
    });
    assert.equal(res.status, 201);
    extraTokens.push((await res.json<{ token: string }>()).token);
  }

  const invRes = await h.fetch("/v2/team/invites", {
    method: "POST",
    bearer: founderConsoleKey,
    body: JSON.stringify({ emails: ["invited-mcp@example.org"], role: "member" }),
  });
  assert.equal(invRes.status, 200);
  const invUrl = (await invRes.json<{ invites: Array<{ url?: string }> }>()).invites[0]!.url!;
  assert.ok(invUrl);

  await tenant.recordV1MigrationNotice({
    v1Tenant: "v1_old",
    at: Date.now(),
    creditUsd: 1.5,
    definitions: 1,
    agents: 2,
    schedules: 0,
    channels: 0,
    modelsToChoose: [],
    secretsToReenter: [],
    providerKeys: ["openai"],
  });

  // 3. Test every account_read action + REST parity + secret safety
  const settingsRest = await (await h.fetch("/v2/settings", { bearer: apiKey })).json<Record<string, unknown>>();
  const settingsMcp = await callTool(apiKey, "account_read", { action: "get_settings" });
  assert.equal(settingsMcp.isError, false);
  assert.deepEqual(settingsMcp.json, { action: "get_settings", ...settingsRest });

  // get_usage: daily, agent filter, by=agent paginated, mutual exclusion error
  const usageDaily = await callTool(apiKey, "account_read", { action: "get_usage", days: 7, limit: 1 });
  assert.equal(usageDaily.isError, false);
  assert.equal(usageDaily.json.total, 2);
  assert.equal(usageDaily.json.days.length, 1);
  assert.equal(usageDaily.json.nextCursor, "1");
  const usageDailyP2 = await callTool(apiKey, "account_read", { action: "get_usage", days: 7, limit: 1, cursor: usageDaily.json.nextCursor });
  assert.equal(usageDailyP2.json.days.length, 1);
  assert.equal(usageDailyP2.json.nextCursor, undefined);

  const usageAgent = await callTool(apiKey, "account_read", { action: "get_usage", agent: "usage-one" });
  assert.equal(usageAgent.isError, false);
  assert.equal(usageAgent.json.days.length, 1);
  assert.equal(usageAgent.json.days[0].cost, 0.3);

  const usageByAgent1 = await callTool(apiKey, "account_read", { action: "get_usage", by: "agent", limit: 1 });
  assert.equal(usageByAgent1.isError, false);
  assert.equal(usageByAgent1.json.total, 2);
  assert.equal(usageByAgent1.json.agents.length, 1);
  assert.equal(usageByAgent1.json.agents[0].agentKey, "usage-one");
  assert.equal(usageByAgent1.json.nextCursor, "1");
  const usageByAgent2 = await callTool(apiKey, "account_read", { action: "get_usage", by: "agent", limit: 1, cursor: usageByAgent1.json.nextCursor });
  assert.equal(usageByAgent2.json.agents.length, 1);
  assert.equal(usageByAgent2.json.agents[0].agentKey, "usage-two");
  assert.equal(usageByAgent2.json.nextCursor, undefined);

  const usageConflict = await callTool(apiKey, "account_read", { action: "get_usage", by: "agent", agent: "usage-one" });
  assert.equal(usageConflict.isError, true);
  assert.match(usageConflict.raw, /Supply only one of by and agent/);

  // get_auto_top_up
  const autoTopUpRest = await (await h.fetch("/v2/billing/auto-top-up", { bearer: apiKey })).json<Record<string, unknown>>();
  const autoTopUpMcp = await callTool(apiKey, "account_read", { action: "get_auto_top_up" });
  assert.equal(autoTopUpMcp.isError, false);
  assert.deepEqual(autoTopUpMcp.json, { action: "get_auto_top_up", ...autoTopUpRest });

  // list_providers (tenant & scoped, metadata only)
  const providers = await callTool(apiKey, "account_read", { action: "list_providers" });
  assert.equal(providers.isError, false);
  assert.equal(providers.json.providers.length, 1);
  assert.equal(providers.json.providers[0].provider, "openai");
  assert.doesNotMatch(providers.raw, new RegExp(OPENAI_SECRET));
  const scopedProviders = await callTool(apiKey, "account_read", { action: "list_providers", keyScope: "prod" });
  assert.equal(scopedProviders.isError, false);
  assert.equal(scopedProviders.json.scope, "prod");
  assert.equal(scopedProviders.json.providers[0].provider, "anthropic");
  assert.doesNotMatch(scopedProviders.raw, new RegExp(SCOPED_SECRET));

  // list_credentials, get_credential, credential_audit (paginated, metadata only)
  const credsP1 = await callTool(apiKey, "account_read", { action: "list_credentials", limit: 2 });
  assert.equal(credsP1.isError, false);
  assert.equal(credsP1.json.credentials.length, 2);
  assert.ok(credsP1.json.nextCursor);
  assert.doesNotMatch(credsP1.raw, new RegExp(CRED_SECRET));
  const credsP2 = await callTool(apiKey, "account_read", { action: "list_credentials", limit: 2, cursor: credsP1.json.nextCursor });
  assert.equal(credsP2.isError, false);
  assert.equal(credsP2.json.credentials.length, 1);
  assert.equal(credsP2.json.nextCursor, undefined);
  assert.doesNotMatch(credsP2.raw, new RegExp(CRED_SECRET));

  const getCred = await callTool(apiKey, "account_read", { action: "get_credential", key: "cred-alpha" });
  assert.equal(getCred.isError, false);
  assert.equal(getCred.json.key, "cred-alpha");
  assert.equal(getCred.json.description, "Updated credential alpha");
  assert.doesNotMatch(getCred.raw, new RegExp(CRED_SECRET));

  const auditP1 = await callTool(apiKey, "account_read", { action: "credential_audit", key: "cred-alpha", limit: 1 });
  assert.equal(auditP1.isError, false);
  assert.equal(auditP1.json.key, "cred-alpha");
  assert.equal(auditP1.json.events.length, 1);
  assert.ok(auditP1.json.nextCursor);
  const auditP2 = await callTool(apiKey, "account_read", { action: "credential_audit", key: "cred-alpha", limit: 1, cursor: auditP1.json.nextCursor });
  assert.equal(auditP2.json.events.length, 1);
  assert.equal(auditP2.json.nextCursor, undefined);
  assert.doesNotMatch(auditP1.raw + auditP2.raw, new RegExp(CRED_SECRET));

  // get_team (paginated members, ALWAYS strips invites[].url — even for console admin keys!)
  const restTeamConsole = await (await h.fetch("/v2/team", { bearer: founderConsoleKey })).json<{ invites: Array<{ url?: string }> }>();
  assert.ok(restTeamConsole.invites[0]?.url?.includes("/console/invite/"), "REST console admin still sees invite URL");
  const teamConsoleMcp = await callTool(founderConsoleKey, "account_read", { action: "get_team" });
  assert.equal(teamConsoleMcp.isError, false);
  assert.equal(teamConsoleMcp.json.invites.length, 1);
  assert.equal("url" in teamConsoleMcp.json.invites[0], false, "MCP get_team MUST unconditionally strip invites[].url");
  assert.ok(!teamConsoleMcp.raw.includes("/console/invite/"), "invite link must never appear in MCP get_team payload");

  const teamP1 = await callTool(apiKey, "account_read", { action: "get_team", limit: 1 });
  assert.equal(teamP1.isError, false);
  assert.equal(teamP1.json.totalMembers, 2);
  assert.equal(teamP1.json.members.length, 1);
  assert.equal(teamP1.json.you, null);
  assert.equal(teamP1.json.nextCursor, "1");
  assert.equal("url" in teamP1.json.invites[0], false);
  assert.doesNotMatch(teamP1.raw, new RegExp(invUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const teamP2 = await callTool(apiKey, "account_read", { action: "get_team", limit: 1, cursor: teamP1.json.nextCursor });
  assert.equal(teamP2.json.members.length, 1);
  assert.equal(teamP2.json.nextCursor, undefined);

  // list_my_teams
  const myTeamsApi = await callTool(apiKey, "account_read", { action: "list_my_teams" });
  assert.equal(myTeamsApi.isError, false);
  assert.equal(myTeamsApi.json.total, 1);
  assert.equal(myTeamsApi.json.teams.length, 1);
  assert.deepEqual(myTeamsApi.json.teams[0], {
    id: tenantId,
    role: "admin",
    memberCount: 2,
    name: "MCP Account Team",
    active: true,
  });
  const myTeamsConsole = await callTool(founderConsoleKey, "account_read", { action: "list_my_teams" });
  assert.equal(myTeamsConsole.isError, false);
  assert.equal(myTeamsConsole.json.teams[0].active, true);
  assert.equal(myTeamsConsole.json.teams[0].role, "admin");

  // list_tokens (metadata only, creator attribution, current flag, paginated)
  const toksP1 = await callTool(apiKey, "account_read", { action: "list_tokens", limit: 2 });
  assert.equal(toksP1.isError, false);
  assert.equal(toksP1.json.total, 4); // default + 3 extraTokens (console keys hidden)
  assert.equal(toksP1.json.tokens.length, 2);
  assert.equal(toksP1.json.nextCursor, "2");
  const toksP2 = await callTool(apiKey, "account_read", { action: "list_tokens", limit: 2, cursor: toksP1.json.nextCursor });
  assert.equal(toksP2.json.tokens.length, 2);
  assert.equal(toksP2.json.nextCursor, undefined);
  const combinedToks = [...toksP1.json.tokens, ...toksP2.json.tokens];
  assert.ok(combinedToks.some((tk) => tk.name === "tok-one" && tk.createdBy?.name === "Founder"));
  assert.ok(combinedToks.some((tk) => tk.name === "default" && tk.current === true));
  assert.ok(combinedToks.every((tk) => !["console-member", "console-session", "scan-login-session"].includes(tk.name)));
  for (const rawTok of [apiKey, founderConsoleKey, memberKey, ...extraTokens]) {
    assert.ok(!(toksP1.raw + toksP2.raw).includes(rawTok), "raw token secret must never appear in list_tokens");
  }

  // v1_migration read -> update_settings (confirm check + apply) -> dismiss_v1_migration
  const v1Before = await callTool(apiKey, "account_read", { action: "v1_migration" });
  assert.equal(v1Before.isError, false);
  assert.equal(v1Before.json.notice.entries.length, 1);
  assert.equal(v1Before.json.notice.entries[0].v1Tenant, "v1_old");

  const missingConfirm = await callTool(apiKey, "account_settings_write", { action: "update_settings", defaultModel: "openai/gpt-4o-mini" });
  assert.equal(missingConfirm.isError, true);
  assert.match(missingConfirm.raw, /confirmation_required/);
  const falseConfirm = await callTool(apiKey, "account_settings_write", { action: "update_settings", defaultModel: "openai/gpt-4o-mini", confirm: false });
  assert.equal(falseConfirm.isError, true);
  assert.match(falseConfirm.raw, /confirmation_required/);

  const updatedSettings = await callTool(apiKey, "account_settings_write", {
    action: "update_settings",
    defaultModel: "openai/gpt-4o-mini",
    setup: "done",
    confirm: true,
  });
  assert.equal(updatedSettings.isError, false);
  assert.equal(updatedSettings.json.defaultModel, "openai/gpt-4o-mini");
  assert.equal(updatedSettings.json.setup, "done");
  assert.equal((await callTool(apiKey, "account_read", { action: "get_settings" })).json.defaultModel, "openai/gpt-4o-mini");

  const dismissed = await callTool(apiKey, "account_settings_write", { action: "dismiss_v1_migration" });
  assert.equal(dismissed.isError, false);
  assert.equal(dismissed.json.dismissed, true);
  const v1After = await callTool(apiKey, "account_read", { action: "v1_migration" });
  assert.equal(v1After.json.notice, null);

  // 4. Scope & OAuth denial matrix
  const mintScoped = async (name: string, scopes: string[]) => {
    const res = await h.fetch("/v2/tokens", { method: "POST", bearer: apiKey, body: JSON.stringify({ name, scopes }) });
    assert.equal(res.status, 201);
    return (await res.json<{ token: string }>()).token;
  };
  const mcpOnly = await mintScoped("mcp-only", ["mcp"]);
  const agentReadKey = await mintScoped("agent-read-only", ["mcp", "agent:read"]);
  const billingKey = await mintScoped("mcp-billing", ["mcp", "billing:read"]);
  const credKey = await mintScoped("mcp-cred", ["mcp", "credential:read"]);
  const teamKey = await mintScoped("mcp-team", ["mcp", "team:read"]);
  const tokKey = await mintScoped("mcp-tok", ["mcp", "tokens:read"]);
  const settingsKey = await mintScoped("mcp-settings", ["mcp", "tenant:read"]);

  // Mint real OAuth aro_ token
  const oauthToken = await (async () => {
    const redirectUri = "http://127.0.0.1:49777/cb";
    const reg = await h.fetch("/oauth/register", {
      method: "POST",
      body: JSON.stringify({ client_name: "MCP Account OAuth", redirect_uris: [redirectUri] }),
    });
    assert.equal(reg.status, 201);
    const { client_id } = await reg.json<{ client_id: string }>();
    const verifier = "mcp-account-oauth-pkce-verifier-0123456789abcdef012345";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authHeaders = {
      "X-Admin-Key": ADMIN_SECRET,
      "X-OAuth-Session": JSON.stringify({ tenantId, accountId: founderId, email: "founder@example.org", name: "Founder" }),
    };
    const q = new URLSearchParams({
      client_id, redirect_uri: redirectUri, response_type: "code",
      code_challenge: challenge, code_challenge_method: "S256", scope: "agents mcp", resource: `${h.origin}/mcp`,
    });
    const consent = await h.fetch(`/oauth/authorize?${q}`, { headers: authHeaders });
    const html = await consent.text();
    const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(html)![1]!;
    const csrfCookie = /cr_oauth_csrf=([^;]+)/.exec(consent.headers.get("set-cookie") ?? "")![1]!;
    const approved = await h.fetch("/oauth/authorize", {
      method: "POST",
      redirect: "manual",
      headers: { ...authHeaders, Cookie: `cr_oauth_csrf=${csrfCookie}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([...q.entries(), ["decision", "allow"], ["csrf_token", csrfToken]]).toString(),
    });
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const tok = await h.fetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code, redirect_uri: redirectUri,
        client_id, code_verifier: verifier, resource: `${h.origin}/mcp`,
      }).toString(),
    });
    return (await tok.json<{ access_token: string }>()).access_token;
  })();
  assert.match(oauthToken, /^aro_/);

  // OAuth: account_read and account_settings_write are hidden from tools/list AND rejected on every action + REST route.
  const oauthList = await postMcp(oauthToken, "tools/list", {});
  assert.equal(oauthList.status, 200);
  const oauthTools = (oauthList.body.result?.tools ?? []) as Array<{ name: string }>;
  assert.equal(oauthTools.some((tl) => tl.name === "account_read" || tl.name === "account_settings_write"), false,
    "OAuth tools/list must omit account_read and account_settings_write");

  for (const [toolName, args] of [
    ["account_read", { action: "get_settings" }],
    ["account_read", { action: "get_usage" }],
    ["account_read", { action: "get_auto_top_up" }],
    ["account_read", { action: "list_providers" }],
    ["account_read", { action: "list_credentials" }],
    ["account_read", { action: "get_credential", key: "cred-alpha" }],
    ["account_read", { action: "credential_audit", key: "cred-alpha" }],
    ["account_read", { action: "get_team" }],
    ["account_read", { action: "list_my_teams" }],
    ["account_read", { action: "list_tokens" }],
    ["account_read", { action: "v1_migration" }],
    ["account_settings_write", { action: "update_settings", setup: "skipped", confirm: true }],
    ["account_settings_write", { action: "dismiss_v1_migration" }],
  ] as const) {
    const res = await postMcp(oauthToken, "tools/call", { name: toolName, arguments: { ...args } });
    assert.equal(res.status, 200);
    assert.ok(res.body.error !== undefined || res.body.result?.isError === true,
      `OAuth MUST be denied on MCP ${toolName}/${args.action}: ${JSON.stringify(res.body)}`);
  }

  for (const [method, path, body] of [
    ["GET", "/v2/settings"],
    ["PATCH", "/v2/settings", { setup: "skipped" }],
    ["GET", "/v2/providers"],
    ["GET", "/v2/key-scopes/prod/providers"],
    ["GET", "/v2/me/v1-migration"],
    ["POST", "/v2/me/v1-migration/dismiss"],
    ["GET", "/v2/usage"],
    ["GET", "/v2/billing/auto-top-up"],
    ["GET", "/v2/credentials"],
    ["GET", "/v2/credentials/cred-alpha"],
    ["GET", "/v2/credentials/cred-alpha/audit"],
    ["GET", "/v2/tokens"],
    ["GET", "/v2/team"],
    ["GET", "/v2/me/teams"],
  ] as const) {
    const res = await h.fetch(path, {
      method,
      bearer: oauthToken,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 403, `OAuth MUST receive 403 on REST ${method} ${path} (got ${res.status})`);
  }

  // Team member key: allowed on non-withheld reads, denied on credentials
  for (const action of ["get_settings", "get_usage", "get_auto_top_up", "get_team", "list_my_teams", "list_tokens"] as const) {
    assert.equal((await callTool(memberKey, "account_read", { action })).isError, false, `member allowed on ${action}`);
  }
  for (const args of [
    { action: "list_credentials" },
    { action: "get_credential", key: "cred-alpha" },
    { action: "credential_audit", key: "cred-alpha" },
  ] as const) {
    const res = await callTool(memberKey, "account_read", { ...args });
    assert.equal(res.isError, true, `member MUST be denied on ${args.action}`);
    assert.match(res.raw, /forbidden|Missing required scope/i);
  }

  // Narrow scoped keys
  assert.equal((await callTool(billingKey, "account_read", { action: "get_usage" })).isError, false);
  assert.equal((await callTool(billingKey, "account_read", { action: "get_auto_top_up" })).isError, false);
  assert.equal((await callTool(billingKey, "account_read", { action: "get_team" })).isError, true);
  assert.equal((await callTool(billingKey, "account_read", { action: "list_my_teams" })).isError, true);
  assert.equal((await callTool(credKey, "account_read", { action: "list_credentials" })).isError, false);
  assert.equal((await callTool(credKey, "account_read", { action: "get_credential", key: "cred-alpha" })).isError, false);
  assert.equal((await callTool(credKey, "account_read", { action: "credential_audit", key: "cred-alpha" })).isError, false);
  assert.equal((await callTool(credKey, "account_read", { action: "list_tokens" })).isError, true);
  assert.equal((await callTool(teamKey, "account_read", { action: "get_team" })).isError, false);
  assert.equal((await callTool(teamKey, "account_read", { action: "list_my_teams" })).isError, false);
  assert.equal((await callTool(teamKey, "account_read", { action: "get_usage" })).isError, true);
  assert.equal((await callTool(tokKey, "account_read", { action: "list_tokens" })).isError, false);
  assert.equal((await callTool(tokKey, "account_read", { action: "list_credentials" })).isError, true);
  assert.equal((await callTool(settingsKey, "account_read", { action: "get_settings" })).isError, false);
  assert.equal((await callTool(settingsKey, "account_settings_write", { action: "update_settings", setup: "done", confirm: true })).isError, true);

  for (const action of ["get_settings", "get_usage", "get_auto_top_up", "list_providers", "list_credentials", "get_team", "list_my_teams", "list_tokens", "v1_migration"] as const) {
    const res = await callTool(mcpOnly, "account_read", { action, ...(action.includes("credential") ? { key: "cred-alpha" } : {}) });
    assert.equal(res.isError, true, `mcpOnly MUST be denied on ${action}`);
  }
  assert.equal((await callTool(mcpOnly, "account_settings_write", { action: "dismiss_v1_migration" })).isError, true);

  for (const action of ["get_settings", "get_usage", "list_providers", "list_my_teams"] as const) {
    const res = await callTool(agentReadKey, "account_read", { action });
    assert.equal(res.isError, true, `agentReadKey MUST be denied on ${action}`);
  }
  assert.equal((await callTool(agentReadKey, "account_settings_write", { action: "dismiss_v1_migration" })).isError, true);

  // 5. Invalid cursor / missing required arg checks
  assert.equal((await callTool(apiKey, "account_read", { action: "list_tokens", cursor: "bad" })).isError, true);
  assert.equal((await callTool(apiKey, "account_read", { action: "get_credential" })).isError, true);
  assert.equal((await callTool(apiKey, "account_read", { action: "credential_audit" })).isError, true);

  // 6. Bounded reply check (40 KB hard cap on oversized credential list)
  for (let i = 0; i < 60; i++) {
    const res = await h.fetch(`/v2/credentials/bulk-cred-${String(i).padStart(2, "0")}`, {
      method: "PUT",
      bearer: apiKey,
      body: JSON.stringify({
        value: CRED_SECRET,
        envName: `BULK_CRED_${i}`,
        allowedHosts: ["api.example.com"],
        description: "d".repeat(800),
      }),
    });
    assert.equal(res.status, 201);
  }
  const bulkCreds = await callTool(apiKey, "account_read", { action: "list_credentials", limit: 100 });
  assert.equal(bulkCreds.isError, false);
  assert.ok(Buffer.byteLength(bulkCreds.raw, "utf8") <= 40_000, `bulk list_credentials exceeded 40KB: ${bulkCreds.raw.length}`);
  assert.ok(bulkCreds.json.truncated?.credentials, "expected truncation notice on oversized credential list");
  assert.equal(bulkCreds.json.nextCursor, undefined, "opaque cursor cleared when page was truncated");

  // 7. When TEAMS_ENABLED and STRIPE_AUTO_TOP_UP are off, get_team and get_auto_top_up return 404 errors
  await h.stop();
  const off = await world.start();
  const offTenant = await createTenant(off, "Flags Off");
  const offMcp = async (args: Record<string, unknown>) => {
    const res = await off.fetch("/v2/mcp", {
      method: "POST",
      bearer: offTenant.apiKey,
      headers: { accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name: "account_read", arguments: args } }),
    });
    const text = await res.text();
    const line = res.headers.get("content-type")?.includes("text/event-stream")
      ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).find((l) => l.includes('"result"') || l.includes('"error"')) ?? "{}"
      : text;
    return JSON.parse(line).result as { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const teamOff = await offMcp({ action: "get_team" });
  assert.equal(teamOff.isError, true);
  assert.match(teamOff.content?.[0]?.text ?? "", /404/);
  const myTeamsOff = await offMcp({ action: "list_my_teams" });
  assert.equal(myTeamsOff.isError, true);
  assert.match(myTeamsOff.content?.[0]?.text ?? "", /404/);
  const atuOff = await offMcp({ action: "get_auto_top_up" });
  assert.equal(atuOff.isError, true);
  assert.match(atuOff.content?.[0]?.text ?? "", /404/);
});
