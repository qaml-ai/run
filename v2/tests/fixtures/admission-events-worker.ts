import app, { TenantDO as Base } from "../../worker/src/index.ts";
import { recordQueueAdmissionEventSync, recordAdmissionEventSync } from "../../worker/src/tenant/admission-events.ts";
import { KV_MAX_AGE_MS, KV_MAX_DEPTH } from "../../worker/src/tenant/admission-queue.ts";
import { RUNS_RATE_BUCKET_KEY, writeRateBucketSync } from "../../worker/src/tenant/agents.ts";
import { opsAdmissionEvents } from "../../worker/src/ops-api.ts";
import { extractApiError, type Env } from "../../worker/src/types.ts";
import { withTimeout } from "../../worker/src/lib/reliable.ts";
import type { Tenant } from "../../worker/src/tenant/context.ts";
import type { AdmissionInput } from "../../worker/src/admission-events.ts";
export { AgentDO, SignupGuardDO } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
export { FakeBrowser } from "./browser-billing-worker.ts";

type Point = NonNullable<Parameters<AnalyticsEngineDataset["writeDataPoint"]>[0]>;
export class TenantDO extends Base {
  private points: Point[];
  constructor(ctx: DurableObjectState, env: Env) {
    const points: Point[] = [];
    super(ctx, { ...env, ANALYTICS: { writeDataPoint(point) {
      if (point?.blobs?.[0] === "admission_event") points.push(point);
    } } });
    this.points = points;
  }

  // Keep the real lease until the test has observed rejection, queueing or expiry.
  // Only the selected agent waits. Other agents and the queue alarm continue normally.
  private slotGate?: { agentId: string; held: PromiseWithResolvers<string>; resume: PromiseWithResolvers<void> };

  override async releaseSlot(...args: Parameters<Base["releaseSlot"]>) {
    const gate = this.slotGate;
    if (gate && this.ctx.storage.sql.exec(
      "SELECT 1 FROM active_leases WHERE run_id=? AND agent_id=?", args[0], gate.agentId,
    ).toArray().length) {
      gate.held.resolve(args[0]);
      await gate.resume.promise;
    }
    return super.releaseSlot(...args);
  }

  async exercise(action: string, payload?: any) {
    const tenant = this as unknown as Tenant;
    const sql = this.ctx.storage.sql;
    if (action === "hold-slot") {
      if (this.slotGate) throw new Error("Slot gate already armed");
      this.slotGate = { agentId: payload.agentId, held: Promise.withResolvers<string>(), resume: Promise.withResolvers<void>() };
      return true;
    }
    if (action === "slot-held") {
      if (!this.slotGate) throw new Error("Slot gate not armed");
      return withTimeout(this.slotGate.held.promise, 10_000, "waiting for blocker to release its slot");
    }
    if (action === "resume-slot") {
      this.slotGate?.resume.resolve();
      this.slotGate = undefined;
      return true;
    }
    if (action === "points") return this.points;
    if (action === "fund") {
      await this.addCredits({ amountUsd: 10, refId: "stripe:fixture_funded", kind: "topup" });
      return true;
    }
    if (action === "set-limits") {
      await this.updateTenantLimits({
        concurrencyLimit: payload?.concurrencyLimit,
        rateLimitRpm: payload?.rateLimitRpm,
        audit: { actor: "test" },
      });
      for (const [k, v] of [[KV_MAX_DEPTH, payload?.maxDepth], [KV_MAX_AGE_MS, payload?.maxAgeMs]] as const) {
        if (v == null) sql.exec("DELETE FROM tenant_kv WHERE k = ?", k);
        else sql.exec("INSERT OR REPLACE INTO tenant_kv (k, v) VALUES (?, ?)", k, String(v));
      }
      if (payload?.rateLimitRpm !== undefined) writeRateBucketSync(tenant, RUNS_RATE_BUCKET_KEY, Math.max(10, payload.rateLimitRpm), Date.now());
      return true;
    }
    if (action === "drain-runs-bucket") {
      writeRateBucketSync(tenant, RUNS_RATE_BUCKET_KEY, payload?.tokens ?? 0, Date.now());
      return true;
    }
    if (action === "check-api-limit") {
      writeRateBucketSync(tenant, "api", 0, Date.now());
      try {
        await this.checkRateLimit("api", 1, "mcp");
        throw new Error("Expected rate_limited");
      } catch (err) {
        const api = extractApiError(err);
        return { status: api?.status, code: api?.code };
      }
    }
    if (action === "replay-queue") {
      return this.acquireOrEnqueueRun({ runId: payload.runId, agentId: payload.agentId, model: "mock/default", origin: "compat" });
    }
    if (action === "confirm-stateless") return this.confirmStatelessAdmission(payload.runId);
    if (action === "drop-table") {
      await this.getProfile();
      sql.exec("DROP TABLE IF EXISTS admission_events");
      return true;
    }
    if (action === "browser") {
      await this.addCredits({ amountUsd: 5, refId: "initial_grant", kind: "grant" });
      await this.updateTenantLimits({ browserSessionLimit: 1, audit: { actor: "test" } });
      return this.acquireBrowserSessionLease("blocker", "held", 60000);
    }
    if (action === "storage") {
      try { await this.beginAbuseStorageWrites([{ key: "one", bytes: 1 }, { key: "two", bytes: 1024 }]); }
      catch { return sql.exec("SELECT COUNT(*) AS n FROM abuse_storage_writes").one(); }
      throw new Error("Expected a quota refusal");
    }
    if (action === "adapter") {
      const fields = { kind: "stateless", reason: "rate_limit", runId: "adapter", agentId: "unit" } as const;
      recordQueueAdmissionEventSync(tenant, "enqueued", { ...fields, queuePosition: 3, retryAfterMs: 200 });
      recordQueueAdmissionEventSync(tenant, "dequeued", { ...fields, waitMs: 250 });
      recordQueueAdmissionEventSync(tenant, "expired", { ...fields, waitMs: 700, code: "admission_queue_timeout" });
      recordAdmissionEventSync(tenant, { kind: "queue_expired", runId: fields.runId, detail: "orphan" });
      return true;
    }
    if (action === "prune") {
      await this.getProfile();
      sql.exec("WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<50047) " +
        "INSERT INTO admission_events(at,kind) SELECT ?,'queued' FROM seq", Date.now());
      recordAdmissionEventSync(tenant, { kind: "agent_busy" });
      const capped = sql.exec("SELECT MIN(id) AS first, COUNT(*) AS n FROM admission_events").one();
      sql.exec("UPDATE admission_events SET at = 0 WHERE id = 50000");
      sql.exec("INSERT INTO admission_events(id,at,kind) VALUES(50175,?,'queued')", Date.now());
      recordAdmissionEventSync(tenant, { kind: "agent_busy" });
      const expired = sql.exec("SELECT COUNT(*) AS remaining FROM admission_events WHERE at = 0").one();
      sql.exec("DROP TABLE admission_events");
      recordAdmissionEventSync(tenant, { kind: "agent_busy" });
      return { capped, expired };
    }
    throw new Error("Unknown fixture");
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/_fixture/")) return app.fetch(request, env, ctx);
    if (request.headers.get("X-Admin-Key") !== env.ADMIN_SECRET) return new Response(null, { status: 401 });
    const [, , id, action] = url.pathname.split("/");
    const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(id!)) as unknown as TenantDO;
    const body = request.method === "POST" ? await request.json().catch(() => undefined) : undefined;
    if (action === "record") {
      for (const input of body as AdmissionInput[]) await stub.recordAdmissionEvent(input);
      return Response.json(true);
    }
    if (action === "wae") {
      let sql = "";
      const report = await opsAdmissionEvents({ ...env, CF_ANALYTICS_API_TOKEN: "fixture" }, Object.fromEntries(url.searchParams),
        async (_, init) => {
          sql = String(init?.body);
          return Response.json({ data: [{ tenant: id, kind: "dequeued", events: "7", p90: 250 }] });
        });
      return Response.json({ ...report, sql });
    }
    return Response.json(await stub.exercise(action!, body));
  },
};
