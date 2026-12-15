import app, { AgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";

/** Exposes the TenantDO concurrency lease RPCs so a test can drive them with short TTLs. */
export class TenantDO extends RuntimeTenantDO {
  async slotFixture(action: string, body: { runId?: string; agentId?: string; ttlMs?: number; limit?: number }) {
    switch (action) {
      case "acquire":
        return this.acquireSlot(body.runId!, body.agentId!, body.ttlMs);
      case "renew":
        return this.renewSlot(body.runId!, body.agentId!, body.ttlMs);
      case "report":
        await this.reportRunStates(body.agentId!, [{ runId: body.runId!, seq: 1, at: Date.now(), status: "running" }]);
        return null;
      case "release":
        await this.releaseSlot(body.runId!);
        return null;
      case "limit":
        return this.updateTenantLimits({ concurrencyLimit: body.limit });
      case "busy":
        return (await this.getMe()).busyAgents;
      default:
        throw new Error(`unknown slot fixture action ${action}`);
    }
  }
}

export { AgentDO };

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_slot_fixture\/([^/]+)\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName(match[1]!)) as unknown as TenantDO;
    try {
      const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
      return Response.json(await tenant.slotFixture(match[2]!, body));
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
};
