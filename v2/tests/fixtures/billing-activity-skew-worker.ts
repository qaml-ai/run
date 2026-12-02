import { DurableObject } from "cloudflare:workers";
export { default } from "../../worker/src/index.ts";

export class LegacyTenantDO extends DurableObject {
  async verifyApiKey() {
    return { tenantId: "tnt_skew", keyId: "fixture", scopes: ["billing:read"] };
  }

  async getBillingSummary() {
    return { balanceUsd: 7, usage: [], recent: Array.from({ length: 60 }, (_, i) => ({
      id: `row-${60 - i}`, refId: `ref-${60 - i}`, amountUsd: -1, kind: "usage", note: "Agent old (agt_f)", createdAt: 60 - i,
    })) };
  }

  async getInfraCredit() {
    return { remainingUsd: 3 };
  }
}
