import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ADMIN = "test-only-signup-policy-admin";
test("signup modes enforce verified OAuth, preserve password login, block disposable domains, and consume/revoke invites", { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "signup-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "signup-policy-test", main: fileURLToPath(new URL("./fixtures/signup-policy-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: ADMIN, VAULT_SECRET: "test-only-signup-policy-vault", AUTH_RATE_LIMIT_ENABLED: "false", DISPOSABLE_DOMAINS_EXTRA: "throwaway.example" },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "SignupGuardDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const request = (path: string, body: unknown, mode?: "open" | "invite") => worker.fetch(`https://signup.test${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN, ...(mode ? { "X-Test-Signup-Mode": mode } : {}) }, body: JSON.stringify(body),
  });
  const signup = (email: string, mode?: "open" | "invite", extra = {}) => request("/v2/admin/console/password-signup", { email, password: "test-password-long", ...extra }, mode);
  const oauth = (email: string, extra = {}, mode?: "invite") => request("/v2/admin/console/oauth-login", { provider: "github", externalId: email, email, emailVerified: true, ...extra }, mode);
  const status = async (tenant: string) => (await worker.fetch(`https://signup.test/_test/tenant/${tenant}`)).json() as Promise<{ verified: boolean }>;

  const closed = await signup("default@example.com");
  assert.equal(closed.status, 403);
  assert.match((await closed.json() as { error: { message: string } }).error.message, /GitHub or Google/);
  const unverified = await oauth("unverified@example.com", { emailVerified: false });
  assert.equal(unverified.status, 403);
  const verified = await oauth("verified@example.com");
  assert.equal(verified.status, 200, await verified.clone().text());
  const verifiedTenant = await verified.json() as { tenantId: string };
  assert.equal((await status(verifiedTenant.tenantId)).verified, true);

  const open = await signup("password@example.com", "open");
  assert.equal(open.status, 201, await open.clone().text());
  const passwordTenant = await open.json() as { tenantId: string };
  assert.equal((await status(passwordTenant.tenantId)).verified, false);
  const existingLogin = await request("/v2/admin/console/password-login", { email: "PASSWORD@example.com", password: "test-password-long" });
  assert.equal(existingLogin.status, 200);
  assert.equal((await existingLogin.json() as { tenantId: string }).tenantId, passwordTenant.tenantId);
  assert.equal((await signup("bad@mailinator.com", "open")).status, 400);
  assert.equal((await signup("bad@sub.throwaway.example", "open")).status, 400);

  assert.equal((await oauth("invited@example.com", {}, "invite")).status, 403);
  const invite = await (await worker.fetch("https://signup.test/_test/invite")).json() as { id: string; code: string };
  const invited = await oauth("invited@example.com", { inviteCode: invite.code }, "invite");
  assert.equal(invited.status, 200, await invited.clone().text());
  assert.equal((await oauth("second@example.com", { inviteCode: invite.code }, "invite")).status, 403);
  assert.equal((await oauth("invited@example.com", {}, "invite")).status, 200, "existing OAuth accounts need no invite");
  const revoked = await (await worker.fetch("https://signup.test/_test/invite")).json() as { id: string; code: string };
  await worker.fetch(`https://signup.test/_test/revoke?id=${revoked.id}`);
  assert.equal((await signup("revoked@example.com", "invite", { inviteCode: revoked.code })).status, 403);
  const concurrentInvite = await (await worker.fetch("https://signup.test/_test/invite")).json() as { code: string };
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => oauth("concurrent@example.com", { inviteCode: concurrentInvite.code }, "invite")));
  const accounts: Array<{ tenantId: string; apiKey: string }> = [];
  for (const response of concurrent) {
    assert.equal(response.status, 200, await response.clone().text());
    accounts.push(await response.json() as { tenantId: string; apiKey: string });
  }
  assert.equal(new Set(accounts.map(account => account.tenantId)).size, 1);
  for (const account of accounts) {
    const me = await worker.fetch("https://signup.test/v2/me", { headers: { Authorization: `Bearer ${account.apiKey}` } });
    assert.equal(me.status, 200);
    assert.equal((await me.json() as { tenantId: string }).tenantId, account.tenantId);
    const billing = await worker.fetch("https://signup.test/v2/billing", { headers: { Authorization: `Bearer ${account.apiKey}` } });
    const credits = await billing.json() as { balanceUsd: number; infraCreditUsd: number };
    assert.equal(credits.balanceUsd, 5, "concurrent signup grants platform credit once");
    assert.equal(credits.infraCreditUsd, 5, "concurrent signup grants infrastructure credit once");
  }
  const passwordInvite = await (await worker.fetch("https://signup.test/_test/invite")).json() as { id: string; code: string };
  assert.equal((await signup("invited-password@example.com", "invite", { inviteCode: passwordInvite.code })).status, 201);
});
