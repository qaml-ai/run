import { ensureAbuseIdentity } from "../../worker/src/tenant/abuse.ts";
import type { Tenant } from "../../worker/src/tenant/context.ts";
import app, { AgentDO, SignupGuardDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";
import { middayQuotaDayShift } from "../helpers/quota-day.ts";

export { AgentDO, SignupGuardDO };

/** Real TenantDO admissions; only elapsed VM time is controlled by the fixture. */
export class TenantDO extends RuntimeTenantDO {
  // The overrun backdates VM time three minutes and expects all of it in today: pin the quota day away from midnight.
  protected override readonly abuseControlsOptions = { quotaDayShiftMs: middayQuotaDayShift() };
  async simulateVmOverrun() {
    const id = "fixture-overrun";
    await this.admitAbuseVm(id, "fixture-lineage");
    this.ctx.storage.sql.exec("UPDATE abuse_vms SET accounted_at=? WHERE id=?", Date.now() - 180_000, id);
    const status = (await ensureAbuseIdentity(this as unknown as Tenant)).sampleVm(id);
    await this.finishAbuseVm(id);
    return status;
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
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
      if (match[2] === "overrun" && request.method === "POST") {
        const fixture = tenant as typeof tenant & Pick<TenantDO, "simulateVmOverrun">;
        return Response.json(await fixture.simulateVmOverrun());
      }
      return new Response(null, { status: 405 });
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
};
