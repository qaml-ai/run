// Simulate preferences saved before retirement. New writes through the API refuse these models.
import runtime, { AgentDO, TenantDO as BaseTenantDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export class TenantDO extends BaseTenantDO {
  async pinDefaultForTest(model: string): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE tenant_profile SET default_model = ?1 WHERE id = 1", model);
  }
  async pinDefinitionForTest(slug: string, model: string): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE definitions SET config_json = json_set(config_json, '$.model', ?2) WHERE slug = ?1 RETURNING slug", slug, model).one();
  }
}

export class RetiredModelAgent extends AgentDO {
  async pinModelForTest(model: string): Promise<void> {
    const self = this as unknown as { ensureSql(): void; requireConfig(): { model: string }; writeConfig(cfg: unknown): void };
    self.ensureSql();
    self.writeConfig({ ...self.requireConfig(), model });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_test/pin-definition-model" && request.method === "POST") {
      const { tenantId, slug, model } = await request.json<{ tenantId: string; slug: string; model: string }>();
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as TenantDO;
      await stub.pinDefinitionForTest(slug, model);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/_test/pin-default-model" && request.method === "POST") {
      const { tenantId, model } = await request.json<{ tenantId: string; model: string }>();
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as TenantDO;
      await stub.pinDefaultForTest(model);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/_test/pin-agent-model" && request.method === "POST") {
      const { agentId, model } = await request.json<{ agentId: string; model: string }>();
      const stub = env.AGENT_DO.get(env.AGENT_DO.idFromName(agentId)) as unknown as RetiredModelAgent;
      await stub.pinModelForTest(model);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/_test/pin-cma-agent-model" && request.method === "POST") {
      const { tenantId, agentId, model } = await request.json<{ tenantId: string; agentId: string; model: string }>();
      const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId));
      const doc = (await tenant.compatGet("cma.agent", agentId)) as { agent: Record<string, unknown> } | null;
      if (!doc) return Response.json({ error: "no agent" }, { status: 404 });
      const agent: Record<string, unknown> = { ...doc.agent, model: { ...(doc.agent.model as Record<string, unknown>), id: model } };
      await tenant.compatPut("cma.agent_version", `${agentId}@${String(agent.version).padStart(8, "0")}`, agent, agentId);
      await tenant.compatPut("cma.agent", agentId, { agent });
      return Response.json({ ok: true });
    }
    return runtime.fetch(request, env, ctx);
  },
};
