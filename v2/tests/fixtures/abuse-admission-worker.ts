import app, { AgentDO, SignupGuardDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";

export { AgentDO, SignupGuardDO };

/** Real TenantDO admissions; only elapsed VM time is controlled by the fixture. */
export class TenantDO extends RuntimeTenantDO {
  async simulateVmOverrun() {
    const id = "fixture-overrun";
    await this.admitAbuseVm(id, "fixture-lineage");
    this.ctx.storage.sql.exec("UPDATE abuse_vms SET accounted_at=? WHERE id=?", Date.now() - 180_000, id);
    const status = await this.sampleAbuseVm(id);
    await this.finishAbuseVm(id);
    return status;
  }
}

type FixtureEnv = Omit<Env, "TENANT_DO"> & { TENANT_DO: DurableObjectNamespace<TenantDO> };

export default {
  ...app,
  async fetch(request: Request, env: FixtureEnv, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_fixture\/tenant\/([^/]+)\/(status|purchase|overrun)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    if (request.headers.get("X-Admin-Key") !== env.ADMIN_SECRET) return new Response(null, { status: 401 });
    try {
      const tenant = env.TENANT_DO.getByName(match[1]!);
      if (match[2] === "status" && request.method === "GET") return Response.json(await tenant.getAbuseStatus());
      if (match[2] === "purchase" && request.method === "POST") {
        // Model an already verified Stripe receipt without contacting any payment provider.
        await tenant.addCredits({ amountUsd: 10, refId: "stripe:fixture-paid", kind: "topup" });
        return Response.json(await tenant.getAbuseStatus());
      }
      if (match[2] === "overrun" && request.method === "POST") return Response.json(await tenant.simulateVmOverrun());
      return new Response(null, { status: 405 });
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
};
