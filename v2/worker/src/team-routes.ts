import type { Context, Hono } from "hono";
import { API_ERROR_CODES, apiError } from "./lib/reliable.ts";
import {
  createTeamInvitesFor,
  getTeamView,
  listMyTeams,
  removeTeamMemberFor,
  renameTeamFor,
  resendTeamInviteFor,
  revokeTeamInviteFor,
  updateTeamMemberRoleFor,
} from "./team-service.ts";
import { teamsEnabled } from "./teams.ts";
import type { AuthContext, Env } from "./types.ts";

type C = Context<{ Bindings: Env }>;
type TenantRoute = (scope: string, opts: { disallowOAuth: true }, handle: (c: C, auth: AuthContext) => Promise<Response>) => (c: C) => Promise<Response>;

async function readBody(c: C) {
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw apiError("invalid_request", "Expected a JSON object");
  return body as Record<string, unknown>;
}

export function registerTeamRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRoute) {
  const teamRoute = (scope: string, handle: (c: C, auth: AuthContext) => Promise<Response>) => {
    const run = tenantRoute(scope, { disallowOAuth: true }, handle);
    return (c: C) => (teamsEnabled(c.env) ? run(c) : c.notFound());
  };

  app.get("/v2/me/teams", teamRoute("team:read", async (c, auth) =>
    c.json(await listMyTeams(c.env, auth), 200, { "Cache-Control": "no-store" }),
  ));
  app.get("/v2/team", teamRoute("team:read", async (c, auth) =>
    c.json(await getTeamView(c.env, auth), 200, { "Cache-Control": "no-store" }),
  ));
  app.patch("/v2/team", teamRoute("team:write", async (c, auth) =>
    c.json(await renameTeamFor(c.env, auth, (await readBody(c)).name)),
  ));
  app.post("/v2/team/invites", teamRoute("team:write", async (c, auth) => {
    const body = await readBody(c);
    return c.json(await createTeamInvitesFor(c.env, auth, { emails: body.emails, role: body.role }), 200, { "Cache-Control": "no-store" });
  }));
  app.post("/v2/team/invites/:id/resend", teamRoute("team:write", async (c, auth) => {
    const result = await resendTeamInviteFor(c.env, auth, c.req.param("id")!);
    if (result.retryAfter !== undefined) {
      const code = "team_invite_rate_limited";
      return c.json({ error: { code, message: "Invite send limit reached" } }, API_ERROR_CODES[code].status, { "Retry-After": String(result.retryAfter) });
    }
    return c.json(result, 200, { "Cache-Control": "no-store" });
  }));
  app.delete("/v2/team/invites/:id", teamRoute("team:write", async (c, auth) => {
    await revokeTeamInviteFor(c.env, auth, c.req.param("id")!);
    return c.body(null, 204);
  }));
  app.patch("/v2/team/members/:accountId", teamRoute("team:write", async (c, auth) =>
    c.json(await updateTeamMemberRoleFor(c.env, auth, c.req.param("accountId")!, (await readBody(c)).role)),
  ));
  app.delete("/v2/team/members/:accountId", teamRoute("team:read", async (c, auth) => {
    await removeTeamMemberFor(c.env, auth, c.req.param("accountId")!, { revokeKeys: c.req.query("revokeKeys") === "true" });
    return c.body(null, 204);
  }));
}
