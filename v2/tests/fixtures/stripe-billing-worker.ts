import app, { AgentDO, VoiceCallDO, TenantDO as BaseTenantDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export { AgentDO, VoiceCallDO };

export class TenantDO extends BaseTenantDO {
  private creditFailures = 0;
  private reversalFailures = 0;
  failNextCredits(count: number): void { this.creditFailures = count; }
  failNextReversals(count: number): void { this.reversalFailures = count; }
  override async addCredits(input: Parameters<BaseTenantDO["addCredits"]>[0]) {
    if (this.creditFailures-- > 0) throw new Error("Synthetic credit storage failure");
    return super.addCredits(input);
  }
  override async reverseStripeCredit(input: Parameters<BaseTenantDO["reverseStripeCredit"]>[0]) {
    if (this.reversalFailures-- > 0) throw new Error("Synthetic reversal storage failure");
    return super.reverseStripeCredit(input);
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_test/ops-webhook") {
      const tenantId = env.OPS_ABUSE_ALERT_TENANT_ID!;
      const ops = env.TENANT_DO.getByName(tenantId);
      await ops.initTenant({ tenantId, name: "Ops", keyId: "ops", keyPrefix: "ops", keyHash: "fixture" });
      await ops.createWebhook({ url: "https://ops.example.com/alerts" });
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/_test/fail-credit" || url.pathname === "/_test/fail-reversal") {
      const stub = env.TENANT_DO.getByName(url.searchParams.get("tenant")!) as DurableObjectStub<TenantDO>;
      if (url.pathname.endsWith("fail-credit")) await stub.failNextCredits(1);
      else await stub.failNextReversals(1);
      return new Response(null, { status: 204 });
    }
    if (request.headers.get("x-test-wrong-key") === "1") env = { ...env, STRIPE_SECRET_KEY: "sk_live_fixture_wrong_mode" };
    if (request.headers.get("x-test-no-webhook") === "1") env = { ...env, STRIPE_WEBHOOK_SECRET: undefined };
    if (url.pathname === "/v2/billing/stripe/webhook") {
      const points: AnalyticsEngineDataPoint[] = [];
      const ANALYTICS = { writeDataPoint(point: AnalyticsEngineDataPoint) { points.push(point); } };
      const response = await app.fetch(request, { ...env, ANALYTICS }, ctx);
      response.headers.set("x-test-analytics", JSON.stringify(points));
      return response;
    }
    return app.fetch(request, env, ctx);
  },
};
