import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentCoreWorld, createTenant } from "./helpers/agentcore-harness.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../worker/src/tenant/shared.ts";
import type { TenantDO } from "../worker/src/tenant-do.ts";
import { mintTenantApiKey, sha256Hex } from "../worker/src/crypto.ts";
import { assertCanMintScopes, canReceiveAgentToken, hasScope } from "../worker/src/lib/scopes.ts";

test("an auth context from an older tenant object has only its explicit scopes", () => {
  const auth = { kind: "tenant" as const, tenantId: "tnt_old", scopes: ["member", "agent:admin"] };
  assert.equal(hasScope(auth, "agent:admin"), true);
  assert.equal(hasScope(auth, "agent:run"), false);
  assert.equal(canReceiveAgentToken(auth), false);
  assert.throws(() => assertCanMintScopes(auth, ["member"]), { code: "forbidden" });
});

test("member scopes, credential attribution, token visibility and facade-owned keys", async t => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const h = await world.start({ TEAMS_ENABLED: "true", DURABLE_TASK_ENGINE: "durable_object" });
  const { tenantId } = await createTenant(h, "Team keys");
  const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
  const stub = (id: string) => ns.get(ns.idFromName(id)) as unknown as TenantDO;
  const tenant = stub(tenantId);
  const accountId = "usr_team_member";
  await stub(CONSOLE_ACCOUNTS_DO_NAME).saveConsoleAccount({ accountId, tenantId: "", name: "Alice", identityKeys: [] });
  const { apiKey } = await tenant.applyMember({ accountId, role: "member", rev: 1 });
  assert.ok(apiKey);
  const auth = await tenant.verifyApiKey(await sha256Hex(apiKey));
  assert.equal(auth?.accountId, accountId);
  const call = (method: string, path: string, body?: unknown) => h.fetch(path, {
    method, bearer: apiKey, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const post = async (path: string, body: unknown) => {
    const res = await call("POST", path, body);
    assert.ok(res.ok, `POST ${path} returned ${res.status}`);
    return await res.json() as { id: string; token?: string; apiKeyId?: string; scopes?: string[] };
  };
  for (const scope of ["*", "admin", "billing:write", "team:write", "billing:*", "team:*"]) {
    assert.equal((await call("POST", "/v2/tokens", { scopes: [scope] })).status, 403, scope);
  }
  assert.equal((await call("POST", "/v2/tokens", { name: " console-member " })).status, 400);
  for (const scope of ["member", "agent:*", "team:read"]) {
    assert.deepEqual((await post("/v2/tokens", { scopes: [scope] })).scopes, [scope]);
  }
  const own = await post("/v2/tokens", { name: "API key" });
  assert.deepEqual(own.scopes, ["member"]);
  assert.equal((await h.fetch("/v2/settings", { bearer: own.token! })).status, 200);
  const legacy = await mintTenantApiKey(tenantId);
  await tenant.createApiKey({ id: legacy.id, keyHash: legacy.keyHash, prefix: legacy.prefix,
    name: "custom scope before Teams", scopes: ["member"] });
  assert.equal((await h.fetch("/v2/settings", { bearer: legacy.token })).status, 403);
  const agentCore = await post("/v2/agentcore/access-keys", {});

  for (const name of ["console-session", "scan-login-session"]) {
    await tenant.createApiKey({ id: name, name, prefix: "fixture", keyHash: name, scopes: ["*"] });
  }
  for (const id of [auth!.keyId, "console-session", "scan-login-session"]) {
    assert.equal((await call("DELETE", `/v2/tokens/${id}`)).status, 404);
  }

  await t.test("deployment and automation store the creator's scopes and account id", async () => {
    const agent = await post("/anthropic/v1/agents", { name: "reports", model: "mock/echo", system: "Write a report." });
    const environment = await post("/anthropic/v1/environments", { name: "reports" });
    const deployment = await post("/anthropic/v1/deployments", { name: "Report", agent: agent.id, environment_id: environment.id,
      initial_events: [{ type: "user.message", content: [{ type: "text", text: "Write the report." }] }] });
    const openai = await post("/openai/v1/agents", { name: "reports", model: "mock/default", instructions: "Write a report." });
    const automation = await post("/openai/v1/agents/automations", { type: "once", name: "Report",
      run_at: Math.floor(Date.now() / 1000) + 3600,
      target: { type: "new_session", agent_id: openai.id, environment: { type: "none" },
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Write the report." }] }] } });
    const stored = await tenant.listApiKeys();
    for (const name of [`anthropic-deployment:${deployment.id}`, `openai-automation:${automation.id}`]) {
      const key = stored.find(row => row.name === name);
      assert.deepEqual(key?.scopes, ["member"]);
      assert.equal(key?.createdBy?.accountId, accountId);
    }
  });
  const stored = await tenant.listApiKeys();
  const backing = stored.find(k => k.id === agentCore.apiKeyId);
  assert.deepEqual(backing?.scopes, ["agentcore:*"]);
  assert.equal(backing?.createdBy?.accountId, accountId);
  const listed = await (await call("GET", "/v2/tokens")).json() as { tokens: typeof stored };
  assert.deepEqual(listed.tokens.find(k => k.id === own.id)?.createdBy, { accountId, name: "Alice" });
  assert.equal(listed.tokens.find(k => k.name === "default")?.createdBy, null);
  assert.ok(listed.tokens.every(k => !["console-member", "console-session", "scan-login-session"].includes(k.name)));
  await tenant.applyMember({ accountId, role: "removed", rev: 2 });
  assert.equal((await call("GET", "/v2/tokens")).status, 401);
  assert.equal((await h.fetch("/v2/settings", { bearer: own.token! })).status, 200);
});
