import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export const origin = "https://stripe-billing.test";
export const webhookPath = "/v2/billing/stripe/webhook";
export const adminKey = "stripe-fixture-admin";
export const fixtureStripeKey = "sk_test_stripe_billing_fixture";

export async function startStripeBilling(t: TestContext, outboundService: (req: Request) => Promise<Response>) {
  const { unstable_startWorker } = await import("wrangler");
  const dir = mkdtempSync(join(tmpdir(), "camelrun-stripe-billing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const signingSecret = `whsec_${randomBytes(32).toString("hex")}`;
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "stripe-billing-test",
    main: fileURLToPath(new URL("../fixtures/stripe-billing-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: adminKey, VAULT_SECRET: "stripe-fixture-vault-secret-32b!!", STRIPE_MODE: "test",
      OPS_ABUSE_ALERT_TENANT_ID: "tnt_ops_fixture",
      STRIPE_SECRET_KEY: fixtureStripeKey, STRIPE_WEBHOOK_SECRET: signingSecret,
      STRIPE_BILLING_URL: `${origin}/console/billing` },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "stripe-test-bucket" }],
    durable_objects: { code_update_strategy: { mode: "deferred", max_delay: 86400 }, bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] }],
  }));
  const worker = await unstable_startWorker({
    config, dev: { persist: false, logLevel: "none", inspector: false, server: { hostname: "127.0.0.1", port: 0 }, outboundService },
  });
  t.after(() => worker.dispose());
  const tenant = async () => {
    const res = await worker.fetch(`${origin}/v2/tenants`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey },
      body: JSON.stringify({ name: "Stripe fixture", initialCreditsUsd: 0 }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    const { tenantId, apiKey } = await res.json() as { tenantId: string; apiKey: string };
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    return {
      tenantId, headers,
      failNext: async (operation: "credit" | "reversal") => {
        const response = await worker.fetch(`${origin}/_test/fail-${operation}?tenant=${tenantId}`, { method: "POST" });
        assert.equal(response.status, 204);
      },
      checkout: (body: Record<string, unknown>, extra: Record<string, string> = {}) => worker.fetch(`${origin}/v2/billing/checkout`, {
        method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body),
      }),
      billing: async () => {
        const response = await worker.fetch(`${origin}/v2/billing`, { headers });
        assert.equal(response.status, 200);
        return response.json() as Promise<{ balanceUsd: number; recent: Array<{ refId: string; kind: string; amountUsd: number }> }>;
      },
    };
  };
  const signature = (raw: string, timestamp = Math.floor(Date.now() / 1000)) =>
    `t=${timestamp},v1=${createHmac("sha256", signingSecret).update(`${timestamp}.${raw}`).digest("hex")}`;
  const deliver = (raw: string, sign = signature) => worker.fetch(`${origin}${webhookPath}`, {
    method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": sign(raw) }, body: raw,
  });
  return { worker, tenant, signature, deliver };
}
