/**
 * Security review R2 (2026-12-08): `POST /v2/admin/console/oauth-login` returns the account's console API key, so with
 * `CONSOLE_OAUTH_PROOF=required` the admin key alone cannot sign in as anyone: the identity is read from the provider's
 * proof (a Google ID token verified against Google's keys, or a GitHub access token checked at GitHub), never from the
 * request body.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { unstable_startWorker } from "wrangler";

const ADMIN_KEY = "test-admin-secret-console-oauth-proof";
const GOOGLE = "https://google.proof.test";
const GITHUB = "https://github-api.proof.test";
const CLIENT_ID = "console-client.apps.googleusercontent.com";
const GH_CLIENT = "console-github-client";
const GH_SECRET = "console-github-secret";

test("console OAuth sign-in requires the provider's proof and takes the identity from it", { timeout: 120_000 }, async t => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "google-kid", alg: "RS256", use: "sig" };
  const githubTokens = new Map<string, { id: number; login: string; name: string; emails: Array<{ email: string; primary: boolean; verified: boolean }> }>();
  let githubDown = false;
  // Tokens GitHub issued to some other OAuth app: /user answers for them, our app's token check does not.
  const foreignTokens = new Set<string>();
  const outbound = async (request: Request) => {
    const url = new URL(request.url);
    if (url.origin === GOOGLE && url.pathname === "/.well-known/openid-configuration") return Response.json({ jwks_uri: `${GOOGLE}/certs` });
    if (url.origin === GOOGLE && url.pathname === "/certs") return Response.json({ keys: [jwk] });
    if (url.origin === GITHUB) {
      if (githubDown) return new Response("unavailable", { status: 503 });
      if (url.pathname === `/applications/${GH_CLIENT}/token` && request.method === "POST") {
        if (request.headers.get("authorization") !== `Basic ${btoa(`${GH_CLIENT}:${GH_SECRET}`)}`) return Response.json({}, { status: 401 });
        const token = ((await request.json()) as { access_token: string }).access_token;
        const user = githubTokens.get(token);
        if (!user || foreignTokens.has(token)) return Response.json({ message: "Not Found" }, { status: 404 });
        return Response.json({ app: { client_id: GH_CLIENT }, user: { id: user.id, login: user.login } });
      }
      const user = githubTokens.get(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
      if (!user) return Response.json({ message: "Bad credentials" }, { status: 401 });
      if (url.pathname === "/user") return Response.json({ id: user.id, login: user.login, name: user.name });
      if (url.pathname === "/user/emails") return Response.json(user.emails);
    }
    return new Response("unexpected outbound request", { status: 599 });
  };

  const dir = mkdtempSync(join(tmpdir(), "camelrun-console-oauth-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "console-oauth-proof-test",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      SIGNUP_MODE: "open", AUTH_RATE_LIMIT_ENABLED: "false", ADMIN_SECRET: ADMIN_KEY, VAULT_SECRET: "test-vault-secret-console-oauth-proof",
      CAMELFS_URL: "http://127.0.0.1:9", CONSOLE_OAUTH_PROOF: "required", GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_ISSUER: GOOGLE,
      GITHUB_API_URL: GITHUB, GITHUB_CLIENT_ID: GH_CLIENT, GITHUB_CLIENT_SECRET: GH_SECRET,
    },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" }, { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "VoiceCallDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", inspector: false, server: { hostname: "127.0.0.1", port: 0 }, outboundService: outbound },
  });
  t.after(() => worker.dispose());

  const login = (body: Record<string, unknown>) => worker.fetch("https://console-oauth-proof.test/v2/admin/console/oauth-login", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const refused = async (response: Awaited<ReturnType<typeof login>>, status: number, code: string) => {
    assert.equal(response.status, status, await response.clone().text());
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, code);
  };
  const idToken = (claims: Record<string, unknown>, opts: { audience?: string; issuedAt?: number; issuer?: string } = {}) =>
    new SignJWT({ email_verified: true, azp: opts.audience ?? CLIENT_ID, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "google-kid" })
      .setIssuer(opts.issuer ?? GOOGLE).setAudience(opts.audience ?? CLIENT_ID)
      .setIssuedAt(opts.issuedAt ?? Math.floor(Date.now() / 1000)).setExpirationTime("1h").sign(privateKey);

  // 1. Google: the account is the ID token's subject and address, whatever the body claims.
  const victimToken = await idToken({ sub: "victim-sub", email: "victim@example.com", name: "Victim" });
  const victim = await login({ provider: "google", proof: { googleIdToken: victimToken } });
  assert.equal(victim.status, 200, await victim.clone().text());
  const victimSession = await victim.json() as { tenantId: string; apiKey: string; email: string };
  assert.equal(victimSession.email, "victim@example.com");
  assert.match(victimSession.apiKey, /^cr_live_/);

  // 2. The admin key alone (the leaked-ADMIN_SECRET attack) cannot sign in as the victim: no proof, someone else's
  //    proof with the victim's claims, or a forged/old/foreign token are all refused, and no key comes back.
  const victimClaims = { provider: "google", externalId: "victim-sub", email: "victim@example.com", emailVerified: true };
  await refused(await login(victimClaims), 401, "provider_proof_required");
  const attackerToken = await idToken({ sub: "attacker-sub", email: "attacker@example.com" });
  await refused(await login({ ...victimClaims, proof: { googleIdToken: attackerToken } }), 403, "provider_proof_invalid");
  await refused(await login({ ...victimClaims, proof: { googleIdToken: await idToken({ sub: "victim-sub", email: "victim@example.com" }, { audience: "another-client" }) } }), 403, "provider_proof_invalid");
  await refused(await login({ ...victimClaims, proof: { googleIdToken: await idToken({ sub: "victim-sub", email: "victim@example.com" }, { issuedAt: Math.floor(Date.now() / 1000) - 3600 }) } }), 403, "provider_proof_invalid");
  await refused(await login({ ...victimClaims, proof: { googleIdToken: await idToken({ sub: "victim-sub", email: "victim@example.com" }, { issuer: "https://accounts.evil.test" }) } }), 403, "provider_proof_invalid");
  await refused(await login({ ...victimClaims, proof: { googleIdToken: await idToken({ sub: "victim-sub", email: "victim@example.com", email_verified: false }) } }), 403, "provider_proof_invalid");
  const unsigned = victimToken.split(".").slice(0, 2).join(".") + ".";
  await refused(await login({ ...victimClaims, proof: { googleIdToken: unsigned } }), 403, "provider_proof_invalid");
  await refused(await login({ ...victimClaims, proof: { githubAccessToken: "wrong-provider" } }), 403, "provider_proof_invalid");
  // An attacker's own valid proof signs the attacker in, as the attacker, even with the victim's email in the body.
  const attacker = await login({ provider: "google", email: "victim@example.com", emailVerified: true, proof: { googleIdToken: attackerToken } });
  assert.equal(attacker.status, 200, await attacker.clone().text());
  const attackerSession = await attacker.json() as { tenantId: string; email: string };
  assert.equal(attackerSession.email, "attacker@example.com");
  assert.notEqual(attackerSession.tenantId, victimSession.tenantId);
  // The victim's real proof still signs the victim in to the same account.
  const again = await login({ provider: "google", proof: { googleIdToken: victimToken } });
  assert.equal(((await again.json()) as { tenantId: string }).tenantId, victimSession.tenantId);

  // 3. GitHub: the identity is what GitHub says for the token.
  githubTokens.set("gho_octocat", { id: 4242, login: "octocat", name: "The Octocat",
    emails: [{ email: "octocat@example.com", primary: true, verified: true }] });
  const octocat = await login({ provider: "github", externalId: "4242", proof: { githubAccessToken: "gho_octocat" } });
  assert.equal(octocat.status, 200, await octocat.clone().text());
  const octocatSession = await octocat.json() as { tenantId: string; login: string; email: string };
  assert.deepEqual([octocatSession.login, octocatSession.email], ["octocat", "octocat@example.com"]);
  await refused(await login({ provider: "github", externalId: "4242", proof: { githubAccessToken: "gho_made_up" } }), 403, "provider_proof_invalid");
  githubTokens.set("gho_other", { id: 7, login: "other", name: "Other", emails: [] });
  await refused(await login({ provider: "github", externalId: "4242", proof: { githubAccessToken: "gho_other" } }), 403, "provider_proof_invalid");
  await refused(await login({ provider: "github", externalId: "4242", email: "octocat@example.com", emailVerified: true }), 401, "provider_proof_required");
  // A real token for the same person, issued to another OAuth app (a third-party app the victim authorized): refused.
  githubTokens.set("gho_other_app", { id: 4242, login: "octocat", name: "The Octocat", emails: [{ email: "octocat@example.com", primary: true, verified: true }] });
  foreignTokens.add("gho_other_app");
  await refused(await login({ provider: "github", proof: { githubAccessToken: "gho_other_app" } }), 403, "provider_proof_invalid");
  // A GitHub outage is retryable, not a refusal.
  githubDown = true;
  await refused(await login({ provider: "github", proof: { githubAccessToken: "gho_octocat" } }), 503, "provider_verification_unavailable");
});
