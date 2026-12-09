import app, { AgentDO, VoiceCallDO, TenantDO as BaseTenantDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export { AgentDO, VoiceCallDO };

export class TenantDO extends BaseTenantDO {
  private creditFailures = 0;
  private reversalFailures = 0;
  failNextCredits(count: number): void { this.creditFailures = count; }
  failNextReversals(count: number): void { this.reversalFailures = count; }
  /** The Checkout order a purchase in this account would have written (prepareStripeCheckout). */
  addCheckoutOrder(orderId: string, creditMicros: number): void {
    this.ctx.storage.sql.exec(`INSERT INTO stripe_checkout_orders (request_id, live, order_id, credit_micros, billing_url, created_at)
      VALUES (?1, 0, ?2, ?3, 'https://stripe-billing.test/console/billing', ?4)`, crypto.randomUUID(), orderId, creditMicros, Date.now());
  }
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
    if (url.pathname === "/_test/checkout-order") {
      const stub = env.TENANT_DO.getByName(url.searchParams.get("tenant")!) as DurableObjectStub<TenantDO>;
      await stub.addCheckoutOrder(url.searchParams.get("order")!, Number(url.searchParams.get("credit")));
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
    if (request.headers.has("stripe-signature")) {
      const points: NonNullable<AnalyticsEngineDataPoint["blobs"]>[] = [];
      const response = await app.fetch(request, { ...env, ANALYTICS: {
        writeDataPoint(point) { if (point?.blobs) points.push(point.blobs); },
      } }, ctx);
      response.headers.set("x-test-analytics", JSON.stringify(points));
      return response;
    }
    return app.fetch(request, env, ctx);
  },
};
