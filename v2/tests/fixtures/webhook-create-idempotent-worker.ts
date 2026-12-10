import app, { TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";
import { sealSecret, vaultKeys } from "../../worker/src/crypto.ts";

export { AgentDO, ChannelDO, SignupGuardDO, VoiceCallDO } from "../../worker/src/index.ts";

export class TenantDO extends RuntimeTenantDO {
  /** Moves a webhook's creation back, as if it were made `ms` ago. */
  ageWebhook(id: string, ms: number) {
    this.ctx.storage.sql.exec("UPDATE webhooks SET created_at = created_at - ?1 WHERE id = ?2", ms, id);
  }

  /** Rows as an older release could leave them: past today's cap, and duplicates of one URL and event set. */
  async insertRawWebhooks(rows: { url: string; events: string[] }[]) {
    const sealed = await sealSecret("whsec_raw", vaultKeys(this.env));
    let at = Date.now() - 1_000;
    for (const row of rows) {
      this.ctx.storage.sql.exec(
        "INSERT INTO webhooks (id, url, events_json, sealed_secret, enabled, created_at) VALUES (?1, ?2, ?3, ?4, 1, ?5)",
        `wh_raw${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`, row.url, JSON.stringify(row.events), sealed, at++,
      );
    }
  }

  webhookRowCount(): number {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhooks").one().n;
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/__test\/([^/]+)\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const [, tenantId, action] = match;
    const tenant = env.TENANT_DO.getByName(tenantId) as DurableObjectStub<TenantDO>;
    const body = await request.json<{ id: string; ms: number; rows: { url: string; events: string[] }[];
      creates: { url: string; events?: string[]; secret?: string }[] }>();
    try {
      switch (action) {
        case "age": await tenant.ageWebhook(body.id, body.ms); break;
        case "insert-raw": await tenant.insertRawWebhooks(body.rows); break;
        case "count": return Response.json(await tenant.webhookRowCount());
        // Several creates sent to the object at once, each settled on its own (RPC straight to the Durable Object).
        case "concurrent-create":
          return Response.json(await Promise.all(body.creates.map((input) => tenant.createWebhook(input).then(
            (hook) => ({ ok: true as const, hook }),
            (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
          ))));
        default: return new Response(null, { status: 404 });
      }
      return Response.json(null);
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
};
