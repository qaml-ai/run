import type { Context, Hono } from "hono";
import { apiError } from "./lib/error-codes.ts";
import * as obs from "./runs-observability.ts";
import type { AuthContext, Env } from "./types.ts";

type C = Context<{ Bindings: Env }>;
type TenantRoute = (scope: string | readonly string[], opts: { disallowOAuth?: boolean },
  fn: (c: C, auth: AuthContext) => Promise<Response>) => (c: C) => Promise<Response>;

async function body<T = unknown>(c: C) {
  try {
    return await c.req.json<T>();
  } catch {
    throw apiError("invalid_request", "Request body must be valid JSON");
  }
}

export function registerObsUsersGoalsRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRoute) {
  const read = "agent:read";
  const write = ["agent:write", "agent:admin"];
  const tenant = { disallowOAuth: true };
  const user = (c: C) => c.req.param("userId")!;
  const slug = (c: C) => c.req.param("slug")!;

  app.get("/v2/users", tenantRoute(read, tenant, async (c, a) =>
    c.json(await obs.listTenantUsers(c.env, a.tenantId, c.req.query()))));
  app.get("/v2/users/:userId", tenantRoute(read, tenant, async (c, a) =>
    c.json(await obs.getTenantUser(c.env, a.tenantId, user(c)))));
  app.post("/v2/users/:userId/aliases", tenantRoute(write, tenant, async (c, a) =>
    c.json(await obs.linkTenantUserAliases(c.env, a.tenantId, user(c), (await body<{ aliases: string[] }>(c))?.aliases))));
  app.delete("/v2/users/:userId/aliases/:alias", tenantRoute(write, tenant, async (c, a) =>
    c.json(await obs.unlinkTenantUserAlias(c.env, a.tenantId, user(c), c.req.param("alias")!))));
  app.delete("/v2/users/:userId", tenantRoute(write, tenant, async (c, a) =>
    c.json(await obs.purgeTenantUser(c.env, a.tenantId, user(c)))));

  app.get("/v2/goals", tenantRoute(read, {}, async (c, a) =>
    c.json(await obs.listTenantGoals(c.env, a.tenantId, c.req.query()))));
  app.get("/v2/goals/:slug", tenantRoute(read, {}, async (c, a) =>
    c.json(await obs.getTenantGoal(c.env, a.tenantId, slug(c)))));
  app.put("/v2/goals/:slug", tenantRoute(write, tenant, async (c, a) => {
    const res = await obs.upsertTenantGoal(c.env, a.tenantId, slug(c), await body(c));
    return c.json(res, res.created ? 201 : 200);
  }));
  app.delete("/v2/goals/:slug", tenantRoute(write, tenant, async (c, a) =>
    c.json(await obs.deleteTenantGoal(c.env, a.tenantId, slug(c)))));

  app.post("/v2/events", tenantRoute(write, tenant, async (c, a) => {
    const res = await obs.recordTenantEvent(c.env, a.tenantId, await body(c));
    return c.json(res, res.deduplicated ? 200 : 201);
  }));
  app.get("/v2/events", tenantRoute(read, {}, async (c, a) =>
    c.json(await obs.listTenantEvents(c.env, a.tenantId, c.req.query()))));
}
