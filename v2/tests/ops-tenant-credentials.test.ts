import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ADMIN_KEY = "test-admin-secret-ops-credentials";
const VAULT_SECRET = "test-vault-secret-ops-credentials";
const STORED_SECRET = "sk-or-stored-secret-value-0123456789";

test("operator credential management: Access door only, audited, never returns stored values", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-ops-credentials-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "ops-credentials-test",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: ADMIN_KEY, VAULT_SECRET, SIGNUP_MODE: "open" },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      ],
    },
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
      { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
      { tag: "signup-guard", new_sqlite_classes: ["SignupGuardDO"] },
    ],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());

  const ACCESS = { "X-Internal-Ops-Door": "access", "X-Ops-Viewer": "svc-token-client.access" };
  const req = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    worker.fetch(`https://ops-credentials.test${path}`, {
      method: init.method ?? "GET",
      headers: {
        "X-Admin-Key": ADMIN_KEY,
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  const ops = (path: string, init: { method?: string; body?: unknown } = {}) => req(path, { ...init, headers: ACCESS });

  const created = await req("/v2/tenants", { method: "POST", body: { name: "operator-made", initialCreditsUsd: 5, kind: "operator" } });
  assert.equal(created.status, 201, await created.clone().text());
  const tenant = await created.json() as { tenantId: string; apiKey: string };
  const asTenant = (path: string, init: { method?: string; body?: unknown } = {}) => worker.fetch(`https://ops-credentials.test${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${tenant.apiKey}`, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const put = await asTenant("/v2/providers/openrouter", { method: "PUT", body: { apiKey: STORED_SECRET, baseUrl: "https://openrouter.ai/api/v1" } });
  assert.equal(put.status, 200, await put.clone().text());
  const putScoped = await asTenant("/v2/key-scopes/team-a/providers/openai", { method: "PUT", body: { apiKey: STORED_SECRET } });
  assert.equal(putScoped.status, 200, await putScoped.clone().text());

  const base = `/v2/admin/ops/tenants/${tenant.tenantId}`;
  const listPath = `${base}/provider-keys?reason=${encodeURIComponent("check stale keys")}`;

  // Auth: no admin key, a tenant key, or the admin key without the Access door marker are all refused.
  assert.equal((await worker.fetch(`https://ops-credentials.test${listPath}`)).status, 401);
  assert.equal((await worker.fetch(`https://ops-credentials.test${listPath}`, { headers: { Authorization: `Bearer ${tenant.apiKey}` } })).status, 401);
  const noDoor = await req(listPath, { headers: { "X-Ops-Viewer": "cookie-operator@camelai.com" } });
  assert.equal(noDoor.status, 403);
  assert.equal((await noDoor.json() as { error: { code: string } }).error.code, "access_required");
  assert.equal((await req(`${base}/api-keys`, { method: "POST", body: { name: "x", reason: "r" }, headers: { "X-Ops-Viewer": "op" } })).status, 403);
  assert.equal((await req(`${base}/api-keys`, { method: "POST", body: { name: "x", reason: "r" }, headers: { "X-Internal-Ops-Door": "access" } })).status, 403,
    "the door also needs an operator identity");

  // A reason is required on reads and writes.
  assert.equal((await ops(`${base}/provider-keys`)).status, 400);
  assert.equal((await ops(`${base}/api-keys`)).status, 400);
  assert.equal((await ops(`${base}/provider-keys/openrouter`, { method: "DELETE", body: {} })).status, 400);
  assert.equal((await ops(`${base}/api-keys`, { method: "POST", body: { name: "rotated" } })).status, 400);
  assert.equal((await ops(`/v2/admin/ops/tenants/tnt_doesnotexist/provider-keys?reason=x`)).status, 404);

  // Listing provider keys: names, scope and host only.
  const listed = await ops(listPath);
  assert.equal(listed.status, 200, await listed.clone().text());
  const listedText = await listed.text();
  assert.ok(!listedText.includes(STORED_SECRET) && !listedText.includes("sk-or-"), "no stored value in the listing");
  const keys = (JSON.parse(listedText) as { providerKeys: Array<Record<string, unknown>> }).providerKeys;
  assert.deepEqual(keys.map((k) => [k.provider, k.scope, k.baseUrlHost, k.hasApiKey]),
    [["openrouter", null, "openrouter.ai", true], ["openai", "team-a", null, true]]);
  assert.equal(typeof keys[0]!.updatedAt, "string");

  // Deleting: unknown provider/scope is 404; the right one is removed and the tenant no longer sees it.
  assert.equal((await ops(`${base}/provider-keys/azure`, { method: "DELETE", body: { reason: "cleanup" } })).status, 404);
  assert.equal((await ops(`${base}/provider-keys/openai`, { method: "DELETE", body: { reason: "cleanup" } })).status, 404,
    "an unscoped delete does not touch a scoped key");
  const del = await ops(`${base}/provider-keys/OpenRouter`, { method: "DELETE", body: { reason: "stale after rotation" } });
  assert.equal(del.status, 200, await del.clone().text());
  assert.ok(!(await del.clone().text()).includes(STORED_SECRET));
  assert.equal(((await (await asTenant("/v2/providers")).json()) as { providers: unknown[] }).providers.length, 0);
  const delScoped = await ops(`${base}/provider-keys/openai?scope=team-a`, { method: "DELETE", body: { reason: "cleanup scoped" } });
  assert.equal(delScoped.status, 200, await delScoped.clone().text());

  // API keys: list (no values), mint (token once), revoke; console sign-in style keys are not revocable here.
  const apiList = await ops(`${base}/api-keys?reason=rotation`);
  assert.equal(apiList.status, 200, await apiList.clone().text());
  const apiListText = await apiList.text();
  assert.ok(!apiListText.includes(tenant.apiKey) && !apiListText.includes("key_hash") && !apiListText.includes("keyHash"));
  const original = (JSON.parse(apiListText) as { apiKeys: Array<{ id: string; revocable: boolean }> }).apiKeys;
  assert.equal(original.length, 1);
  assert.equal(original[0]!.revocable, true);

  assert.equal((await ops(`${base}/api-keys`, { method: "POST", body: { name: "console-session", reason: "r" } })).status, 400);
  const minted = await ops(`${base}/api-keys`, { method: "POST", body: { name: "camelai-production", reason: "scheduled rotation" } });
  assert.equal(minted.status, 201, await minted.clone().text());
  const mintedBody = await minted.json() as { token: string; apiKey: { id: string; name: string; scopes: string[] } };
  assert.equal(mintedBody.apiKey.name, "ops:camelai-production", "the tenant sees an operator issued it");
  assert.ok(mintedBody.token.startsWith(`cr_live_${tenant.tenantId}.`));
  assert.deepEqual(mintedBody.apiKey.scopes, ["*"]);
  const asNew = await worker.fetch("https://ops-credentials.test/v2/me", { headers: { Authorization: `Bearer ${mintedBody.token}` } });
  assert.equal(asNew.status, 200, "the minted key authenticates as the tenant");

  assert.equal((await ops(`${base}/api-keys/key_000000000000/revoke`, { method: "POST", body: { reason: "r" } })).status, 404);
  assert.equal((await ops(`${base}/api-keys/${original[0]!.id}/revoke`, { method: "POST", body: {} })).status, 400);
  const revoked = await ops(`${base}/api-keys/${original[0]!.id}/revoke`, { method: "POST", body: { reason: "rotated out" } });
  assert.equal(revoked.status, 200, await revoked.clone().text());
  const asOld = await worker.fetch("https://ops-credentials.test/v2/me", { headers: { Authorization: `Bearer ${tenant.apiKey}` } });
  assert.equal(asOld.status, 401, "the revoked key no longer authenticates");
  const asNewAgain = await worker.fetch("https://ops-credentials.test/v2/me", { headers: { Authorization: `Bearer ${mintedBody.token}` } });
  assert.equal(asNewAgain.status, 200);

  // Audit: every call above that reached the tenant is in ops_audit with the operator identity and its reason.
  const detail = await req(`/v2/admin/ops/account?tenant=${tenant.tenantId}`, { headers: { "X-Ops-Viewer": "reader" } });
  assert.equal(detail.status, 200, await detail.clone().text());
  const detailText = await detail.text();
  assert.ok(!detailText.includes(mintedBody.token) && !detailText.includes(STORED_SECRET), "the audit holds no secret");
  const audit = (JSON.parse(detailText) as { audit: Array<{ actor: string; action: string; field: string; reason: string | null }> }).audit;
  const mine = audit.filter((a) => a.actor === "svc-token-client.access").map((a) => [a.action, a.field, a.reason]).reverse();
  assert.deepEqual(mine, [
    ["provider_keys_listed", "provider_keys", "check stale keys"],
    ["provider_key_deleted", "provider_key::openrouter", "stale after rotation"],
    ["provider_key_deleted", "provider_key:team-a:openai", "cleanup scoped"],
    ["api_keys_listed", "api_keys", "rotation"],
    ["key_minted", mintedBody.apiKey.id, "scheduled rotation"],
    ["key_revoked", original[0]!.id, "rotated out"],
  ]);
});
