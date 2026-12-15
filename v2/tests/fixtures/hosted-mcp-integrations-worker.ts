import app, { ChannelDO as RuntimeChannelDO } from "../../worker/src/index.ts";
import { verifyAdminHeader } from "../../worker/src/auth.ts";
import { randomId, sha256Hex } from "../../worker/src/crypto.ts";
import { getTenantStub } from "../../worker/src/tenant-rpc.ts";
import { type Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

export class ChannelDO extends RuntimeChannelDO {
  async seedTestEvents(count: number, detailSize = 32): Promise<void> {
    // Trigger schema initialization via listEvents first.
    await this.listEvents({ limit: 1 });
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const detail = "x".repeat(detailSize);
    for (let i = 0; i < count; i++) {
      sql.exec(
        `INSERT INTO events (at, type, event_id, conversation, outcome, detail)
         VALUES (?1, 'inbound', ?2, ?3, 'logged', ?4)`,
        now - (count - i) * 1000,
        `evt_seed_${i}`,
        `conv_${i}`,
        `${i}:${detail}`,
      );
    }
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__test/mint-oauth" && request.method === "POST") {
      if (!verifyAdminHeader(env, request)) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const body = (await request.json()) as {
        tenantId: string;
        accountId?: string;
        role?: "admin" | "member";
        grantId?: string;
        scopes?: string[];
      };
      const tenantId = body.tenantId;
      if (body.accountId) {
        await getTenantStub(env, tenantId).applyMember({
          accountId: body.accountId,
          role: body.role ?? "member",
          rev: 1,
        });
      }
      const token = `aro_${crypto.randomUUID().replaceAll("-", "")}`;
      const tokenHash = await sha256Hex(token);
      const grantId = body.grantId ?? randomId("grant", 8);
      const clientId = `mcp_${crypto.randomUUID().replaceAll("-", "")}`;
      const scope = (body.scopes ?? ["agents", "mcp"]).join(" ");
      const now = Date.now();
      await env.MEDIA_BUCKET!.put(
        `oauth/tokens/${tokenHash}.json`,
        JSON.stringify({
          kind: "access",
          tokenHash,
          tenantId,
          grantId,
          clientId,
          clientKind: "codex",
          scope,
          resource: null,
          createdAt: now,
          expiresAt: now + 3600_000,
        }),
      );
      await env.MEDIA_BUCKET!.put(
        `oauth/grants/${tenantId}/${grantId}.json`,
        JSON.stringify({
          grantId,
          tenantId,
          ...(body.accountId ? { accountId: body.accountId } : {}),
          clientId,
          clientName: "test-oauth-client",
          clientKind: "codex",
          scope,
          email: null,
          login: null,
          resource: null,
          createdAt: now,
          usedAt: now,
          revokedAt: null,
        }),
      );
      return Response.json({ token, grantId });
    }

    if (url.pathname === "/__test/seed-channel-events" && request.method === "POST") {
      if (!verifyAdminHeader(env, request)) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const body = (await request.json()) as { channelId: string; count: number; detailSize?: number };
      const stub = env.CHANNEL_DO!.get(env.CHANNEL_DO!.idFromName(body.channelId)) as DurableObjectStub<ChannelDO>;
      await stub.seedTestEvents(body.count, body.detailSize ?? 32);
      return Response.json({ ok: true });
    }

    // The ops tenant ID is allocated by createTenant after this fixture starts.
    const opsTenant = request.headers.get("x-test-ops-tenant");
    return app.fetch(request, opsTenant ? { ...env, OPS_ABUSE_ALERT_TENANT_ID: opsTenant } : env, ctx);
  },
};
