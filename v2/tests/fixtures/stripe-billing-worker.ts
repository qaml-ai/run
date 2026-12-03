import app, { AgentDO, VoiceCallDO, TenantDO as BaseTenantDO } from "../../worker/src/index.ts";
import { buildRevenue } from "../../worker/src/ops-api.ts";
import type { Env } from "../../worker/src/types.ts";

export { AgentDO, VoiceCallDO };

export class TenantDO extends BaseTenantDO {
  // Replay origin/main's cumulative cap and per-refund receipt for the $10 rollback case.
  legacyFullRefund(intent: string) {
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const { cents } = sql.exec<{ cents: number }>(
        "SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM stripe_credit_reversals WHERE payment_intent = ?", intent).one();
      const debit = 10 - Math.round(10_000_000 * Math.min(cents, 1055) / 1055) / 1e6;
      sql.exec("INSERT INTO stripe_credit_reversals VALUES ('stripe:refund:re_legacy', ?, 1055)", intent);
      sql.exec("INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, created_at) VALUES ('legacy', 'stripe:refund:re_legacy', ?, 'refund', ?)", -debit, Date.now());
      sql.exec("UPDATE tenant_profile SET balance_usd = balance_usd - ? WHERE id = 1", debit);
    });
  }
  private creditFailures = 0;
  private reversalFailures = 0;
  private missingReceiptRpc = false;
  failNextReceiptRead(): void { this.missingReceiptRpc = true; }
  override async restoreStripeDispute(...args: Parameters<BaseTenantDO["restoreStripeDispute"]>) {
    if (this.missingReceiptRpc) {
      this.missingReceiptRpc = false;
      throw new Error('RPC receiver does not implement the method "restoreStripeDispute"');
    }
    return super.restoreStripeDispute(...args);
  }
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
    if (url.pathname === "/_test/legacy-refund" || url.pathname === "/_test/revenue") {
      const tenantId = url.searchParams.get("tenant")!;
      const stub = env.TENANT_DO.getByName(tenantId) as DurableObjectStub<TenantDO>;
      if (url.pathname === "/_test/legacy-refund") {
        await stub.legacyFullRefund(url.searchParams.get("intent")!);
        return new Response(null);
      }
      const snapshot = (await stub.getOpsSnapshot())!;
      const { name, createdAt } = snapshot.profile;
      const reg = { tenantId, name, kind: "self_serve" as const, signIn: null, createdAt, updatedAt: createdAt, login: null, email: null };
      return Response.json(buildRevenue([{ ...reg, reg, snapshot, staff: false, counted: true }], "30"));
    }
    if (["/_test/fail-credit", "/_test/fail-reversal", "/_test/fail-receipt"].includes(url.pathname)) {
      const stub = env.TENANT_DO.getByName(url.searchParams.get("tenant")!) as DurableObjectStub<TenantDO>;
      if (url.pathname.endsWith("fail-credit")) await stub.failNextCredits(1);
      else if (url.pathname.endsWith("fail-reversal")) await stub.failNextReversals(1);
      else await stub.failNextReceiptRead();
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
