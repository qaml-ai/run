import * as Layer from "effect/Layer";
import { verifyAdminHeader } from "../../auth.ts";
import { hashPassword, openSecret, randomId, sha256Hex, verifyPassword, vaultSecret } from "../../crypto.ts";
import { recordOpsTenantRegistration } from "../../ops-api.ts";
import { SELF_SERVE_INFRA_CREDIT_USD, normalizeSignupSource, recordSignupSourceOnce } from "../../ops-metadata.ts";
import { assertSignupEmailAllowed, claimSignupTenant, consumeSignupInvite, enforceAuthRateLimit, signupMode, verifyTurnstile } from "../../signup-guard.ts";
import { SELF_SERVE_STARTER_CREDIT_USD } from "../../starter-credit.ts";
import { getTenantStub, isScanLoginTenantId, legacyGithubMissingEmail } from "../../tenant-do.ts";
import { ApiError, type Env } from "../../types.ts";
import {
  claimV1Migrations,
  loadV1ExportIndex,
  loadV1ExportTenant,
  matchV1Tenants,
  planV1Migration,
  v1IdentityKeys,
  v1MatchesExcluded,
  v1MigrationEnabled,
  v1ProactiveIdentityKeys,
  type V1ClaimOutcome,
  type V1Match,
} from "../../v1-migration.ts";
import { route, type RouteInput } from "../routes.ts";
import { readJson, webJson } from "../support.ts";

// ---- 5. Console Accounts (DO-backed, zero Postgres, admin-authenticated for ingress) ----

const CONSOLE_ACCOUNTS_DO_NAME = "__console_accounts__";
const DUMMY_PASSWORD_HASH = "0".repeat(64);
const DUMMY_PASSWORD_SALT = "0".repeat(32);

function consoleAuthContext(raw: { ip?: unknown; asn?: unknown; hostname?: unknown } | undefined) {
  return {
    ip: typeof raw?.ip === "string" && raw.ip.length <= 64 ? raw.ip : "unknown",
    ...(typeof raw?.asn === "number" && Number.isInteger(raw.asn) && raw.asn >= 0 ? { asn: raw.asn } : {}),
    hostname: typeof raw?.hostname === "string" ? raw.hostname : "",
  };
}

function normalizeConsoleEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

async function selfServeSignupCredits(env: Env, email: string, tenantId: string) {
  const account = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).lookupConsoleAccount({
    identityKeys: [`email:${email}`, `oauth_email:${email}`], email, matchNormalizedEmail: true,
  });
  // Password and OAuth may reserve different tenants before either has saved its console account.
  // A separate, cross-provider reservation makes the grant retryable for just one tenant.
  const eligible = !account && await env.SIGNUP_GUARD_DO!.getByName("signup-starter-grants")
    .claimTenantIdentities([await sha256Hex(email)], tenantId) === tenantId;
  return {
    initialStarterCreditUsd: eligible ? SELF_SERVE_STARTER_CREDIT_USD : 0,
    initialInfraCreditUsd: SELF_SERVE_INFRA_CREDIT_USD,
  };
}

async function ensureTenantConsoleKey(
  env: Env,
  tenantId: string,
  displayName: string,
  existingSealedKey: string | null,
  credits: { initialStarterCreditUsd?: number; initialInfraCreditUsd?: number } = {},
): Promise<{ apiKey: string; sealedConsoleKey: string; rotated: boolean }> {
  const tenantStub = getTenantStub(env, tenantId);
  if (existingSealedKey) {
    const apiKey = await openSecret(existingSealedKey, vaultSecret(env));
    if (await tenantStub.verifyApiKey(await sha256Hex(apiKey))) {
      return { apiKey, sealedConsoleKey: existingSealedKey, rotated: false };
    }
  }
  const owner = getTenantStub(env, `__console_session_key__:${tenantId}`);
  const sealedConsoleKey = await owner.ensureConsoleSessionKey(tenantId, displayName, credits);
  return { apiKey: await openSecret(sealedConsoleKey, vaultSecret(env)), sealedConsoleKey, rotated: existingSealedKey !== null };
}

async function committedConsoleKey(
  env: Env,
  tenantId: string,
  key: Awaited<ReturnType<typeof ensureTenantConsoleKey>>,
  savedKey: string | null,
  previousKey?: string | null,
): Promise<string> {
  // An older directory may return the revoked key. The replacement already authenticates.
  if (!savedKey || savedKey === key.sealedConsoleKey || (key.rotated && savedKey === previousKey)) return key.apiKey;
  // Another login committed first. Only its key is handed out.
  const winner = await openSecret(savedKey, vaultSecret(env));
  return await getTenantStub(env, tenantId).verifyApiKey(await sha256Hex(winner)) ? winner : key.apiKey;
}

async function authConfig({ request, env }: RouteInput<"/v2/admin/console/auth-config">) {
  if (!verifyAdminHeader(env, request)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  return webJson({
    signupMode: signupMode(env),
    turnstileSiteKey: env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET ? env.TURNSTILE_SITE_KEY : null,
  });
}

async function oauthLogin({ request, env, fetch }: RouteInput<"/v2/admin/console/oauth-login">) {
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await readJson(request).catch(() => ({}))) as {
    provider?: unknown;
    emailVerified?: unknown;
    emailVerificationUnavailable?: unknown;
    verifiedEmails?: unknown;
    authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown };
    turnstileToken?: unknown;
    inviteCode?: unknown;
    externalId?: unknown;
    email?: unknown;
    login?: unknown;
    name?: unknown;
    signupSource?: unknown;
    ref?: unknown;
    from?: unknown;
  };
  const provider = body.provider === "github" || body.provider === "google" ? body.provider : null;
  const externalId = typeof body.externalId === "string" ? body.externalId.trim() : "";
  if (!provider || !externalId) {
    throw new ApiError(400, "invalid_request", "`provider` ('github' | 'google') and `externalId` are required");
  }
  const email = body.emailVerified === true ? normalizeConsoleEmail(body.email) : null;
  const verifiedEmails = provider === "github" && Array.isArray(body.verifiedEmails)
    ? body.verifiedEmails.map(normalizeConsoleEmail).filter((value): value is string => value !== null)
    : [];
  if (email && !verifiedEmails.includes(email)) verifiedEmails.push(email);
  const login = typeof body.login === "string" && body.login.trim() ? body.login.trim() : email;
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;
  const rawSource =
    body.signupSource && typeof body.signupSource === "object" && !Array.isArray(body.signupSource)
      ? (body.signupSource as { ref?: unknown; from?: unknown; referrer?: unknown })
      : body.ref !== undefined || body.from !== undefined
        ? { ref: body.ref, from: body.from }
        : null;
  const signupSource = rawSource ? normalizeSignupSource(rawSource) : null;

  const providerIdentity = `${provider}:${externalId}`;
  const identityKeys = [providerIdentity];
  if (email) identityKeys.push(`oauth_email:${email}`);
  // A legacy alias can be migrated only with matching provider-verified email.
  if (provider === "github" && login) identityKeys.push(`github_login:${login.toLowerCase()}`);
  if (email) identityKeys.push(`email:${email}`);
  const unclaimedGithubLogin = provider === "github" && login ? login.toLowerCase() : null;

  const accountsStub = getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
  // Keep the ownership check here as well as in TenantDO: a deferred directory
  // upgrade can still be running the old username-based lookup implementation.
  const byProvider = await accountsStub.lookupConsoleAccount({ identityKeys: [providerIdentity] });
  if (!byProvider && body.emailVerificationUnavailable === true) {
    throw new ApiError(503, "provider_verification_unavailable", "GitHub email verification is temporarily unavailable. New and legacy accounts require verified email. Please retry sign-in shortly.");
  }
  const byOAuthEmail = !byProvider && email
    ? await accountsStub.lookupConsoleAccount({ identityKeys: [`oauth_email:${email}`] })
    : null;
  // A password preclaim cannot block the email owner's OAuth signup. Its account
  // stays separate; only the verified OAuth namespace joins provider identities.
  let existing = byProvider ?? byOAuthEmail ?? await accountsStub.lookupConsoleAccount({ identityKeys, email, verifiedEmails, unclaimedGithubLogin, rejectPasswordLink: true });
  if (existing?.passwordHash && !byProvider) existing = null;
  if (existing && !byProvider && !byOAuthEmail) {
    const storedEmail = normalizeConsoleEmail(existing.email);
    if (!storedEmail && provider === "github") throw legacyGithubMissingEmail(existing);
    if (!storedEmail || !verifiedEmails.includes(storedEmail)) {
      throw new ApiError(409, "account_link_required", "This sign-in matches a legacy account. Verify that account's email address with the provider, or contact support to recover and link the account.");
    }
  }
  if (!existing) {
    if (!email || body.emailVerified !== true) {
      throw new ApiError(403, "verified_email_required", "Sign up with a GitHub or Google account with a verified primary email address.");
    }
    const context = consoleAuthContext(body.authContext);
    // No Turnstile here: GitHub and Google run their own bot checks when the account is created, and this path
    // already requires the provider's verified email. Turnstile guards the email and password forms only.
    await enforceAuthRateLimit(env, { kind: "signup", ...context });
    assertSignupEmailAllowed(env, email);
    if (signupMode(env) === "invite") await consumeSignupInvite(env, body.inviteCode, `oauth:${email}`);
  }
  // v1 accounts this verified sign-in proves (docs/V1_MIGRATION.md). Read before creating a tenant: a sign-in that
  // matches an excluded v1 account gets no starter grant. A new tenant is not created without that answer.
  let v1Matches: V1Match[] = [];
  if (v1MigrationEnabled(env)) {
    try {
      const index = await loadV1ExportIndex(env);
      if (index) v1Matches = matchV1Tenants(index, await v1IdentityKeys({ provider, externalId, verifiedEmails }));
    } catch (error) {
      if (!existing) throw new ApiError(503, "v1_migration_unavailable", "Account setup is temporarily unavailable. Please retry sign-in shortly.");
      console.warn({ code: "v1_migration_index_unavailable", message: error instanceof Error ? error.message : String(error) });
    }
  }
  const v1Excluded = v1MatchesExcluded(v1Matches);
  const tenantId = existing?.tenantId ?? await claimSignupTenant(env, { kind: "oauth", email: email!, provider, externalId }, randomId("tnt", 8));
  const displayName = name || login || email || `${provider}-${externalId}`;
  const grantSignupCredit = !existing && !v1Excluded;
  if (!existing && signupSource) {
    // Recorded before the account exists: a failure fails this sign-up before anything is committed, and the
    // console's retry redoes the whole thing. Nothing here is swallowed.
    await recordSignupSourceOnce(env, tenantId, signupSource);
  }
  const consoleKey = await ensureTenantConsoleKey(
    env,
    tenantId,
    displayName,
    existing?.sealedConsoleKey ?? null,
    grantSignupCredit ? await selfServeSignupCredits(env, email!, tenantId) : {},
  );
  if (!existing || (email && body.emailVerified === true)) {
    await getTenantStub(env, tenantId).configureAbuseIdentity({
      kind: "self_serve", email, verified: body.emailVerified === true, provider, existingOnly: Boolean(existing),
    });
  }
  // Existing aliases are migration metadata. Never write them during OAuth:
  // an older directory's upsert could transfer another account's username.
  let saveEmail = email;
  let saveOAuthEmail = email;
  if (email) {
    try {
      const emailOwner = await accountsStub.lookupConsoleAccount({ identityKeys: [`email:${email}`], email });
      if (emailOwner && emailOwner.id !== existing?.id) {
        saveEmail = null;
        console.warn({ code: "oauth_email_identity_conflict", message: "Stable provider sign-in retained; conflicting email link skipped" });
      }
    } catch {
      saveEmail = null;
      console.warn({ code: "oauth_email_link_unavailable", message: "Stable provider sign-in retained; email link lookup unavailable" });
    }
  }
  if (byProvider && email) {
    try {
      const owner = await accountsStub.lookupConsoleAccount({ identityKeys: [`oauth_email:${email}`] });
      if (owner && owner.id !== byProvider.id) saveOAuthEmail = null;
    } catch { saveOAuthEmail = null; }
  }
  const saveIdentityKeys = [providerIdentity, ...(saveOAuthEmail ? [`oauth_email:${saveOAuthEmail}`] : []), ...(saveEmail ? [`email:${saveEmail}`] : [])];
  if (existing && !byProvider && existing.email) saveIdentityKeys.push(`email:${normalizeConsoleEmail(existing.email)!}`);
  const saved = await accountsStub.saveConsoleAccount({
    accountId: existing?.id,
    tenantId,
    identityKeys: saveIdentityKeys,
    verifiedEmails: body.emailVerificationUnavailable === true ? undefined : verifiedEmails,
    email: saveEmail,
    login,
    name,
    sealedConsoleKey: consoleKey.sealedConsoleKey,
    replaceConsoleKey: consoleKey.rotated,
    previousSealedConsoleKey: existing?.sealedConsoleKey,
    unclaimedGithubLogin,
    rejectPasswordLink: true,
  });
  let resolvedApiKey: string;
  if (saved.tenantId === tenantId) {
    resolvedApiKey = await committedConsoleKey(env, tenantId, consoleKey, saved.sealedConsoleKey, existing?.sealedConsoleKey);
  } else {
    const ensured = await ensureTenantConsoleKey(env, saved.tenantId, saved.name ?? displayName, saved.sealedConsoleKey);
    resolvedApiKey = ensured.apiKey;
    if (!saved.sealedConsoleKey || ensured.rotated) {
      const updated = await accountsStub.saveConsoleAccount({
        accountId: saved.id,
        tenantId: saved.tenantId,
        identityKeys: saveIdentityKeys,
        sealedConsoleKey: ensured.sealedConsoleKey,
        replaceConsoleKey: ensured.rotated,
        previousSealedConsoleKey: saved.sealedConsoleKey,
      });
      resolvedApiKey = await committedConsoleKey(env, saved.tenantId, ensured, updated.sealedConsoleKey, saved.sealedConsoleKey);
    }
  }
  await recordOpsTenantRegistration(env, {
    tenantId: saved.tenantId,
    name: saved.name ?? displayName,
    // A sign-in must not reclassify an operator-created account as self-serve.
    ...(!existing ? { kind: "self_serve" as const } : {}),
    signIn: provider,
    email: saved.email ?? email,
    login: saved.login,
    ...(saved.created && signupSource ? { signupSource } : {}),
  });
  let v1Migration: V1ClaimOutcome[] = [];
  if (v1Matches.length) {
    try {
      v1Migration = await claimV1Migrations(env, { v2Tenant: saved.tenantId, matches: v1Matches, fetchSelf: fetch });
    } catch (error) {
      // The claim keeps its row and released its lease: the next sign-in retries what is left. Sign-in proceeds.
      console.error({ code: "v1_migration_failed", tenantId: saved.tenantId, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return webJson({
    tenantId: saved.tenantId,
    apiKey: resolvedApiKey,
    ...(v1Migration.some(outcome => outcome.result === "migrated") ? { v1Migrated: true } : {}),
    email: saved.email ?? email,
    login: saved.login,
    name: saved.name,
    created: saved.created,
    existingByProvider: Boolean(byProvider),
    ...(body.emailVerificationUnavailable === true && byProvider?.providerVerifiedEmails?.length
      ? { previouslyVerifiedEmails: byProvider.providerVerifiedEmails }
      : {}),
  });
}

async function passwordSignup({ request, env }: RouteInput<"/v2/admin/console/password-signup">) {
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  if (signupMode(env) === "oauth_only") {
    throw new ApiError(403, "oauth_signup_required", "Create your account with GitHub or Google. Existing accounts can still sign in with email and password.");
  }
  const body = (await readJson(request).catch(() => ({}))) as {
    email?: unknown;
    authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown };
    turnstileToken?: unknown;
    inviteCode?: unknown;
    password?: unknown;
    name?: unknown;
    signupSource?: unknown;
    ref?: unknown;
    from?: unknown;
  };
  const email = normalizeConsoleEmail(body.email);
  if (!email) {
    throw new ApiError(400, "invalid_email", "Enter a valid email address");
  }
  assertSignupEmailAllowed(env, email);
  const context = consoleAuthContext(body.authContext);
  await verifyTurnstile(env, { ...context, token: body.turnstileToken, action: "signup" });
  await enforceAuthRateLimit(env, { kind: "signup", ...context });
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < 8 || password.length > 256) {
    throw new ApiError(400, "invalid_password", "Password must be between 8 and 256 characters");
  }
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : null;
  const rawSource =
    body.signupSource && typeof body.signupSource === "object" && !Array.isArray(body.signupSource)
      ? (body.signupSource as { ref?: unknown; from?: unknown; referrer?: unknown })
      : body.ref !== undefined || body.from !== undefined
        ? { ref: body.ref, from: body.from }
        : null;
  const signupSource = rawSource ? normalizeSignupSource(rawSource) : null;

  const accountsStub = getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
  const existing = await accountsStub.lookupConsoleAccount({ identityKeys: [`email:${email}`], email });
  if (existing) {
    throw new ApiError(409, "email_exists", "An account with this email already exists");
  }

  // The typed email can disqualify a grant. It never proves ownership for a migration or account link.
  let v1Excluded = false;
  if (v1MigrationEnabled(env)) {
    try {
      const index = await loadV1ExportIndex(env);
      v1Excluded = !!index && v1MatchesExcluded(matchV1Tenants(index, [`email:${email}`]));
    } catch {
      throw new ApiError(503, "v1_migration_unavailable", "Account setup is temporarily unavailable. Please retry sign-up shortly.");
    }
  }
  if (signupMode(env) === "invite") await consumeSignupInvite(env, body.inviteCode, `email:${email}`);
  const { hash, salt } = await hashPassword(password);
  const tenantId = await claimSignupTenant(env, { kind: "password", email }, randomId("tnt", 8));
  if (signupSource) {
    // Recorded before the account exists: a failure fails this sign-up before anything is committed, and the
    // console's retry redoes the whole thing. Nothing here is swallowed.
    await recordSignupSourceOnce(env, tenantId, signupSource);
  }
  const { apiKey, sealedConsoleKey } = await ensureTenantConsoleKey(
    env,
    tenantId,
    name || email,
    null,
    v1Excluded ? {} : await selfServeSignupCredits(env, email, tenantId),
  );
  await getTenantStub(env, tenantId).configureAbuseIdentity({ kind: "self_serve", email, verified: false, provider: "password" });
  const saved = await accountsStub.saveConsoleAccount({
    tenantId,
    identityKeys: [`email:${email}`],
    email,
    login: email,
    name,
    passwordHash: hash,
    passwordSalt: salt,
    sealedConsoleKey,
    requireNewEmail: true,
  });
  await recordOpsTenantRegistration(env, {
    tenantId: saved.tenantId,
    name: saved.name ?? email,
    kind: "self_serve",
    signIn: "email",
    email: saved.email,
    login: saved.login,
    ...(signupSource ? { signupSource } : {}),
  });
  return webJson(
    {
      tenantId: saved.tenantId,
      apiKey,
      email: saved.email,
      login: saved.login,
      name: saved.name,
      created: true,
    },
    201,
  );
}

async function passwordLogin({ request, env }: RouteInput<"/v2/admin/console/password-login">) {
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await readJson(request).catch(() => ({}))) as { email?: unknown; password?: unknown; authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown }; turnstileToken?: unknown };
  const email = normalizeConsoleEmail(body.email);
  const context = consoleAuthContext(body.authContext);
  await verifyTurnstile(env, { ...context, token: body.turnstileToken, action: "signin" });
  await enforceAuthRateLimit(env, { kind: "signin", ...context });
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || !password || password.length > 256) {
    throw new ApiError(401, "unauthorized", "Wrong email or password");
  }

  const accountsStub = getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
  const existing = await accountsStub.lookupConsoleAccount({ identityKeys: [`email:${email}`], email });
  const ok = existing?.passwordHash && existing?.passwordSalt
    ? await verifyPassword(password, existing.passwordHash, existing.passwordSalt)
    : (await verifyPassword(password, DUMMY_PASSWORD_HASH, DUMMY_PASSWORD_SALT), false);

  if (!existing || !ok) {
    if (email) await enforceAuthRateLimit(env, { kind: "signin", ...context, account: email, failed: true });
    throw new ApiError(401, "unauthorized", "Wrong email or password");
  }

  const consoleKey = await ensureTenantConsoleKey(
    env,
    existing.tenantId,
    existing.name || existing.email || existing.tenantId,
    existing.sealedConsoleKey,
  );
  let resolvedApiKey = consoleKey.apiKey;
  if (!existing.sealedConsoleKey || consoleKey.rotated) {
    const saved = await accountsStub.saveConsoleAccount({
      accountId: existing.id,
      tenantId: existing.tenantId,
      identityKeys: [`email:${email}`],
      sealedConsoleKey: consoleKey.sealedConsoleKey,
      replaceConsoleKey: consoleKey.rotated,
      previousSealedConsoleKey: existing.sealedConsoleKey,
    });
    resolvedApiKey = await committedConsoleKey(env, existing.tenantId, consoleKey, saved.sealedConsoleKey, existing.sealedConsoleKey);
  }
  return webJson({
    tenantId: existing.tenantId,
    apiKey: resolvedApiKey,
    email: existing.email,
    login: existing.login ?? existing.email,
    name: existing.name,
  });
}

async function linkConsoleAccount({ request, env }: RouteInput<"/v2/admin/console/link">) {
  if (!verifyAdminHeader(env, request)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await readJson(request).catch(() => ({}))) as {
    tenantId?: unknown;
    email?: unknown;
    githubLogin?: unknown;
    githubId?: unknown;
    googleSub?: unknown;
    name?: unknown;
  };
  const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
  if (!tenantId) {
    throw new ApiError(400, "invalid_request", "`tenantId` is required");
  }
  if (isScanLoginTenantId(tenantId)) {
    throw new ApiError(403, "forbidden", "Scan accounts cannot be linked to console identities");
  }
  const email = normalizeConsoleEmail(body.email);
  const githubLogin = typeof body.githubLogin === "string" && body.githubLogin.trim() ? body.githubLogin.trim() : null;
  const githubId = typeof body.githubId === "string" && body.githubId.trim() ? body.githubId.trim() : null;
  const googleSub = typeof body.googleSub === "string" && body.googleSub.trim() ? body.googleSub.trim() : null;
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;

  const identityKeys: string[] = [];
  if (email) identityKeys.push(`email:${email}`);
  if (githubLogin) identityKeys.push(`github_login:${githubLogin.toLowerCase()}`);
  if (githubId) identityKeys.push(`github:${githubId}`);
  if (googleSub) identityKeys.push(`google:${googleSub}`);
  if (identityKeys.length === 0) {
    throw new ApiError(400, "invalid_request", "Provide at least one of `email`, `githubLogin`, `githubId`, or `googleSub`");
  }

  const targetProfile = await getTenantStub(env, tenantId).getProfile();
  if (!targetProfile) {
    throw new ApiError(404, "tenant_not_found", `Tenant '${tenantId}' not found`);
  }

  const { sealedConsoleKey } = await ensureTenantConsoleKey(env, tenantId, name || targetProfile.name, null);
  const linked = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).linkConsoleAccountToTenant({
    tenantId,
    identityKeys,
    email,
    login: githubLogin ?? email,
    name: name ?? targetProfile.name,
    sealedConsoleKey,
  });
  await recordOpsTenantRegistration(env, {
    tenantId,
    name: name ?? targetProfile.name,
    signIn: githubLogin || githubId ? "github" : googleSub ? "google" : email ? "email" : null,
    email,
    login: githubLogin ?? email,
    createdAt: targetProfile.createdAt,
  });
  return webJson({ ok: true, ...linked });
}

// ---- v1 account migration (worker/src/v1-migration.ts, docs/V1_MIGRATION.md) ----

// "Link a previous camelRun account": the console proves another provider identity while signed in; the same claim
// runs into the signed-in tenant. Only stable provider ids and provider-verified emails match, never a username.
async function linkV1Account({ request, env, fetch }: RouteInput<"/v2/admin/console/v1-link">) {
  if (!verifyAdminHeader(env, request)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  if (!v1MigrationEnabled(env)) throw new ApiError(409, "v1_migration_off", "Linking previous camelRun accounts is not enabled on this deployment.");
  const body = (await readJson(request).catch(() => ({}))) as { tenantId?: unknown; provider?: unknown; externalId?: unknown; verifiedEmails?: unknown };
  const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
  const provider = body.provider === "github" || body.provider === "google" ? body.provider : null;
  const externalId = typeof body.externalId === "string" ? body.externalId.trim() : "";
  if (!tenantId || !provider || !externalId) throw new ApiError(400, "invalid_request", "`tenantId`, `provider` and `externalId` are required");
  if (!(await getTenantStub(env, tenantId).getProfile())) throw new ApiError(404, "tenant_not_found", "Tenant not found");
  const verifiedEmails = Array.isArray(body.verifiedEmails)
    ? body.verifiedEmails.map(normalizeConsoleEmail).filter((value): value is string => value !== null)
    : [];
  const index = await loadV1ExportIndex(env);
  const matches = index ? matchV1Tenants(index, await v1IdentityKeys({ provider, externalId, verifiedEmails })) : [];
  const outcomes = matches.length ? await claimV1Migrations(env, { v2Tenant: tenantId, matches, fetchSelf: fetch }) : [];
  // Excluded accounts look the same as no match to the person.
  const visible = outcomes.filter(outcome => outcome.result !== "excluded");
  return webJson({ matched: visible.length, results: visible.map(outcome => outcome.result) });
}

async function v1MigrationTarget(env: Env, keys: string[]): Promise<string | null> {
  if (!keys.length) return null;
  const account = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).lookupConsoleAccount({ identityKeys: keys });
  return account?.tenantId ?? null;
}

// Dry run: what claiming this v1 account would migrate, and into which v2 tenant. Changes nothing.
async function previewV1Migration({ request, env, params }: RouteInput<"/v2/admin/ops/v1-migration/:v1tenant">) {
  if (!verifyAdminHeader(env, request)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  const v1Tenant = params.v1tenant;
  const record = await loadV1ExportTenant(env, v1Tenant);
  if (!record) throw new ApiError(404, "not_found", `No v1 export for '${v1Tenant}'`);
  const claim = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).getV1Migration(v1Tenant);
  return webJson({
    v1Tenant,
    status: record.status,
    staff: record.staff === true,
    claim,
    existingV2Tenant: await v1MigrationTarget(env, v1ProactiveIdentityKeys(record)),
    plan: await planV1Migration(record, env),
  }, 200, { "Cache-Control": "no-store" });
}

// Runs the claim for a named v1 account: into `v2TenantId`, else the v2 account its provider identity already
// signs in to, else a new tenant linked to that identity (so the owner's first sign-in lands in it).
async function migrateV1Account({ request, env, fetch, params }: RouteInput<"/v2/admin/ops/v1-migration/:v1tenant">) {
  if (!verifyAdminHeader(env, request)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  const v1Tenant = params.v1tenant;
  const body = (await readJson(request).catch(() => ({}))) as { v2TenantId?: unknown };
  const record = await loadV1ExportTenant(env, v1Tenant);
  if (!record) throw new ApiError(404, "not_found", `No v1 export for '${v1Tenant}'`);
  if (record.status !== "eligible") throw new ApiError(409, "v1_account_not_eligible", `v1 account '${v1Tenant}' is ${record.status}`);
  const keys = v1ProactiveIdentityKeys(record);
  let v2Tenant = typeof body.v2TenantId === "string" && body.v2TenantId.trim() ? body.v2TenantId.trim() : await v1MigrationTarget(env, keys);
  let created = false;
  if (v2Tenant) {
    if (!(await getTenantStub(env, v2Tenant).getProfile())) throw new ApiError(404, "tenant_not_found", `Tenant '${v2Tenant}' not found`);
  } else {
    const providerKeys = keys.filter(key => key.startsWith("google:") || key.startsWith("github:"));
    if (!providerKeys.length) {
      throw new ApiError(409, "v1_account_needs_sign_in", "This v1 account has no provider identity to link; it is claimed when its owner signs in with a verified email.");
    }
    v2Tenant = randomId("tnt", 8);
    const displayName = record.identity.githubLogin ?? v1Tenant;
    const verifiedEmail = record.identity.emails.find(e => e.source === "google")?.email.toLowerCase() ?? null;
    const { sealedConsoleKey } = await ensureTenantConsoleKey(env, v2Tenant, displayName, null, { initialInfraCreditUsd: SELF_SERVE_INFRA_CREDIT_USD });
    await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).linkConsoleAccountToTenant({
      tenantId: v2Tenant, identityKeys: keys, email: verifiedEmail, login: record.identity.githubLogin ?? verifiedEmail, name: displayName, sealedConsoleKey,
    });
    await recordOpsTenantRegistration(env, {
      tenantId: v2Tenant, name: displayName, kind: "self_serve",
      signIn: record.identity.googleSub ? "google" : "github", email: verifiedEmail, login: record.identity.githubLogin ?? verifiedEmail,
    });
    created = true;
  }
  const outcomes = await claimV1Migrations(env, {
    v2Tenant,
    matches: [{ v1Tenant, matchedBy: "operator", status: "eligible" }],
    fetchSelf: fetch,
  });
  return webJson({ v1Tenant, v2Tenant, created, outcomes });
}

export const consoleRoutes = Layer.mergeAll(
  route("POST", "/v2/admin/console/auth-config", authConfig),
  route("POST", "/v2/admin/console/oauth-login", oauthLogin),
  route("POST", "/v2/admin/console/password-signup", passwordSignup),
  route("POST", "/v2/admin/console/password-login", passwordLogin),
  route("POST", "/v2/admin/console/link", linkConsoleAccount),
  route("POST", "/v2/admin/console/v1-link", linkV1Account),
  route("GET", "/v2/admin/ops/v1-migration/:v1tenant", previewV1Migration),
  route("POST", "/v2/admin/ops/v1-migration/:v1tenant", migrateV1Account),
);
