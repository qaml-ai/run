import type { Context, Hono } from "hono";
import { assertTenantScope, hasScope } from "./auth.ts";
import { sweepTeamOAuthGrants } from "./oauth.ts";
import { emailConfigured } from "./email/index.ts";
import { API_ERROR_CODES, apiError, logEvent } from "./lib/reliable.ts";
import { changeTeamMembership, TEAM_LIMITS, teamRpc, type TeamRole } from "./teams.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import { teamsEnabled, type AuthContext, type Env } from "./types.ts";

type C = Context<{ Bindings: Env }>;
type TenantRoute = (scope: string, opts: { disallowOAuth: true }, handle: (c: C, auth: AuthContext) => Promise<Response>) => (c: C) => Promise<Response>;

async function readBody(c: C) {
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw apiError("invalid_request", "Expected a JSON object");
  return body as Record<string, unknown>;
}

function role(value: unknown): TeamRole {
  if (value === "admin" || value === "member") return value;
  throw apiError("invalid_request", "Role must be admin or member");
}

function person(auth: AuthContext) {
  if (!auth.accountId) throw apiError("forbidden", "Team changes require a console account");
  return auth.accountId;
}

const directory = (c: C) => getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME);

async function audit(c: C, auth: AuthContext, action: string, ids: string[], value: string | null = null) {
  try {
    await teamRpc(() => getTenantStub(c.env, auth.tenantId).recordTeamAudit(person(auth), action, ids, value));
  } catch (error) {
    logEvent("team_audit_failed", { tenantId: auth.tenantId, accountId: auth.accountId, action });
    throw error;
  }
}

export function registerTeamRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRoute) {
  const teamRoute = (scope: string, handle: (c: C, auth: AuthContext) => Promise<Response>) => {
    const run = tenantRoute(scope, { disallowOAuth: true }, handle);
    return (c: C) => teamsEnabled(c.env) ? run(c) : c.notFound();
  };

  app.get("/v2/team", teamRoute("team:read", async (c, auth) => {
    const [profile, roster] = await Promise.all([
      getTenantStub(c.env, auth.tenantId).getProfile(),
      teamRpc(() => directory(c).getTeamRoster(auth.tenantId, auth.accountId ?? null, hasScope(auth, "team:write"))),
    ]);
    if (!profile) throw apiError("tenant_not_found", "Team not found");
    return c.json({ team: { id: profile.id, name: profile.name, createdAt: new Date(profile.createdAt).toISOString() },
      ...roster, limits: TEAM_LIMITS, emailEnabled: emailConfigured(c.env) }, 200, { "Cache-Control": "no-store" });
  }));
  app.patch("/v2/team", teamRoute("team:write", async (c, auth) => {
    const actor = person(auth);
    const { name } = await readBody(c);
    const team = await teamRpc(() => getTenantStub(c.env, auth.tenantId).renameTeam(actor, typeof name === "string" ? name.trim() : ""));
    return c.json({ team });
  }));
  app.post("/v2/team/invites", teamRoute("team:write", async (c, auth) => {
    const actor = person(auth);
    const body = await readBody(c);
    if (!Array.isArray(body.emails) || !body.emails.every((e): e is string => typeof e === "string") || body.emails.length > 50) {
      throw apiError("invalid_request", "Supply a list of up to 50 email addresses");
    }
    const inviteRole = role(body.role === undefined ? "member" : body.role);
    const emails = body.emails;
    const result = await teamRpc(() => directory(c).createTeamInvites(auth.tenantId, actor, emails, inviteRole));
    if (result.invites.length) await audit(c, auth, "team_invite_created", result.invites.map(i => i.id), inviteRole);
    return c.json(result, 200, { "Cache-Control": "no-store" });
  }));
  app.post("/v2/team/invites/:id/resend", teamRoute("team:write", async (c, auth) => {
    const id = c.req.param("id")!;
    const result = await teamRpc(() => directory(c).resendTeamInvite(auth.tenantId, person(auth), id));
    if (result.retryAfter !== undefined) {
      const code = "team_invite_rate_limited";
      return c.json({ error: { code, message: "Invite send limit reached" } }, API_ERROR_CODES[code].status, { "Retry-After": String(result.retryAfter) });
    }
    await audit(c, auth, "team_invite_resent", [id]);
    return c.json(result, 200, { "Cache-Control": "no-store" });
  }));
  app.delete("/v2/team/invites/:id", teamRoute("team:write", async (c, auth) => {
    const id = c.req.param("id")!;
    await teamRpc(() => directory(c).revokeTeamInvite(auth.tenantId, person(auth), id));
    await audit(c, auth, "team_invite_revoked", [id]);
    return c.body(null, 204);
  }));
  app.patch("/v2/team/members/:accountId", teamRoute("team:write", async (c, auth) => {
    const actorId = person(auth);
    const accountId = c.req.param("accountId")!;
    const nextRole = role((await readBody(c)).role);
    const changed = await changeTeamMembership(c.env, { tenantId: auth.tenantId, accountId, action: "role", role: nextRole, actorId });
    if (nextRole === "member") await sweepTeamOAuthGrants(c.env, auth.tenantId, accountId, changed);
    await audit(c, auth, "team_member_role", [accountId], nextRole);
    const member = await teamRpc(() => directory(c).getTeamMember(auth.tenantId, accountId, actorId));
    if (!member) throw apiError("team_member_not_found", "Team member not found");
    return c.json({ member });
  }));
  app.delete("/v2/team/members/:accountId", teamRoute("team:read", async (c, auth) => {
    const actorId = person(auth);
    const accountId = c.req.param("accountId")!;
    if (actorId !== accountId) assertTenantScope(auth, "team:write");
    const revokeKeys = c.req.query("revokeKeys") === "true";
    const changed = await changeTeamMembership(c.env, { tenantId: auth.tenantId, accountId, action: "remove", actorId, revokeKeys });
    await sweepTeamOAuthGrants(c.env, auth.tenantId, accountId, changed);
    await audit(c, auth, "team_member_removed", [accountId], revokeKeys ? "revokeKeys" : null);
    return c.body(null, 204);
  }));
}
