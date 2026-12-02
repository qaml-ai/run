import { DurableObject } from "cloudflare:workers";
export { default } from "../../worker/src/index.ts";

// The legacy tenant implements only the RPCs needed for an authenticated GET /v2/usage.
export class LegacyTenantDO extends DurableObject {
  async verifyApiKey() {
    return { tenantId: "tnt_skew", keyId: "fixture", scopes: ["billing:read"] };
  }

  async getUsageDays() {
    return [{ day: "2026-12-01", model: "fixture", kind: "turn", cost: 1, platformCost: 1,
      responses: 1, input: 12, output: 3, vmMs: 0, agentMs: 5 }];
  }
}
