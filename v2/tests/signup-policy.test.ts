import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ADMIN = "test-only-signup-policy-admin";
test("signup defaults open while preserving OAuth-only, invite and abuse controls", { timeout: 120_000 }, async t => {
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
  const request = (path: string, body: unknown, mode?: "open" | "oauth_only" | "invite", guards = false) => worker.fetch(`https://signup.test${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN, ...(mode ? { "X-Test-Signup-Mode": mode } : {}), ...(guards ? { "X-Test-Auth-Guards": "1" } : {}) }, body: JSON.stringify(body),
  });
  const signup = (email: string, mode?: "open" | "oauth_only" | "invite", extra = {}) => request("/v2/admin/console/password-signup", { email, password: "test-password-long", ...extra }, mode);
  const oauth = (email: string, extra = {}, mode?: "invite") => request("/v2/admin/console/oauth-login", { provider: "github", externalId: email, email, emailVerified: true, ...extra }, mode);
  const status = async (tenant: string) => (await worker.fetch(`https://signup.test/_test/tenant/${tenant}`)).json() as Promise<{ verified: boolean }>;

  const authConfig = await request("/v2/admin/console/auth-config", {});
  assert.equal(authConfig.status, 200);
  assert.equal((await authConfig.json() as { signupMode: string }).signupMode, "open");
  const closed = await signup("oauth-only@example.com", "oauth_only");
  assert.equal(closed.status, 403);
  assert.match((await closed.json() as { error: { message: string } }).error.message, /GitHub or Google/);
  const unverified = await oauth("unverified@example.com", { emailVerified: false });
  assert.equal(unverified.status, 403, await unverified.clone().text());
  const verified = await oauth("verified@example.com");
  assert.equal(verified.status, 200, await verified.clone().text());
  const verifiedTenant = await verified.json() as { tenantId: string };
  assert.equal((await status(verifiedTenant.tenantId)).verified, true);

  const open = await signup("password@example.com");
  assert.equal(open.status, 201, await open.clone().text());
  const passwordTenant = await open.json() as { tenantId: string };
  assert.equal((await status(passwordTenant.tenantId)).verified, false);
  const existingLogin = await request("/v2/admin/console/password-login", { email: "PASSWORD@example.com", password: "test-password-long" }, "oauth_only");
  assert.equal(existingLogin.status, 200);
  assert.equal((await existingLogin.json() as { tenantId: string }).tenantId, passwordTenant.tenantId);
  // Verifying an email with OAuth must not preserve a password an attacker
  // registered before the actual email owner arrived.
  const passwordBefore = await (await request("/_test/console-account", { identityKeys: ["email:password@example.com"] })).json() as { id: string; sealedConsoleKey: string };
  const passwordLink = await oauth("password@example.com", { externalId: "actual-email-owner" });
  assert.equal(passwordLink.status, 200, await passwordLink.clone().text());
  const passwordEmailOwner = await passwordLink.json() as { tenantId: string; created: boolean };
  assert.equal(passwordEmailOwner.created, true);
  assert.notEqual(passwordEmailOwner.tenantId, passwordTenant.tenantId, "verified OAuth creates a separate account rather than retaining an unverified password");
  assert.equal((await status(passwordTenant.tenantId)).verified, false);
  const directPasswordLink = await request("/_test/console-save", {
    accountId: passwordBefore.id, tenantId: passwordTenant.tenantId,
    identityKeys: ["google:new-email-owner", "email:password@example.com"],
    sealedConsoleKey: "test-only-invalid-replacement",
  });
  assert.equal(directPasswordLink.status, 409, "save repeats the password-link check atomically");
  const passwordAfter = await (await request("/_test/console-account", { identityKeys: ["email:password@example.com"] })).json() as { sealedConsoleKey: string };
  assert.equal(passwordAfter.sealedConsoleKey, passwordBefore.sealedConsoleKey);
  assert.equal((await request("/v2/admin/console/password-login", { email: "password@example.com", password: "test-password-long" })).status, 200);

  const prefixedPassword = await signup("oauth:reservation-victim@example.com");
  assert.equal(prefixedPassword.status, 201, await prefixedPassword.clone().text());
  const prefixedAccount = await prefixedPassword.json() as { tenantId: string; apiKey: string };
  const reservationVictim = await oauth("reservation-victim@example.com");
  assert.equal(reservationVictim.status, 200, await reservationVictim.clone().text());
  const reservationAccount = await reservationVictim.json() as { tenantId: string; apiKey: string };
  assert.notEqual(reservationAccount.tenantId, prefixedAccount.tenantId, "password email text cannot impersonate the OAuth reservation scope");
  assert.notEqual(reservationAccount.apiKey, prefixedAccount.apiKey);
  for (const account of [prefixedAccount, reservationAccount]) {
    const me = await worker.fetch("https://signup.test/v2/me", { headers: { Authorization: `Bearer ${account.apiKey}` } });
    assert.equal(me.status, 200);
    assert.equal((await me.json() as { tenantId: string }).tenantId, account.tenantId);
  }
  const prefixedLogin = await request("/v2/admin/console/password-login", { email: "oauth:reservation-victim@example.com", password: "test-password-long" });
  assert.equal(prefixedLogin.status, 200);
  assert.equal((await prefixedLogin.json() as { tenantId: string }).tenantId, prefixedAccount.tenantId);

  const conflictLogin = await oauth("password@example.com", { externalId: "verified@example.com" });
  assert.equal(conflictLogin.status, 200, await conflictLogin.clone().text());
  assert.equal((await conflictLogin.json() as { tenantId: string }).tenantId, verifiedTenant.tenantId, "stable ID wins over a conflicting email identity");
  const passwordOwner = await (await request("/_test/console-account", { identityKeys: ["email:password@example.com"] })).json() as { tenantId: string };
  assert.equal(passwordOwner.tenantId, passwordTenant.tenantId, "conflicting email is never repointed");
  const directConflict = await request("/_test/console-save", {
    accountId: (await (await request("/_test/console-account", { identityKeys: ["github:verified@example.com"] })).json() as { id: string }).id,
    tenantId: verifiedTenant.tenantId, identityKeys: ["github:verified@example.com", "email:password@example.com"],
  });
  assert.equal(directConflict.status, 200, await directConflict.clone().text());
  const outageLogin = await oauth("", { externalId: "verified@example.com", emailVerified: false, emailVerificationUnavailable: true });
  assert.equal(outageLogin.status, 200, await outageLogin.clone().text());
  assert.deepEqual((await outageLogin.json() as { previouslyVerifiedEmails: string[] }).previouslyVerifiedEmails, ["password@example.com"]);
  assert.equal((await oauth("", { externalId: "verified@example.com", emailVerified: false })).status, 200);
  const noLongerVerified = await oauth("", { externalId: "verified@example.com", emailVerified: false, emailVerificationUnavailable: true });
  assert.equal(noLongerVerified.status, 200);
  assert.equal((await noLongerVerified.json() as { previouslyVerifiedEmails?: string[] }).previouslyVerifiedEmails, undefined, "a fresh response without verified email clears historical proof");
  const newOutage = await oauth("", { externalId: "new-during-outage", emailVerified: false, emailVerificationUnavailable: true });
  assert.equal(newOutage.status, 503, await newOutage.clone().text());

  const victimResponse = await oauth("victim-original@example.com", { externalId: "stable-victim", login: "old-name" });
  assert.equal(victimResponse.status, 200);
  const victim = await victimResponse.json() as { tenantId: string; apiKey: string };
  assert.equal((await oauth("victim-original@example.com", { externalId: "stable-victim", login: "new-name" })).status, 200);
  const blockedAlias = await oauth("new-username-owner@example.com", { externalId: "different-stable-id", login: "old-name" }, "invite");
  assert.equal(blockedAlias.status, 403, "a recycled username does not bypass new-account invite admission");
  const nextOwner = await oauth("new-username-owner@example.com", { externalId: "different-stable-id", login: "old-name" });
  assert.equal(nextOwner.status, 200);
  assert.notEqual((await nextOwner.json() as { tenantId: string }).tenantId, victim.tenantId);

  const victimAccount = await (await request("/_test/console-account", { identityKeys: ["github:stable-victim"] })).json() as { id: string; sealedConsoleKey: string };
  const staleAlias = await request("/_test/console-save", {
    accountId: victimAccount.id, tenantId: victim.tenantId,
    identityKeys: ["github:stale-other-id", "github_login:old-name"],
    sealedConsoleKey: "test-only-invalid-replacement",
  });
  assert.equal(staleAlias.status, 409, "save rechecks a username that acquired an immutable ID after lookup");
  const mismatchedTenant = await request("/_test/console-save", {
    accountId: victimAccount.id, tenantId: "tnt_different",
    identityKeys: ["github:stable-victim"], sealedConsoleKey: "test-only-invalid-replacement",
  });
  assert.equal(mismatchedTenant.status, 409);
  const victimAfter = await (await request("/_test/console-account", { identityKeys: ["github:stable-victim"] })).json() as { sealedConsoleKey: string };
  assert.equal(victimAfter.sealedConsoleKey, victimAccount.sealedConsoleKey, "refused saves preserve the account's key");
  assert.equal((await signup("bad@mailinator.com")).status, 400);
  assert.equal((await signup("bad@sub.throwaway.example")).status, 400);
  assert.equal((await oauth("oauth@mailinator.com")).status, 400, "verified OAuth signup also blocks disposable email");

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
    const credits = await billing.json() as { balanceUsd: number; infraCreditUsd: number; starterCreditUsd: number };
    assert.equal(credits.balanceUsd, 0);
    assert.equal(credits.starterCreditUsd, 1, "concurrent signup grants starter credit once");
    assert.equal(credits.infraCreditUsd, 5, "concurrent signup grants infrastructure credit once");
  }
  const changedEmailResponses = await Promise.all(["first", "second"].map(label => oauth(`${label}-provider-race@example.com`, { externalId: "same-provider-changed-email" })));
  const changedEmailAccounts: Array<{ tenantId: string; apiKey: string }> = [];
  for (const response of changedEmailResponses) {
    assert.equal(response.status, 200, await response.clone().text());
    changedEmailAccounts.push(await response.json() as { tenantId: string; apiKey: string });
  }
  assert.equal(changedEmailAccounts[0].tenantId, changedEmailAccounts[1].tenantId, "concurrent first callbacks reserve one tenant even if the provider email changes");
  assert.equal(changedEmailAccounts[0].apiKey, changedEmailAccounts[1].apiKey, "both callbacks return the committed console key");
  const changedEmailBilling = await worker.fetch("https://signup.test/v2/billing", { headers: { Authorization: `Bearer ${changedEmailAccounts[0].apiKey}` } });
  assert.equal(changedEmailBilling.status, 200);
  const changedEmailCredits = await changedEmailBilling.json() as { balanceUsd: number; infraCreditUsd: number; starterCreditUsd: number };
  assert.equal(changedEmailCredits.balanceUsd, 0);
  assert.equal(changedEmailCredits.starterCreditUsd, 1);
  assert.equal(changedEmailCredits.infraCreditUsd, 5);
  const passwordInvite = await (await worker.fetch("https://signup.test/_test/invite")).json() as { id: string; code: string };
  assert.equal((await signup("invited-password@example.com", "invite", { inviteCode: passwordInvite.code })).status, 201);

  // Failed challenges consume neither signup nor password-account budgets.
  const guardedSignup = (email: string, token: string) => request("/v2/admin/console/password-signup", {
    email, password: "test-password-long", turnstileToken: token,
    authContext: { ip: "203.0.113.80", hostname: "signup.test" },
  }, undefined, true);
  for (let n = 0; n < 5; n++) assert.equal((await guardedSignup(`rejected-${n}@example.com`, "invalid")).status, 403);
  for (let n = 0; n < 3; n++) assert.equal((await guardedSignup(`accepted-${n}@example.com`, "valid-signup")).status, 201);
  assert.equal((await guardedSignup("limited@example.com", "valid-signup")).status, 429);

  const guardedLogin = (password: string, token = "valid-signin") => request("/v2/admin/console/password-login", {
    email: "password@example.com", password, turnstileToken: token,
    authContext: { ip: "203.0.113.90", hostname: "signup.test" },
  }, undefined, true);
  for (let n = 0; n < 4; n++) assert.equal((await guardedLogin("wrong", "invalid")).status, 403);
  for (let n = 0; n < 3; n++) assert.equal((await guardedLogin("test-password-long")).status, 200, "success does not consume account failure budget");
  assert.equal((await guardedLogin("wrong")).status, 401);
  assert.equal((await guardedLogin("wrong")).status, 401);
  assert.equal((await guardedLogin("wrong")).status, 429);
  assert.equal((await guardedLogin("test-password-long")).status, 200, "an attacker cannot lock out correct credentials through the account failure budget");

  const legacyTenant = await (await request("/v2/tenants", { name: "Legacy alias", kind: "operator_made" })).json() as { tenantId: string };
  assert.equal((await request("/v2/admin/console/link", { tenantId: legacyTenant.tenantId, githubLogin: "legacy-alias", email: "legacy-owner@example.com" })).status, 200);
  const inventory = async () => (await worker.fetch("https://signup.test/_test/identity-inventory")).json() as Promise<{ githubAliasOnlyAccounts: number }>;
  assert.equal((await inventory()).githubAliasOnlyAccounts, 1);
  const legacyAccount = await (await request("/_test/console-account", { identityKeys: ["email:legacy-owner@example.com"] })).json() as { id: string; sealedConsoleKey: string };
  const legacyOutage = await oauth("", { externalId: "legacy-id", login: "legacy-alias", emailVerified: false, emailVerificationUnavailable: true });
  assert.equal(legacyOutage.status, 503, await legacyOutage.clone().text());
  const invalidLegacySave = await request("/_test/console-save", {
    accountId: legacyAccount.id, tenantId: legacyTenant.tenantId,
    identityKeys: ["github:unverified-legacy-claim", "github_login:legacy-alias"],
    verifiedEmails: ["different-owner@example.com"], sealedConsoleKey: "test-only-invalid-replacement",
  });
  assert.equal(invalidLegacySave.status, 409, "save atomically rechecks legacy email ownership");
  const mismatched = await oauth("different-owner@example.com", { externalId: "legacy-id", login: "legacy-alias" });
  assert.equal(mismatched.status, 409);
  assert.equal((await mismatched.json() as { error: { code: string } }).error.code, "account_link_required");
  assert.equal((await inventory()).githubAliasOnlyAccounts, 1);
  const migrated = await oauth("primary-owner@example.com", { externalId: "legacy-id", login: "legacy-alias", verifiedEmails: ["primary-owner@example.com", "legacy-owner@example.com"] });
  assert.equal(migrated.status, 200, await migrated.clone().text());
  assert.equal((await migrated.json() as { tenantId: string }).tenantId, legacyTenant.tenantId);
  assert.equal((await inventory()).githubAliasOnlyAccounts, 0);

  const aliasOnlyTenant = await (await request("/v2/tenants", { name: "Legacy no email", kind: "operator_made" })).json() as { tenantId: string };
  assert.equal((await request("/v2/admin/console/link", { tenantId: aliasOnlyTenant.tenantId, githubLogin: "legacy-no-email" })).status, 200);
  const noStoredEmail = await oauth("cannot-prove-ownership@example.com", { externalId: "no-email-id", login: "legacy-no-email" });
  assert.equal(noStoredEmail.status, 409, "operator-provisioned alias-only account requires support recovery");
  assert.equal((await inventory()).githubAliasOnlyAccounts, 1);
});
