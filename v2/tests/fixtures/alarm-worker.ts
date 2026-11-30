import app, { AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
export * from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";
import { mintTenantApiKey } from "../../worker/src/crypto.ts";
import { SETTLEMENT_INLINE_ATTEMPTS } from "../../worker/src/settlement.ts";
import { getTenantStub } from "../../worker/src/tenant-do.ts";

const textTestTenant = "tnt_0000000000000001";
const chiridionTestTenant = "tnt_0000000000000002";

// Input expiry belongs to pi, which reads `Date.now` through its clock. `expireInputIn` moves it past a
// parked input's 14-day deadline just long enough for the next alarm to wake that call, then puts it back.
let clockOffset = 0;
// The offset is shared by every object in this isolate; only the object whose input it expires resets it, so an
// alarm of an agent from an earlier test cannot put the clock back before this agent's expiry alarm runs.
let clockOwner: string | null = null;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockOffset;

export class TenantDO extends RuntimeTenantDO {
  private modelIndexUpdatesEnabled = true;
  private failTextSettlements = 0;
  private legacyTextRpc = false;

  useLegacyTextRpc(): void {
    this.legacyTextRpc = true;
  }

  override async claimTextRun(key: string): Promise<void> {
    if (this.legacyTextRpc) throw new Error("Existing billing object does not implement claimTextRun");
    return super.claimTextRun(key);
  }

  /** Fail every inline attempt of the next settlement, so the request cannot recover by retrying. */
  failNextTextSettlement(): void {
    this.failTextSettlements = SETTLEMENT_INLINE_ATTEMPTS;
  }

  override async settleUsage(input: Parameters<RuntimeTenantDO["settleUsage"]>[0]) {
    if (this.failTextSettlements > 0) {
      this.failTextSettlements--;
      throw new Error("Synthetic settlement failure");
    }
    return super.settleUsage(input);
  }

  setModelIndexUpdatesEnabled(enabled: boolean): void {
    this.modelIndexUpdatesEnabled = enabled;
  }

  override async authorizeAndPrepareRun(params: Parameters<RuntimeTenantDO["authorizeAndPrepareRun"]>[0]) {
    const result = await super.authorizeAndPrepareRun(params);
    if (!this.modelIndexUpdatesEnabled) delete result.modelIndexUpdates;
    return result;
  }

  override async updateAgentModel(...args: Parameters<RuntimeTenantDO["updateAgentModel"]>) {
    if (!this.modelIndexUpdatesEnabled) throw new Error("The old tenant object has no model update RPC");
    await super.updateAgentModel(...args);
  }
}

export class AgentDO extends RuntimeAgentDO {
  override async alarm(): Promise<void> {
    try {
      await super.alarm();
    } finally {
      if (clockOffset !== 0 && clockOwner === this.ctx.id.toString()) {
        setTimeout(() => {
          clockOffset = 0;
          clockOwner = null;
          // The alarms armed while the clock was ahead are in the future in real time: arm them again.
          void (this as unknown as { alarmJobs: { rearm(): Promise<void> } }).alarmJobs.rearm().catch(() => {});
        }, 500);
      }
    }
  }

  async expireInputIn(seconds: number): Promise<void> {
    clockOffset = 15 * 24 * 3_600_000;
    clockOwner = this.ctx.id.toString();
    const expiresAt = Date.now() + seconds * 1000;
    this.ctx.storage.sql.exec("UPDATE inputs SET expires_at = ? WHERE status = 'pending'", expiresAt);
    await this.ctx.storage.setAlarm(realNow() + seconds * 1000);
  }

  async accelerateWakeup(runId: string): Promise<void> {
    clockOffset = 0; // an earlier test's expiry may still hold the clock ahead
    clockOwner = null;
    if ((await this.ctx.storage.getAlarm()) === null) throw new Error("The accepted turn did not arm a wake-up");
    const old = Date.now() - 360_000;
    this.ctx.storage.sql.exec("UPDATE runs SET started_at = ? WHERE id = ?", old, runId);
    this.ctx.storage.sql.exec("UPDATE events SET created_at = ? WHERE run_id = ?", old, runId);
    await this.ctx.storage.setAlarm(Date.now() + 250);
  }

  resetForTest(): void {
    this.ctx.abort("test isolate reset");
  }

  getStoredStatus(runId: string): string | null {
    // Inspect SQLite without invoking the runtime's cold-start queue recovery.
    return this.ctx.storage.sql.exec<{ status: string }>(
      "SELECT status FROM runs WHERE id = ?", runId,
    ).toArray()[0]?.status ?? null;
  }

  getStallMarker(): string | null {
    return this.ctx.storage.sql.exec<{ v: string }>(
      "SELECT v FROM runtime_kv WHERE k = 'last_stall_queued'",
    ).toArray()[0]?.v ?? null;
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/test-text-tenant" && request.method === "POST") {
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(textTestTenant)) as unknown as TenantDO;
      if (url.searchParams.has("failSettlement")) {
        await stub.failNextTextSettlement();
        return new Response(null, { status: 204 });
      }
      await stub.useLegacyTextRpc();
      const minted = await mintTenantApiKey(textTestTenant);
      await getTenantStub(env, textTestTenant).initTenant({
        tenantId: textTestTenant, name: "text test", initialCreditsUsd: 0, concurrencyLimit: 1,
        keyId: minted.id, keyPrefix: minted.prefix, keyHash: minted.keyHash,
      });
      return Response.json({ apiKey: minted.token });
    }
    if (url.pathname === "/test-chiridion-tenant" && request.method === "POST") {
      const minted = await mintTenantApiKey(chiridionTestTenant);
      await getTenantStub(env, chiridionTestTenant).initTenant({
        tenantId: chiridionTestTenant, name: "Chiridion test", initialCreditsUsd: 0,
        keyId: minted.id, keyPrefix: minted.prefix, keyHash: minted.keyHash,
      });
      return Response.json({ apiKey: minted.token });
    }
    const tenant = /^\/test-model-index\/([^/]+)$/.exec(url.pathname);
    if (tenant && request.method === "POST") {
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenant[1]!)) as unknown as TenantDO;
      await stub.setModelIndexUpdatesEnabled(url.searchParams.get("enabled") === "true");
      return new Response(null, { status: 204 });
    }
    const match = /^\/test-alarm\/([^/]+)$/.exec(url.pathname);
    if (!match) return app.fetch(request, env, ctx);
    const stub = env.AGENT_DO.get(env.AGENT_DO.idFromName(match[1]!)) as unknown as AgentDO;
    const runId = url.searchParams.get("runId");
    if (request.method === "POST" && runId) {
      await stub.accelerateWakeup(runId);
      try {
        await stub.resetForTest();
      } catch {
        return new Response(null, { status: 204 });
      }
      return new Response("Fixture did not reset", { status: 500 });
    }
    if (request.method === "POST") {
      await stub.expireInputIn(1);
      return new Response(null, { status: 204 });
    }
    return Response.json(runId ? await stub.getStoredStatus(runId) : await stub.getStallMarker());
  },
};
