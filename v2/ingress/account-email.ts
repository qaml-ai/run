import { consoleEmailNext } from "../shared/account-email.ts";
import { createConsoleSessionCookie, type SessionPayload } from "../shared/console-session.ts";
import type { ConsoleEnv, AccountEmailHelpers } from "./console.ts";

type PasswordAccount = Pick<SessionPayload, "apiKey" | "accountId" | "email" | "login" | "name"> & { tenantId: string };
type SignInHeaders = AccountEmailHelpers["signedInHeaders"];

async function passwordHeaders(env: ConsoleEnv, url: URL, account: PasswordAccount, signedInHeaders: SignInHeaders) {
  const { tenantId, accountId, apiKey, email, login, name } = account;
  const cookie = await createConsoleSessionCookie(
    { tenantId, accountId, apiKey, email, login: login ?? email, name, provider: "password" }, env.CONSOLE_SESSION_SECRET!, url,
  );
  return signedInHeaders(cookie, url);
}

export async function passwordSignedIn(env: ConsoleEnv, url: URL, account: PasswordAccount, next: string | undefined, signedInHeaders: SignInHeaders) {
  const headers = await passwordHeaders(env, url, account, signedInHeaders);
  return Response.json({ ok: true, tenant: account.tenantId, ...(next ? { next } : {}) }, { headers });
}

type Verification = {
  status: string; email?: string; signedIn: boolean; sameAccount: boolean; inviteError?: string;
  invite?: { teamName: string; inviterName: string | null };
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
]);

export async function handleAccountEmail(request: Request, url: URL, env: ConsoleEnv, hasAuthBackend: boolean, h: AccountEmailHelpers) {
  const route = routes.get(url.pathname);
  if (!route) return null;
  const method = route === "status" ? "GET" : "POST";
  if (request.method !== method) return h.jsonError(405, "method_not_allowed", "method_not_allowed");
  if (method === "POST" && !h.isSameOriginMutation(request, url)) return h.jsonError(403, "forbidden", "forbidden");

  const session = route === "status" || route === "verify" || route === "resend"
    ? await h.readConsoleSessionFromRequest(request, env) : null;
  const headers = { "Cache-Control": "no-store" };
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
  const path = `/v2/admin/console/account-email/${route}`;
  if (route === "reset") {
    const result = await h.callV2AdminAccount<PasswordAccount>(env, url.origin, path, payload);
    if (!result.ok) return h.jsonError(result.status, result.code, result.message, { retryAfterSeconds: result.retryAfterSeconds });
    const pending = await h.pendingAuthorize(request, env.CONSOLE_SESSION_SECRET!);
    return passwordSignedIn(env, url, result.data, pending ?? next ?? "/console/", h.signedInHeaders);
  }
  if (route === "verify") {
    const result = await h.callV2AdminAccount<Verification>(env, url.origin, path, payload);
    if (!result.ok) return h.jsonError(result.status, result.code, result.message, { retryAfterSeconds: result.retryAfterSeconds });
    const { status, email, signedIn, sameAccount, inviteError, invite, joined } = result.data;
    const verified = { status, email, signedIn, sameAccount, inviteError,
      ...(invite && { invite: { teamName: invite.teamName, inviterName: invite.inviterName } }) };
    if (!joined) return Response.json(verified, { headers });
    // A member session from invite acceptance stays inside the encrypted cookie.
    const { teamId, teamName, session: member } = joined;
    if (!member?.apiKey || member.tenantId !== teamId) return h.jsonError(503, "account_email_unavailable", "invalid_member_session");
    const memberHeaders = await passwordHeaders(env, url, { ...member, email: member.email ?? email }, h.signedInHeaders);
    return Response.json({ ...verified, signedIn: true, joined: { teamId, teamName }, next: "/console/?joined=" + encodeURIComponent(teamId) }, { headers: memberHeaders });
  }
  const result = await h.callV2AdminAccount(env, url.origin, path, payload);
  if (!result.ok) return h.jsonError(result.status, result.code, result.message, { retryAfterSeconds: result.retryAfterSeconds });
  return Response.json(result.data, { status: result.status, headers });
}
