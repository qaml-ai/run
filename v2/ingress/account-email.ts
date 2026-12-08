import { consoleEmailNext } from "../shared/account-email.ts";
import { createConsoleSessionCookie, type SessionPayload } from "../shared/console-session.ts";
import type { ConsoleEnv, AccountEmailHelpers } from "./console.ts";

type PasswordAccount = Pick<SessionPayload, "apiKey" | "accountId" | "email" | "login" | "name"> & {
  tenantId: string;
  /** After a reset: when it ended other sessions. This browser's session counts from then at the earliest. */
  sessionsNotBefore?: number;
};
type SignInHeaders = AccountEmailHelpers["signedInHeaders"];

async function passwordHeaders(env: ConsoleEnv, url: URL, account: PasswordAccount, signedInHeaders: SignInHeaders) {
  const { tenantId, accountId, apiKey, email, login, name, sessionsNotBefore } = account;
  const iat = Math.max(Date.now(), typeof sessionsNotBefore === "number" ? sessionsNotBefore : 0);
  const cookie = await createConsoleSessionCookie(
    { tenantId, accountId, apiKey, email, login: login ?? email, name, provider: "password", iat }, env.CONSOLE_SESSION_SECRET!, url,
  );
  return signedInHeaders(cookie, url);
}

type Invite = { teamName: string; inviterName: string | null };
type Verification = {
  status: string; email?: string; signedIn: boolean; sameAccount: boolean; inviteError?: string;
  invite?: Invite;
  joined?: { teamId: string; teamName: string; session: PasswordAccount };
};

export function isAccountEmailPage(path: string): boolean {
  return path.startsWith("/console/verify-email/") || path.startsWith("/console/reset-password/");
}

const routes = new Map<string, string>([
  ["/console/auth/email", "status"],
  ["/console/auth/email/verify/resend", "resend"],
  ["/console/auth/email/verify", "verify"],
  ["/console/auth/password/forgot", "forgot"],
  ["/console/auth/password/reset/check", "reset-check"],
  ["/console/auth/password/reset", "reset"],
  ["/console/auth/password/change", "change"],
]);

export async function handleAccountEmail(request: Request, url: URL, env: ConsoleEnv, hasAuthBackend: boolean, h: AccountEmailHelpers) {
  const route = routes.get(url.pathname);
  if (!route) return null;
  const method = route === "status" ? "GET" : "POST";
  if (request.method !== method) return h.jsonError(405, "method_not_allowed", "method_not_allowed");
  if (method === "POST" && !h.isSameOriginMutation(request, url)) return h.jsonError(403, "forbidden", "forbidden");

  const session = route === "status" || route === "verify" || route === "resend" || route === "change"
    ? await h.readConsoleSessionFromRequest(request, env) : null;
  const headers = { "Cache-Control": "no-store" };
  if (route === "change" && !session) return h.jsonError(401, "unauthorized", "missing_session");
  if (route === "status") {
    if (!session) return h.jsonError(401, "unauthorized", "missing_session");
    if (session.provider === "google" || session.provider === "github") {
      return Response.json({ email: session.email, method: session.provider, verified: true, canSend: false, sentAt: null }, { headers });
    }
  }
  if (!hasAuthBackend) return h.jsonError(503, "console_auth_unconfigured", "console_auth_unconfigured");

  const body = method === "POST" ? await request.json<Record<string, unknown>>().catch(() => null) : null;
  const next = consoleEmailNext(h.safeNextPath(typeof body?.next === "string" ? body.next : undefined));
  const payload: Record<string, unknown> = { authContext: h.authContext(request, url) };
  if (session) {
    const { tenantId, apiKey, email, provider, accountId } = session;
    Object.assign(payload, { tenantId, apiKey, email, provider, accountId });
  }
  if (route === "forgot" || (route === "resend" && !session)) {
    Object.assign(payload, { email: body?.email, turnstileToken: body?.turnstileToken });
  }
  if (route === "resend" && !session) payload.teamInvite = body?.teamInvite;
  if (route === "verify" || route === "reset" || route === "reset-check") payload.token = body?.token;
  if (route === "forgot") payload.next = next;
  if (route === "reset") payload.password = body?.password;
  const path = `/v2/admin/console/account-email/${route === "change" ? "password-change" : route}`;
  if (route === "change" && session) {
    Object.assign(payload, { issuedAt: session.iat ?? 0, currentPassword: body?.currentPassword, password: body?.password });
    const result = await h.callV2AdminAccount<{ tenantId: string; accountId?: string; apiKey: string; sessionsNotBefore: number }>(
      env, url.origin, path, payload,
    );
    if (!result.ok) return h.jsonError(result.status, result.code, result.message, { retryAfterSeconds: result.retryAfterSeconds });
    const { tenantId, accountId, apiKey, sessionsNotBefore } = result.data ?? {};
    if (!tenantId || tenantId !== session.tenantId || typeof apiKey !== "string" || !apiKey ||
        (accountId !== undefined && accountId !== session.accountId) || !Number.isFinite(sessionsNotBefore)) {
      return h.jsonError(503, "account_email_unavailable", "invalid_session");
    }
    const cookie = await createConsoleSessionCookie(
      { ...session, tenantId, apiKey, accountId: accountId ?? session.accountId, iat: Math.max(Date.now(), sessionsNotBefore) },
      env.CONSOLE_SESSION_SECRET!, url,
    );
    return Response.json({ ok: true }, { headers: h.signedInHeaders(cookie, url) });
  }
  if (route === "reset") {
    type Reset = (PasswordAccount & { joinedTeamId?: string }) |
      { apiKey?: undefined; signedIn: false; inviteError: string; invite?: Invite };
    const result = await h.callV2AdminAccount<Reset>(env, url.origin, path, payload);
    if (!result.ok) return h.jsonError(result.status, result.code, result.message, { retryAfterSeconds: result.retryAfterSeconds });
    const account = result.data;
    if (account.apiKey === undefined) {
      const { inviteError, invite } = account;
      return Response.json({ ok: true, signedIn: false, inviteError, ...(invite && { invite: { teamName: invite.teamName, inviterName: invite.inviterName } }) }, { headers });
    }
    if (!account.apiKey || !account.tenantId || (account.joinedTeamId && (!account.accountId || account.joinedTeamId !== account.tenantId))) {
      return h.jsonError(503, "account_email_unavailable", "invalid_session");
    }
    const pending = await h.pendingAuthorize(request, env.CONSOLE_SESSION_SECRET!);
    const destination = pending ?? (account.joinedTeamId ? "/console/?joined=" + encodeURIComponent(account.joinedTeamId) : next ?? "/console/");
    const sessionHeaders = await passwordHeaders(env, url, account, h.signedInHeaders);
    sessionHeaders.append("Set-Cookie", h.clearSignup(url));
    return Response.json({ ok: true, tenant: account.tenantId, next: destination }, { headers: sessionHeaders });
  }
  if (route === "verify") {
    payload.signupAccountId = await h.readSignup(request, env.CONSOLE_SESSION_SECRET!);
    if (typeof body?.password === "string") payload.password = body.password;
    const result = await h.callV2AdminAccount<Verification>(env, url.origin, path, payload);
    if (!result.ok) return h.jsonError(result.status, result.code, result.message, { retryAfterSeconds: result.retryAfterSeconds });
    const { status, email, signedIn, sameAccount, inviteError, invite, joined } = result.data;
    const verified = { status, email, signedIn, sameAccount, inviteError,
      ...(invite && { invite: { teamName: invite.teamName, inviterName: invite.inviterName } }) };
    if (!joined) {
      // Verified, it has done its work. A join that failed keeps it: Try again needs it to join from this browser.
      const done = (status === "verified" || status === "already_verified") && !inviteError;
      return Response.json(verified, { headers: done ? { ...headers, "Set-Cookie": h.clearSignup(url) } : headers });
    }
    // A member session from invite acceptance stays inside the encrypted cookie.
    const { teamId, teamName, session: member } = joined;
    if (!member?.apiKey || !member.accountId || member.tenantId !== teamId) return h.jsonError(503, "account_email_unavailable", "invalid_member_session");
    const memberHeaders = await passwordHeaders(env, url, { ...member, email: member.email ?? email }, h.signedInHeaders);
    memberHeaders.append("Set-Cookie", h.clearSignup(url));
    return Response.json({ ...verified, signedIn: true, joined: { teamId, teamName }, next: "/console/?joined=" + encodeURIComponent(teamId) }, { headers: memberHeaders });
  }
  const result = await h.callV2AdminAccount(env, url.origin, path, payload);
  if (!result.ok) return h.jsonError(result.status, result.code, result.message, { retryAfterSeconds: result.retryAfterSeconds });
  return Response.json(result.data, { status: result.status, headers });
}
