import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

test("OAuth ownership checks remain safe with a pre-upgrade username-trusting directory", { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "signup-auth-skew-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "signup-auth-skew", main: fileURLToPath(new URL("./fixtures/signup-auth-skew-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: "test-auth-skew-admin", VAULT_SECRET: "test-auth-skew-vault", SIGNUP_MODE: "open", AUTH_RATE_LIMIT_ENABLED: "false" },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "LegacyTenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["LegacyTenantDO", "AgentDO", "SignupGuardDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const post = (path: string, body: unknown) => worker.fetch(`https://auth-skew.test${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": "test-auth-skew-admin" }, body: JSON.stringify(body),
  });
  const oauth = (externalId: string, login: string, email?: string, verifiedEmails?: string[]) => post("/v2/admin/console/oauth-login", {
    provider: "github", externalId, login, email, emailVerified: Boolean(email), verifiedEmails,
  });
  const account = (key: string) => post("/_test/legacy-account", { identityKeys: [key] }).then(r => r.json()) as Promise<{ tenantId: string; sealedConsoleKey: string }>;

  const seeded = await (await post("/v2/tenants", { name: "Legacy owner", creditsUsd: 75, kind: "operator_made" })).json() as { tenantId: string };
  assert.equal((await post("/v2/admin/console/link", { tenantId: seeded.tenantId, email: "owner@example.com", githubLogin: "legacy-owner" })).status, 200);
  const before = await account("github_login:legacy-owner");
  for (const email of [undefined, "attacker@example.com"]) {
    const response = await oauth("attacker-id", "legacy-owner", email);
    assert.equal(response.status, 409);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "account_link_required");
  }
  assert.equal((await account("github_login:legacy-owner")).sealedConsoleKey, before.sealedConsoleKey, "rejection happens before console-key mutation");
  const migrated = await oauth("owner-id", "legacy-owner", "primary@example.com", ["owner@example.com", "primary@example.com"]);
  assert.equal(migrated.status, 200, await migrated.clone().text());
  assert.equal((await migrated.json() as { tenantId: string }).tenantId, seeded.tenantId);

  const other = await (await post("/v2/tenants", { name: "Other legacy owner", kind: "operator_made" })).json() as { tenantId: string };
  assert.equal((await post("/v2/admin/console/link", { tenantId: other.tenantId, email: "other@example.com", githubLogin: "other-alias" })).status, 200);
  const stable = await oauth("owner-id", "other-alias", "primary@example.com");
  assert.equal(stable.status, 200, await stable.clone().text());
  assert.equal((await stable.json() as { tenantId: string }).tenantId, seeded.tenantId);
  assert.equal((await account("github_login:other-alias")).tenantId, other.tenantId, "stable sign-in never transfers an alias in old storage");
  assert.equal((await oauth("new-id", "new-user", "new@example.com")).status, 200, "new signup saves immutable identities only");

  assert.equal((await post("/v2/admin/console/password-signup", { email: "password@example.com", password: "test-password-long" })).status, 201);
  const passwordBefore = await account("email:password@example.com");
  const passwordLink = await oauth("password-claimant", "password-user", "password@example.com");
  assert.equal(passwordLink.status, 409, "old email lookup cannot bypass the password-account linking refusal");
  assert.equal((await account("email:password@example.com")).sealedConsoleKey, passwordBefore.sealedConsoleKey);
  assert.equal((await post("/v2/admin/console/password-login", { email: "password@example.com", password: "test-password-long" })).status, 200);
});
