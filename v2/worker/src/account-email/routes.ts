import { consoleEmailNext } from "../../../shared/account-email.ts";
import type { Context, Hono } from "hono";
import { hashPassword, openSecret, sha256Hex, vaultKeys, verifyPassword } from "../crypto.ts";
import { validAddress } from "../email/validation.ts";
import { emailConfigured } from "../email/index.ts";
import type { AccountEmailRouteHelpers } from "../index.ts";
import { consoleKeyCurrent } from "../console-key.ts";
import { memberSession } from "../console-teams.ts";
import { apiError, logEvent } from "../lib/reliable.ts";
import { enforceAuthRateLimit, verifyTurnstile } from "../signup-guard.ts";
import { teamsEnabled } from "../teams.ts";
import type { PasswordAccount } from "../tenant/account-email.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import type { Env } from "../types.ts";
import { limitEmailRedemption, limitEmailRequest, limitEmailRequestIp } from "./limits.ts";
import { deliverAccountEmail, directory, prepareEmailLink, queueAccountEmail, queueWelcomeEmail, sendForgotEmail } from "./send.ts";
import { accountForInvite, joinOnVerified, pendingInviteFor } from "./teams.ts";
import { emailTokenHash } from "./tokens.ts";

type Ctx = Context<{ Bindings: Env }>;
type Body = {
  tenantId?: string; accountId?: string; apiKey?: string; email?: string; provider?: string;
  token?: unknown; teamInvite?: unknown; signupAccountId?: unknown; password?: unknown; turnstileToken?: unknown; next?: unknown;
  currentPassword?: unknown; issuedAt?: unknown;
  authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown };
};

function unavailable(unavailableReason?: "updating") {
  return apiError("account_email_unavailable", "account_email_unavailable", { unavailableReason });
}

function newPassword(value: unknown) {
  if (typeof value !== "string" || value.length < 8 || value.length > 256) throw apiError("invalid_password", "invalid_password");
  return value;
}

async function cookieStatus(env: Env, body: Body) {
  if (!body.tenantId) throw apiError("unauthorized", "missing_session");
  if (body.provider === "github" || body.provider === "google") {
    return { accountId: body.accountId, email: body.email ?? null, method: body.provider, verified: true, sentAt: null };
  }
  const status = await directory(env).accountEmailStatus({ tenantId: body.tenantId, accountId: body.accountId, email: body.email });
  if (!status) throw apiError("account_not_found", "account_not_found");
  return status;
}

export function registerAccountEmailRoutes(app: Hono<{ Bindings: Env }>, helpers: AccountEmailRouteHelpers) {
  const { adminRoute, readOptionalJson, consoleAuthContext, normalizeConsoleEmail, ensureTenantConsoleKey } = helpers;
  async function finishPasswordRotation(env: Env, account: PasswordAccount, notBefore: number) {
    const { id, tenantId, name, email, sealedConsoleKey } = account;
    const legacy = !teamsEnabled(env);
    let apiKey: string | undefined;
    try {
      const sealed = await directory(env).finishAccountSessionsEnd({ accountId: id, tenantId, notBefore });
      if (legacy && sealed) apiKey = await openSecret(sealed, vaultKeys(env));
    } catch {
      // The password transaction scheduled a retry. Keep the browser signed in during a key-owner upgrade.
      logEvent("account_sessions_end_retry");
      if (legacy && tenantId) apiKey = (await ensureTenantConsoleKey(env, tenantId, name || email || tenantId, sealedConsoleKey)).apiKey;
    }
    if (legacy && !apiKey) throw apiError("account_changed", "account_changed");
    return apiKey;
  }
  function requestEmail(raw: unknown) {
    const email = normalizeConsoleEmail(raw);
    if (!validAddress(email)) throw apiError("invalid_email", "invalid_email");
    return email;
  }
  const post = (path: string, handler: (c: Ctx, body: Body, auth: ReturnType<typeof consoleAuthContext>) => Promise<Response>) => {
    app.post(`/v2/admin/console/account-email/${path}`, adminRoute(async c => {
      const body = await readOptionalJson<Body>(c);
      try {
        return await handler(c, body, consoleAuthContext(body.authContext));
      } catch (error) {
        if (isMissingRpcMethod(error)) throw unavailable("updating");
        throw error;
      }
    }));
  };

  post("status", async (c, body) => {
    try {
      const { email, method, verified, sentAt } = await cookieStatus(c.env, body);
      return c.json({ email, method, verified, sentAt, canSend: !verified && emailConfigured(c.env) });
    } catch (error) {
      if (!isMissingRpcMethod(error, "accountEmailStatus")) throw error;
      return c.json({ email: body.email ?? null, method: "password", verified: false, canSend: false, sentAt: null });
    }
  });

  post("resend", async (c, body, auth) => {
    let email: string | undefined;
    let accountId: string | undefined;
    if (body.tenantId || body.accountId || body.apiKey) {
      const key = body.tenantId && body.apiKey && await getTenantStub(c.env, body.tenantId).verifyApiKey(await sha256Hex(body.apiKey));
      if (!key || key.tenantId !== body.tenantId || key.accountId !== body.accountId) {
        throw apiError("unauthorized", "invalid_session");
      }
      const account = await cookieStatus(c.env, body);
      if (account.verified) throw apiError("email_already_verified", "email_already_verified");
      if (!account.email || !account.accountId) throw apiError("account_not_found", "account_not_found");
      email = account.email;
      accountId = account.accountId;
    } else if (body.teamInvite === undefined) {
      email = requestEmail(body.email);
    }
    await limitEmailRequestIp(c.env, auth.ip);
    if (!email) {
      // Invite resends take their address only from the capability, after counting the IP.
      if (!emailConfigured(c.env)) throw unavailable();
      const account = typeof body.teamInvite === "string" && body.teamInvite && await accountForInvite(c.env, body.teamInvite);
      if (!account) return c.json({ sent: true }, 202);
      email = account.email;
      accountId = account.accountId;
    } else if (!accountId) {
      await verifyTurnstile(c.env, { ...auth, token: body.turnstileToken, action: "verify_resend" });
    }
    await limitEmailRequest(c.env, "verify", email);
    if (!emailConfigured(c.env)) throw unavailable();
    const render = await prepareEmailLink(c.env, auth.hostname || new URL(c.req.url).hostname, { accountId, email, purpose: "verify" });
    if (render) queueAccountEmail(c.executionCtx, "verify", async () => deliverAccountEmail(c.env, "verify", await render()));
    else if (body.tenantId) {
      if ((await cookieStatus(c.env, body)).verified) throw apiError("email_already_verified", "email_already_verified");
      throw apiError("account_changed", "account_changed");
    }
    return c.json({ sent: true, ...(body.tenantId && { email }) }, 202);
  });

  post("verify", async (c, body, auth) => {
    await limitEmailRedemption(c.env, auth.ip);
    const accounts = directory(c.env);
    const hash = await emailTokenHash(body.token);
    const signupAccountId = typeof body.signupAccountId === "string" ? body.signupAccountId : undefined;
    let passwordHash: string | undefined;
    if (typeof body.password === "string") {
      // As on sign-in: the per-IP bucket first, the account's failed-attempt bucket on a wrong password.
      await enforceAuthRateLimit(c.env, { kind: "signin", ...auth });
      const account = await accounts.verifyTokenAccount(hash);
      if (!account || body.password.length > 256 || !await verifyPassword(body.password, account.passwordHash, account.passwordSalt)) {
        await enforceAuthRateLimit(c.env, { kind: "signin", ...auth, account: account?.email, failed: true });
        throw apiError("unauthorized", "Wrong password");
      }
      passwordHash = account.passwordHash;
    }
    // Signed in here: the cookie's key must be live for it to stand for its account, as on an API call.
    const live = !!body.tenantId && typeof body.apiKey === "string" && await consoleKeyCurrent(c.env,
      { tenantId: body.tenantId, accountId: body.accountId, apiKeyHash: await sha256Hex(body.apiKey) });
    const session = live ? { tenantId: body.tenantId!, accountId: body.accountId, email: body.email ?? null } : undefined;
    const result = await accounts.redeemAccountVerifyToken(hash, { signupAccountId, passwordHash, session });
    const { status, email } = result;
    const signedIn = !!body.tenantId;
    const sameAccount = signedIn && (body.accountId ? body.accountId === result.accountId :
      body.tenantId === result.tenantId && !!email && normalizeConsoleEmail(body.email) === email);
    const invite = result.accountId && await pendingInviteFor(c.env, result.accountId);
    const verified = { status, email, signedIn, sameAccount, ...(invite && { invite }), inviteError: result.inviteError };
    if ((status === "verified" || status === "already_verified") && result.accountId && email) {
      if (status === "verified") queueWelcomeEmail(c.executionCtx, c.env, result.accountId);
      if (result.tenantId) {
        await getTenantStub(c.env, result.tenantId).configureAbuseIdentity({ kind: "self_serve", email, verified: true, provider: "password", existingOnly: true });
      }
      if (!result.bound) return c.json(verified);
      const join = await joinOnVerified(c.env, result.accountId);
      if (join.status === "joined") {
        const session = { ...join.session, email, login: result.login ?? email, name: result.name ?? null };
        return c.json({ ...verified, joined: { teamId: join.teamId, teamName: join.teamName, session } });
      }
      if (join.status !== "none") return c.json({ ...verified, inviteError: join.status });
    }
    return c.json(verified);
  });

  post("forgot", async (c, body, auth) => {
    const email = requestEmail(body.email);
    await limitEmailRequestIp(c.env, auth.ip);
    await verifyTurnstile(c.env, { ...auth, token: body.turnstileToken, action: "password_reset" });
    await limitEmailRequest(c.env, "reset", email);
    queueAccountEmail(c.executionCtx, "reset", () => sendForgotEmail(c.env, auth.hostname || new URL(c.req.url).hostname, email, consoleEmailNext(body.next)));
    return c.json({ ok: true }, 202);
  });

  post("reset-check", async (c, body, auth) => {
    await limitEmailRedemption(c.env, auth.ip);
    return c.json(await directory(c.env).checkAccountResetToken(await emailTokenHash(body.token)));
  });

  post("password-change", async (c, body, auth) => {
    const { tenantId, accountId, apiKey, issuedAt, currentPassword } = body;
    const teams = teamsEnabled(c.env);
    if (typeof tenantId !== "string" || !tenantId || typeof apiKey !== "string" || !apiKey ||
        (teams && (typeof accountId !== "string" || !accountId))) throw apiError("unauthorized", "missing_session");
    const password = newPassword(body.password);
    await enforceAuthRateLimit(c.env, { kind: "signin", ...auth });
    if (!await consoleKeyCurrent(c.env, { tenantId, accountId, apiKeyHash: await sha256Hex(apiKey) })) {
      throw apiError("unauthorized", "invalid_session");
    }
    const accounts = directory(c.env);
    const account = await accounts.passwordChangeAccount({ tenantId, accountId: teams ? accountId : undefined,
      email: typeof body.email === "string" ? body.email : undefined });
    if (!account) throw apiError("account_not_found", "account_not_found");
    if (account.sessionsNotBefore && !(typeof issuedAt === "number" && Number.isFinite(issuedAt) && issuedAt >= account.sessionsNotBefore)) {
      throw apiError("unauthorized", "invalid_session");
    }
    if (typeof currentPassword !== "string" || currentPassword.length > 256 ||
        !await verifyPassword(currentPassword, account.passwordHash, account.passwordSalt)) {
      await enforceAuthRateLimit(c.env, { kind: "signin", ...auth, account: account.email, failed: true });
      throw apiError("wrong_password", "Wrong current password");
    }
    const { hash: passwordHash, salt: passwordSalt } = await hashPassword(password);
    const res = await accounts.changeAccountPassword({ accountId: account.id, expectedHash: account.passwordHash, passwordHash, passwordSalt });
    if (res.status === "conflict") throw apiError("password_changed_elsewhere", "The password was changed elsewhere");
    const legacyKey = await finishPasswordRotation(c.env, res.account, res.notBefore);
    if (!teams) return c.json({ tenantId, apiKey: legacyKey, sessionsNotBefore: res.notBefore });
    const member = await memberSession(c.env, account.id, tenantId);
    if (!member) throw apiError("unauthorized", "invalid_session");
    return c.json({ tenantId, accountId: member.accountId, apiKey: member.apiKey, sessionsNotBefore: res.notBefore });
  });

  post("reset", async (c, body, auth) => {
    await limitEmailRedemption(c.env, auth.ip);
    const { hash: passwordHash, salt: passwordSalt } = await hashPassword(newPassword(body.password));
    const accounts = directory(c.env);
    const res = await accounts.redeemAccountResetToken({ hash: await emailTokenHash(body.token), passwordHash, passwordSalt });
    if (res.status !== "reset") {
      const code = `reset_link_${res.status}` as const;
      throw apiError(code, code);
    }
    const { id, tenantId, email, login, name } = res.account;
    if (res.verifiedNow) queueWelcomeEmail(c.executionCtx, c.env, id);
    const profile = { email, login: login ?? email, name };
    const sessionsNotBefore = res.notBefore;
    const apiKey = await finishPasswordRotation(c.env, res.account, sessionsNotBefore);
    if (!teamsEnabled(c.env)) {
      return c.json({ tenantId, apiKey, ...profile, sessionsNotBefore });
    }
    // Only a signup through an invite joins here; any other account signs in as usual.
    const invite = await pendingInviteFor(c.env, id);
    const join = invite ? await joinOnVerified(c.env, id) : { status: "none" as const };
    const details = { ...profile, ...(invite && { invite }), sessionsNotBefore };
    if (join.status === "joined") return c.json({ ...details, ...join.session, joinedTeamId: join.teamId });
    if (join.status === "team_full" || join.status === "team_membership_limit" || join.status === "unavailable") {
      return c.json({ signedIn: false, email, inviteError: join.status, ...(invite && { invite }) });
    }
    const session = await helpers.finishTeamSignIn(c, res.account, { provider: "password", email, authContext: body.authContext });
    return c.json({ ...session, ...details, ...(join.status !== "none" && { inviteError: join.status }) });
  });
}
