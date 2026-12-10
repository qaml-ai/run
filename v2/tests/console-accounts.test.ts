import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ADMIN_KEY = "test-admin-secret-console-accounts";
const VAULT_SECRET = "test-vault-secret-console-accounts";

test("DO-backed console accounts: OAuth login, email linking, password signup/login, and existing tenant linking", async t => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-console-accounts-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      name: "console-accounts-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { SIGNUP_MODE: "open", AUTH_RATE_LIMIT_ENABLED: "false", OPS_INTERNAL_DOMAINS: "camelai.com,qaml.ai",
        ADMIN_SECRET: ADMIN_KEY,
        OPS_REPORT_SOURCE: "live",
        VAULT_SECRET,
        CAMELFS_URL: "http://127.0.0.1:9",
        // Freebuff postbacks go to the fake outbound below (freebuff-conversions.ts).
        FREEBUFF_INGEST_KEY: "fbadv_test_console_accounts",
      },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
      ],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const freebuffPosts: Array<Record<string, unknown>> = [];
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none",
    outboundService: async (request: Request) => {
      const url = new URL(request.url);
      if (url.origin === "https://freebuff.com" && url.pathname === "/api/advertisers/conversions") {
        freebuffPosts.push(await request.json() as Record<string, unknown>);
        return Response.json({ accepted: true });
      }
      // Everything else as before (Miniflare's Request is not this process's Request class: copy it).
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
      return fetch(request.url, { method: request.method, headers: [...request.headers.entries()], body, redirect: "manual" });
    } } as never });
  t.after(() => worker.dispose());

  const adminPost = async (path: string, body: unknown, includeAdmin = true) =>
    worker.fetch(`https://console-accounts.test${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(includeAdmin ? { "X-Admin-Key": ADMIN_KEY } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });

  // 0. Unauthenticated admin calls are rejected
  const unauth = await adminPost("/v2/admin/console/oauth-login", { provider: "github", emailVerified: true, externalId: "1" }, false);
  assert.equal(unauth.status, 401);

  // 1. First GitHub OAuth login provisions a v2 tenant + working console API key
  const gh1Res = await adminPost("/v2/admin/console/oauth-login", {
    provider: "github", emailVerified: true,
    externalId: "9001",
    email: "dev@example.com",
    login: "devuser",
    name: "Dev User",
    // A Freebuff click id never changes the sign-up; without FREEBUFF_INGEST_KEY nothing is sent (freebuff.test.ts).
    freebuffClickId: "bfc_1.console-accounts-test",
  });
  assert.equal(gh1Res.status, 200, await gh1Res.clone().text());
  const gh1 = (await gh1Res.json()) as { tenantId: string; apiKey: string; created: boolean };
  assert.equal(gh1.created, true);
  assert.ok(gh1.tenantId.startsWith("tnt_"));
  assert.ok(gh1.apiKey.startsWith("cr_live_"));

  // Verify the minted API key works against /v2/me
  const meRes = await worker.fetch("https://console-accounts.test/v2/me", {
    headers: { Authorization: `Bearer ${gh1.apiKey}` },
  });
  assert.equal(meRes.status, 200);
  const me = (await meRes.json()) as { tenantId: string; name: string };
  assert.equal(me.tenantId, gh1.tenantId);

  // 2. Subsequent Google OAuth login with the same verified email resolves to the SAME tenant
  const googRes = await adminPost("/v2/admin/console/oauth-login", {
    provider: "google", emailVerified: true,
    externalId: "goog-sub-555",
    email: "DEV@EXAMPLE.COM",
    name: "Dev User",
    freebuffClickId: "bfc_1.a-later-sign-in",
  });
  assert.equal(googRes.status, 200);
  const goog = (await googRes.json()) as { tenantId: string; apiKey: string; created: boolean };
  assert.equal(goog.created, false);
  assert.equal(goog.tenantId, gh1.tenantId);
  assert.equal(goog.apiKey, gh1.apiKey);

  // 3. Password signup validates min 8 chars, creates a new tenant, rejects duplicate email with 409
  const shortPw = await adminPost("/v2/admin/console/password-signup", {
    email: "ada@example.com",
    password: "short",
  });
  assert.equal(shortPw.status, 400);

  const signupRes = await adminPost("/v2/admin/console/password-signup", {
    email: "ada@example.com",
    password: "correct-horse-battery",
    name: "Ada Lovelace",
    freebuffClickId: "bfc_1.password-signup",
  });
  assert.equal(signupRes.status, 201);
  const signup = (await signupRes.json()) as { tenantId: string; apiKey: string; email: string; created: boolean };
  assert.equal(signup.created, true);

  // Freebuff: the new GitHub account's click id is reported once. The Google sign-in to the same account (an
  // existing account) stores and sends nothing, and the password sign-up waits for its email to be verified.
  const deadline = Date.now() + 10_000;
  while (freebuffPosts.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  const again = await adminPost("/v2/admin/console/oauth-login", { provider: "github", emailVerified: true, externalId: "9001",
    email: "dev@example.com", login: "devuser", name: "Dev User", freebuffClickId: "bfc_1.existing-login" });
  assert.equal(again.status, 200);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(freebuffPosts, [{ clickId: "bfc_1.console-accounts-test", eventType: "signup_completed",
    eventId: `signup_completed:${gh1.tenantId}`, occurredAt: freebuffPosts[0]?.occurredAt }]);
  assert.match(String(freebuffPosts[0]?.occurredAt), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(signup.email, "ada@example.com");
  assert.notEqual(signup.tenantId, gh1.tenantId);

  const dupSignup = await adminPost("/v2/admin/console/password-signup", {
    email: "ADA@EXAMPLE.COM",
    password: "another-valid-password",
  });
  assert.equal(dupSignup.status, 409);

  // 4. Password login succeeds with right password and returns generic 401 on wrong password or unknown email
  const loginOkRes = await adminPost("/v2/admin/console/password-login", {
    email: "Ada@Example.com",
    password: "correct-horse-battery",
  });
  assert.equal(loginOkRes.status, 200);
  const loginOk = (await loginOkRes.json()) as { tenantId: string; apiKey: string };
  assert.equal(loginOk.tenantId, signup.tenantId);
  assert.equal(loginOk.apiKey, signup.apiKey);

  const wrongPw = await adminPost("/v2/admin/console/password-login", {
    email: "ada@example.com",
    password: "wrong-password-123",
  });
  assert.equal(wrongPw.status, 401);
  assert.equal(((await wrongPw.json()) as { error: { message: string } }).error.message, "Wrong email or password");

  const unknownEmail = await adminPost("/v2/admin/console/password-login", {
    email: "nobody@example.com",
    password: "correct-horse-battery",
  });
  assert.equal(unknownEmail.status, 401);
  assert.equal(((await unknownEmail.json()) as { error: { message: string } }).error.message, "Wrong email or password");

  const tenantRequest = (apiKey: string, path: string, method = "GET") => worker.fetch(`https://console-accounts.test${path}`, {
    method, headers: { Authorization: `Bearer ${apiKey}` },
  });
  for (const [account, signIn] of [
    [signup, () => adminPost("/v2/admin/console/password-login", { email: "ada@example.com", password: "correct-horse-battery" })],
    [gh1, () => adminPost("/v2/admin/console/oauth-login", { provider: "github", externalId: "9001", email: "dev@example.com", emailVerified: true })],
  ] as const) {
    const secondKey = await tenantRequest(account.apiKey, "/v2/tokens", "POST");
    assert.equal(secondKey.status, 201);
    const other = await secondKey.json() as { id: string; token: string };
    const listing = await tenantRequest(account.apiKey, "/v2/tokens");
    const { tokens } = await listing.json() as { tokens: Array<{ id: string; current: boolean }> };
    assert.equal(tokens.filter(token => token.current).length, 1);
    assert.equal(tokens.find(token => token.id === other.id)?.current, false);
    const keyPath = `/v2/tokens/${tokens.find(token => token.current)!.id}`;
    const refusal = await tenantRequest(account.apiKey, keyPath, "DELETE");
    assert.equal(refusal.status, 409);
    assert.deepEqual(await refusal.json(), { error: { code: "cannot_revoke_active_key", message: "Cannot revoke the API key authenticating this request." } });
    // An independent credential can still delete the key in TenantDO, leaving the sealed account key stale.
    assert.equal((await tenantRequest(other.token, keyPath, "DELETE")).status, 200);
    assert.equal((await tenantRequest(account.apiKey, "/v2/me")).status, 401);
    const [healed, concurrent] = await Promise.all([signIn(), signIn()]);
    assert.equal(concurrent.status, 200);
    assert.equal(healed.status, 200);
    const fresh = await healed.json() as { apiKey: string; tenantId: string };
    assert.equal(fresh.tenantId, account.tenantId);
    assert.ok(fresh.apiKey !== account.apiKey);
    assert.ok((await concurrent.json() as { apiKey: string }).apiKey === fresh.apiKey);
    assert.equal((await tenantRequest(fresh.apiKey, "/v2/me")).status, 200);
    assert.ok((await (await signIn()).json() as { apiKey: string }).apiKey === fresh.apiKey);
    const repaired = await (await tenantRequest(fresh.apiKey, "/v2/tokens")).json() as { tokens: unknown[] };
    assert.equal(repaired.tokens.length, 2, "concurrent logins retain one replacement and the independent key");
  }

  const legacy = await (await adminPost("/v2/tenants", { name: "Legacy alias only" })).json() as { tenantId: string };
  assert.equal((await adminPost("/v2/admin/console/link", { tenantId: legacy.tenantId, githubLogin: "no-email-legacy" })).status, 200);
  const noEmail = await adminPost("/v2/admin/console/oauth-login", {
    provider: "github", externalId: "unbound-id", login: "no-email-legacy", emailVerified: true, email: "verified@example.com",
  });
  assert.equal(noEmail.status, 409);
  const missing = await noEmail.json() as { error: { code: string; message: string } };
  assert.equal(missing.error.code, "account_link_required");
  assert.match(missing.error.message, /no email on file.*support@camelai\.com.*one-time/i);

  // 5. Linking an existing v2 tenant (e.g. pre-seeded prod tenant with credits) to email + GitHub login
  const seededRes = await adminPost("/v2/tenants", { name: "Miguel Prod", initialCreditsUsd: 75 });
  assert.equal(seededRes.status, 201);
  const seeded = (await seededRes.json()) as { tenantId: string; balanceUsd: number };

  const linkRes = await adminPost("/v2/admin/console/link", {
    tenantId: seeded.tenantId,
    email: "miguel@camelai.com",
    githubLogin: "MikeyS",
  });
  assert.equal(linkRes.status, 200);

  // A legacy alias has no immutable provider ID yet. A recycled username alone
  // must neither authenticate that account nor attach a new provider ID to it.
  const aliasWithoutEmail = await adminPost("/v2/admin/console/oauth-login", {
    provider: "github", externalId: "unverified-alias-claimant", login: "mikeys", emailVerified: false,
  });
  assert.equal(aliasWithoutEmail.status, 409);
  assert.equal((await aliasWithoutEmail.json() as { error: { code: string } }).error.code, "account_link_required");
  const recycledAlias = await adminPost("/v2/admin/console/oauth-login", {
    provider: "github", externalId: "verified-alias-claimant", login: "mikeys",
    email: "different-owner@example.com", emailVerified: true,
  });
  assert.equal(recycledAlias.status, 409, "legacy alias mismatch must not create a second tenant");

  // The verified email can safely migrate the legacy account to a stable ID.
  const linkedGhRes = await adminPost("/v2/admin/console/oauth-login", {
    provider: "github", emailVerified: true,
    externalId: "7777",
    email: "primary@example.com",
    verifiedEmails: ["primary@example.com", "miguel@camelai.com"],
    login: "mikeys",
    name: "Miguel",
  });
  assert.equal(linkedGhRes.status, 200);
  const linkedGh = (await linkedGhRes.json()) as { tenantId: string; apiKey: string; created: boolean };
  assert.equal(linkedGh.created, false);
  assert.equal(linkedGh.tenantId, seeded.tenantId);

  const linkedMeRes = await worker.fetch("https://console-accounts.test/v2/me", {
    headers: { Authorization: `Bearer ${linkedGh.apiKey}` },
  });
  assert.equal(linkedMeRes.status, 200);
  assert.equal(((await linkedMeRes.json()) as { balanceUsd: number }).balanceUsd, 75);

  // Legacy operator accounts have a registry row but no abuse identity. Their
  // first OAuth sign-in must retain the registry kind and hydrate its exemption.
  for (const kind of ["operator_made", "operator"] as const) {
    const created = await adminPost("/v2/tenants", { name: `Legacy ${kind}`, kind });
    assert.equal(created.status, 201);
    const tenant = await created.json() as { tenantId: string };
    const email = `legacy-${kind}@example.com`;
    const subject = `legacy-${kind}-subject`;
    assert.equal((await adminPost("/v2/admin/console/link", { tenantId: tenant.tenantId, email, googleSub: subject })).status, 200);
    assert.equal((await adminPost("/v2/admin/console/oauth-login", { provider: "google", externalId: subject, email, emailVerified: true })).status, 200);
    const registry = await worker.fetch("https://console-accounts.test/v2/admin/ops/tenants", { headers: { "X-Admin-Key": ADMIN_KEY } });
    const registered = await registry.json() as { tenants: Array<{ tenantId: string; kind: string }> };
    assert.equal(registered.tenants.find(row => row.tenantId === tenant.tenantId)?.kind, kind);
    const detail = await worker.fetch(`https://console-accounts.test/v2/admin/ops/account?tenant=${tenant.tenantId}`, { headers: { "X-Admin-Key": ADMIN_KEY } });
    assert.equal(detail.status, 200);
    const account = await detail.json() as { account: { abuse: { eligible: boolean; exemption: string; verified: boolean } } };
    assert.equal(account.account.abuse.eligible, false);
    assert.equal(account.account.abuse.exemption, "operator");
    assert.equal(account.account.abuse.verified, true);
  }

  // A legacy self-serve staff account also receives the provider proof on its
  // first sign-in, rather than losing it while its old abuse state is empty.
  const staffCreated = await adminPost("/v2/tenants", { name: "Legacy staff", kind: "self_serve" });
  const staff = await staffCreated.json() as { tenantId: string };
  assert.equal((await adminPost("/v2/admin/console/link", { tenantId: staff.tenantId, email: "legacy-staff@camelai.com", googleSub: "legacy-staff-subject" })).status, 200);
  assert.equal((await adminPost("/v2/admin/console/oauth-login", { provider: "google", externalId: "legacy-staff-subject", email: "legacy-staff@camelai.com", emailVerified: true })).status, 200);
  const staffDetail = await worker.fetch(`https://console-accounts.test/v2/admin/ops/account?tenant=${staff.tenantId}`, { headers: { "X-Admin-Key": ADMIN_KEY } });
  assert.equal(staffDetail.status, 200);
  const staffAccount = await staffDetail.json() as { account: { abuse: { eligible: boolean; exemption: string; verified: boolean } } };
  assert.equal(staffAccount.account.abuse.eligible, false);
  assert.equal(staffAccount.account.abuse.exemption, "staff");
  assert.equal(staffAccount.account.abuse.verified, true);

  // 6. Security (F1 / R4): Unverified password pre-registration MUST NOT hijack OR DoS OAuth sign-in
  const victimPwSignup = await adminPost("/v2/admin/console/password-signup", {
    email: "victim@example.com",
    password: "attacker-chosen-password",
    name: "Pre-Hijack",
  });
  assert.equal(victimPwSignup.status, 201);
  const attackerAcct = (await victimPwSignup.json()) as { tenantId: string; apiKey: string };

  // Victim's Google sign-in succeeds with a clean, separate OAuth-only tenant (no hijack AND no 409 DoS!)
  const victimGoogleRes = await adminPost("/v2/admin/console/oauth-login", {
    provider: "google", emailVerified: true,
    externalId: "google-victim-real-id",
    email: "victim@example.com",
    login: "victim@example.com",
    name: "Real Victim",
  });
  assert.equal(victimGoogleRes.status, 200);
  const victimGoogle = (await victimGoogleRes.json()) as { tenantId: string; apiKey: string; created: boolean };
  assert.equal(victimGoogle.created, true);
  assert.notEqual(victimGoogle.tenantId, attackerAcct.tenantId, "Google OAuth must not link into attacker password tenant");
  assert.notEqual(victimGoogle.apiKey, attackerAcct.apiKey);

  // Victim's subsequent GitHub sign-in with the same verified email links to victim's Google tenant via oauth_email:
  const victimGithubRes = await adminPost("/v2/admin/console/oauth-login", {
    provider: "github", emailVerified: true,
    externalId: "github-victim-real-id",
    email: "VICTIM@EXAMPLE.COM",
    login: "realvictim",
    name: "Real Victim",
  });
  assert.equal(victimGithubRes.status, 200);
  const victimGithub = (await victimGithubRes.json()) as { tenantId: string; apiKey: string; created: boolean };
  assert.equal(victimGithub.created, false);
  assert.equal(victimGithub.tenantId, victimGoogle.tenantId, "GitHub OAuth must link to victim's verified OAuth tenant");
  assert.equal(victimGithub.apiKey, victimGoogle.apiKey);

  // Attacker's password login still only accesses attacker's own isolated tenant
  const attackerLoginRes = await adminPost("/v2/admin/console/password-login", {
    email: "victim@example.com",
    password: "attacker-chosen-password",
  });
  assert.equal(attackerLoginRes.status, 200);
  const attackerLogin = (await attackerLoginRes.json()) as { tenantId: string; apiKey: string };
  assert.equal(attackerLogin.tenantId, attackerAcct.tenantId);
  assert.equal(attackerLogin.apiKey, attackerAcct.apiKey);

  // 6b. Concurrent first-time OAuth logins for the same user MUST converge on one tenant + working key
  const [raceA, raceB] = await Promise.all([
    adminPost("/v2/admin/console/oauth-login", {
      provider: "google", emailVerified: true,
      externalId: "google-race-1",
      email: "race@example.com",
      name: "Race User",
    }),
    adminPost("/v2/admin/console/oauth-login", {
      provider: "google", emailVerified: true,
      externalId: "google-race-1",
      email: "race@example.com",
      name: "Race User",
    }),
  ]);
  assert.equal(raceA.status, 200);
  assert.equal(raceB.status, 200);
  const raceAJson = (await raceA.json()) as { tenantId: string; apiKey: string };
  const raceBJson = (await raceB.json()) as { tenantId: string; apiKey: string };
  assert.equal(raceAJson.tenantId, raceBJson.tenantId, "concurrent OAuth must resolve to same tenantId");
  assert.equal(raceAJson.apiKey, raceBJson.apiKey, "concurrent OAuth must return the winning tenant's key");
  const raceMe = await worker.fetch("https://console-accounts.test/v2/me", {
    headers: { Authorization: `Bearer ${raceBJson.apiKey}` },
  });
  assert.equal(raceMe.status, 200);
  assert.equal(((await raceMe.json()) as { tenantId: string }).tenantId, raceAJson.tenantId);

  // 7. Security (F1): Recycled GitHub usernames MUST NOT hijack existing accounts
  // 7a. Regular GitHub account (`devuser`, externalId 9001) cannot be hijacked by a new externalId reusing login `devuser`
  const recycledRegularRes = await adminPost("/v2/admin/console/oauth-login", {
    provider: "github", emailVerified: true,
    externalId: "9999001",
    email: "recycled-regular@example.com",
    login: "devuser",
    name: "Recycled Handle Attacker",
  });
  assert.equal(recycledRegularRes.status, 200);
  const recycledRegular = (await recycledRegularRes.json()) as { tenantId: string; created: boolean };
  assert.equal(recycledRegular.created, true);
  assert.notEqual(recycledRegular.tenantId, gh1.tenantId);

  // 7b. Admin-linked account (`MikeyS`, claimed once by externalId 7777) cannot be hijacked by a recycled handle
  const recycledLinkedRes = await adminPost("/v2/admin/console/oauth-login", {
    provider: "github", emailVerified: true,
    externalId: "9999777",
    email: "recycled-linked@example.com",
    login: "mikeys",
    name: "Recycled Admin-Link Attacker",
  });
  assert.equal(recycledLinkedRes.status, 200);
  const recycledLinked = (await recycledLinkedRes.json()) as { tenantId: string; created: boolean };
  assert.equal(recycledLinked.created, true);
  assert.notEqual(recycledLinked.tenantId, seeded.tenantId);
});
