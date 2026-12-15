import { KV_MAX_AGE_MS, KV_MAX_DEPTH, KV_STATELESS_WAITER_TTL_MS } from "../../worker/src/tenant/admission-queue.ts";
import { readProfileOrNull } from "../../worker/src/tenant/accounts.ts";
import { peekRateBucketSync, RUNS_RATE_BUCKET_KEY } from "../../worker/src/tenant/agents.ts";
import type { Tenant } from "../../worker/src/tenant/context.ts";
import app, { AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
import { nextEnqueuingRecoveryAt } from "../../worker/src/agent/runs.ts";
import { mintTenantApiKey } from "../../worker/src/crypto.ts";
import { getTenantStub } from "../../worker/src/tenant-do.ts";
import { apiError } from "../../worker/src/lib/reliable.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { AgentConfig, Env } from "../../worker/src/types.ts";

/** Exposes TenantDO concurrency & admission-queue controls so E2E tests can test tight limits, bounds, races and restarts. */
export class TenantDO extends RuntimeTenantDO {
  private failAcquireMode: null | "missing_rpc" | "server_error" | "queue_full" = null;
  private delayAcquireMs = 0;
  private acquireCalls = 0;
  private failNextSetAlarmCount = 0;
  private setAlarmCalls = 0;
  private failNextAcquireStateless = false;
  private dropNextStatelessWait = false;
  private lostAcquireStatus?: string;
  private admittedWaitReplies = 0;
  private confirmationCalls = 0;
  private confirmedClaims = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = ctx.storage;
    const setAlarm = storage.setAlarm.bind(storage);
    storage.setAlarm = async (...args) => {
      this.setAlarmCalls++;
      if (this.failNextSetAlarmCount > 0) {
        this.failNextSetAlarmCount--;
        throw new Error("synthetic setAlarm failure");
      }
      return setAlarm(...args);
    };
  }

  override async acquireOrEnqueueStatelessRun(input: Parameters<RuntimeTenantDO["acquireOrEnqueueStatelessRun"]>[0]) {
    const res = await super.acquireOrEnqueueStatelessRun(input);
    if (this.failNextAcquireStateless) {
      this.failNextAcquireStateless = false;
      this.lostAcquireStatus = res.status;
      throw new Error("synthetic lost acquireOrEnqueueStatelessRun reply");
    }
    return res;
  }

  override async waitForQueuedStatelessRun(runId: string, waitSliceMs?: number) {
    const res = await super.waitForQueuedStatelessRun(runId, waitSliceMs);
    if (res.status === "admitted") {
      this.admittedWaitReplies++;
      if (this.dropNextStatelessWait) {
        this.dropNextStatelessWait = false;
        throw new Error("synthetic dropped stateless wait reply");
      }
    }
    return res;
  }

  override confirmStatelessAdmission(runId: string) {
    this.confirmationCalls++;
    const res = super.confirmStatelessAdmission(runId);
    if (res.confirmed) this.confirmedClaims++;
    return res;
  }

  override async acquireOrEnqueueRun(
    input: Parameters<RuntimeTenantDO["acquireOrEnqueueRun"]>[0],
  ): ReturnType<RuntimeTenantDO["acquireOrEnqueueRun"]> {
    this.acquireCalls++;
    if (this.delayAcquireMs > 0) {
      await new Promise((r) => setTimeout(r, this.delayAcquireMs));
    }
    if (this.failAcquireMode === "missing_rpc") {
      throw new Error('RPC receiver does not implement the method "acquireOrEnqueueRun"');
    }
    if (this.failAcquireMode === "server_error") {
      throw new Error("Simulated transient 500 from TenantDO.acquireOrEnqueueRun");
    }
    if (this.failAcquireMode === "queue_full") {
      throw apiError("admission_queue_full", "Simulated race admission queue full");
    }
    return super.acquireOrEnqueueRun(input);
  }

  async queueFixture(
    action: string,
    body: {
      runId?: string;
      agentId?: string;
      ttlMs?: number;
      limit?: number;
      rateLimitRpm?: number;
      rateTokens?: number;
      rateUpdatedAt?: number;
      maxDepth?: number | null;
      maxAgeMs?: number | null;
      costUsd?: number;
      refId?: string;
      mode?: null | "missing_rpc" | "server_error" | "queue_full";
      delayMs?: number;
      model?: string;
      kind?: "agent" | "stateless";
      includeProviderCredentials?: boolean;
      count?: number;
      provider?: string;
      lastDispatchAt?: number;
      waiterExpiresAt?: number;
      expiresAt?: number;
    },
  ) {
    switch (action) {
      case "evict":
        this.ctx.abort("fixture-evict");
        return { evicted: true };
      case "setStatelessWaiterTtl":
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO tenant_kv (k, v) VALUES (?1, ?2)",
          KV_STATELESS_WAITER_TTL_MS, String(body.ttlMs));
        return { ok: true };
      case "ageQueueRow":
        this.ctx.storage.sql.exec(
          `UPDATE admission_queue SET last_dispatch_at = COALESCE(?2, last_dispatch_at),
             waiter_expires_at = COALESCE(?3, waiter_expires_at), expires_at = COALESCE(?4, expires_at)
           WHERE (?1 IS NULL OR run_id = ?1)`,
          body.runId ?? null, body.lastDispatchAt ?? null, body.waiterExpiresAt ?? null, body.expiresAt ?? null,
        );
        return { ok: true };
      case "failNextAlarmRearm":
        this.failNextSetAlarmCount = Number(body.count ?? 1);
        return { ok: true, setAlarmCalls: this.setAlarmCalls };
      case "failNextAcquireStatelessAfterCommit":
        this.failNextAcquireStateless = true;
        return { ok: true };
      case "dropNextStatelessWaitReply":
        this.dropNextStatelessWait = true;
        return { ok: true };
      case "acquireStats":
        return { acquireCalls: this.acquireCalls, lostAcquireStatus: this.lostAcquireStatus };
      case "statelessStats":
        return {
          admittedWaitReplies: this.admittedWaitReplies,
          confirmationCalls: this.confirmationCalls,
          confirmedClaims: this.confirmedClaims,
        };
      case "corruptProviderKey": {
        // Keep the TEXT envelope and IV valid. Change the first base64url digit of the ciphertext.
        const sql = this.ctx.storage.sql;
        const sealed = sql.exec<{ sealed_api_key: string }>(
          "SELECT sealed_api_key FROM provider_keys WHERE provider = ?", body.provider!,
        ).one().sealed_api_key;
        const i = sealed.lastIndexOf(".") + 1;
        const corrupt = sealed.slice(0, i) + (sealed[i] === "A" ? "B" : "A") + sealed.slice(i + 1);
        const changes = sql.exec("UPDATE provider_keys SET sealed_api_key = ? WHERE provider = ?", corrupt, body.provider!).rowsWritten;
        return { ok: true, changes };
      }
      case "inspectRateTokens": {
        const tenant = this as unknown as Tenant;
        const { tokens, capacity } = peekRateBucketSync(tenant, readProfileOrNull(tenant), RUNS_RATE_BUCKET_KEY, Date.now());
        const sql = this.ctx.storage.sql;
        return {
          tokens, capacity,
          activeLeases: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM active_leases").one().n,
          queueRows: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM admission_queue").one().n,
        };
      }
      case "limit":
        return this.updateTenantLimits({ concurrencyLimit: body.limit });
      case "rateLimit":
        return this.updateTenantLimits({ rateLimitRpm: body.rateLimitRpm });
      case "setRateTokens":
        this.ctx.storage.sql.exec(
          `INSERT INTO rate_buckets (bucket_key, tokens, updated_at) VALUES ('runs', ?1, ?2)
           ON CONFLICT(bucket_key) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`,
          body.rateTokens ?? 0, body.rateUpdatedAt ?? Date.now(),
        );
        return { ok: true };
      case "queueLimits":
        this.ctx.storage.transactionSync(() => {
          for (const [key, value] of [[KV_MAX_DEPTH, body.maxDepth], [KV_MAX_AGE_MS, body.maxAgeMs]] as const) {
            if (value === undefined) continue;
            if (value === null) this.ctx.storage.sql.exec("DELETE FROM tenant_kv WHERE k = ?", key);
            else this.ctx.storage.sql.exec("INSERT OR REPLACE INTO tenant_kv (k, v) VALUES (?, ?)", key, String(value));
          }
        });
        return { maxDepth: body.maxDepth, maxAgeMs: body.maxAgeMs };
      case "acquire":
        return this.acquireSlot(body.runId!, body.agentId!, body.ttlMs);
      case "acquireOrEnqueue":
        if (body.kind === "stateless") {
          return this.acquireOrEnqueueStatelessRun({ runId: body.runId!, model: body.model ?? "mock/default" });
        }
        return this.acquireOrEnqueueRun({
          runId: body.runId!,
          agentId: body.agentId!,
          model: body.model ?? "mock/default",
          skipAbuseAdmit: true,
          includeProviderCredentials: body.includeProviderCredentials,
        });
      case "release":
        await this.releaseSlot(body.runId!);
        return { released: true };
      case "alarm":
        await this.makeAlarmJobsDue();
        await this.alarm();
        return { fired: true };
      case "failAcquire":
        this.failAcquireMode = body.mode ?? null;
        return { mode: this.failAcquireMode };
      case "delayAcquire":
        this.delayAcquireMs = body.delayMs ?? 0;
        return { delayMs: this.delayAcquireMs };
      case "markDispatching": {
        this.ctx.storage.sql.exec(
          `UPDATE admission_queue SET state = 'dispatching', last_dispatch_at = ?1 WHERE run_id = ?2`,
          Date.now(),
          body.runId!,
        );
        return { ok: true };
      }
      case "inspectQueue": {
        const activeLeases = this.ctx.storage.sql
          .exec<{ run_id: string; agent_id: string }>(`SELECT run_id, agent_id FROM active_leases`)
          .toArray();
        const queueRows = this.ctx.storage.sql
          .exec<{ run_id: string; agent_id: string; state: string; kind: string; reason: string; fail_code: string | null }>(
            `SELECT run_id, agent_id, state, kind, reason, fail_code FROM admission_queue ORDER BY seq`,
          )
          .toArray();
        return { activeLeases, queueRows };
      }
      case "settle":
        return this.settleUsage({
          refId: body.refId ?? `fixture:${Date.now()}`,
          responseCount: 1,
          model: "azure/gpt-6.1-terra",
          inputTokens: 100,
          outputTokens: 50,
          vmMs: 0,
          costUsd: body.costUsd ?? 1,
          note: "fixture balance drain",
        });
      default:
        throw new Error(`unknown queue fixture action ${action}`);
    }
  }
}

/** Exposes AgentDO test controls for eviction/restart races, recovery backoff, and missing-RPC simulation. */
export class AgentDO extends RuntimeAgentDO {
  private simulateMissingCancel = false;

  private failNextFailQueuedCount = 0;
  private failQueuedCalls = 0;
  private legacyDefaultReject = false;

  override async failQueuedRun(runId: string, code: string, message: string) {
    this.failQueuedCalls++;
    if (this.failNextFailQueuedCount > 0) {
      this.failNextFailQueuedCount--;
      throw new Error("synthetic transient failQueuedRun error");
    }
    return super.failQueuedRun(runId, code, message);
  }

  private applyLegacyRejectMode(
    body: Parameters<RuntimeAgentDO["startRun"]>[0],
    hints?: Parameters<RuntimeAgentDO["startRun"]>[1],
  ): Parameters<RuntimeAgentDO["startRun"]>[0] {
    if (!this.legacyDefaultReject) return body;
    if (body.admission === undefined) return { ...body, admission: "reject" };
    if (body.admission === "queue" && (body.wait ?? true) && body.whileRunning !== "steer" && !hints?.waitForQueued) {
      return { ...body, wait: false };
    }
    return body;
  }

  override startRun(...[body, hints, sessionBudgetUsd]: Parameters<RuntimeAgentDO["startRun"]>) {
    return super.startRun(this.applyLegacyRejectMode(body, hints), hints, sessionBudgetUsd);
  }

  override initAgent(...[incoming, initialRun]: Parameters<RuntimeAgentDO["initAgent"]>) {
    return super.initAgent(incoming, initialRun && {
      ...initialRun, input: this.applyLegacyRejectMode(initialRun.input, initialRun.hints),
    });
  }

  override async cancelRun(runId: string): ReturnType<RuntimeAgentDO["cancelRun"]> {
    if (this.simulateMissingCancel) {
      throw new Error('RPC receiver does not implement the method "cancelRun"');
    }
    return super.cancelRun(runId);
  }

  async agentFixture(
    action: string,
    body: {
      runId?: string;
      startedAt?: number;
      missingCancel?: boolean;
      count?: number;
      enabled?: boolean;
      lineage?: string;
      input?: Parameters<RuntimeAgentDO["startRun"]>[0];
    },
  ) {
    // Access internal state safely for test inspection/injection.
    const self = this as unknown as {
      ensureSql: () => void;
      requireConfig: () => AgentConfig;
      writeConfig: (cfg: AgentConfig) => void;
      preRunHints: Map<string, unknown>;
      enqueuingRetryState: Map<string, { attempts: number; nextRetryAt: number }>;
      runPeriodicTasks: () => Promise<void>;
    };
    self.ensureSql();
    switch (action) {
      case "failNextFailQueuedRun":
        this.failNextFailQueuedCount = Number(body.count ?? 1);
        return { ok: true, failQueuedCalls: this.failQueuedCalls };
      case "failQueuedStats":
        return { failQueuedCalls: this.failQueuedCalls };
      case "legacyDefaultRejectMode":
        this.legacyDefaultReject = Boolean(body.enabled);
        return { ok: true };
      case "setLineage": {
        const cfg = self.requireConfig();
        self.writeConfig({ ...cfg, lineage: body.lineage ?? "lin-fixture-1" });
        return { lineage: body.lineage ?? "lin-fixture-1" };
      }
      case "evict":
        this.ctx.abort("test agent isolate eviction");
        return { evicted: true };
      case "startRun":
        return this.startRun(body.input!);
      case "setMissingCancel":
        this.simulateMissingCancel = Boolean(body.missingCancel);
        return { missingCancel: this.simulateMissingCancel };
      case "clearPreRunHints":
        self.preRunHints.clear();
        return { cleared: true };
      case "insertEnqueuingRun": {
        const runId = body.runId!;
        const startedAt = body.startedAt ?? Date.now();
        this.ctx.storage.sql.exec(
          `INSERT INTO runs (id, status, while_running, prompt, text, usage_json, max_steps, started_at, admission_state, queued_at)
             VALUES (?1, 'queued', 'queue', 'injected-enqueuing', '', '{}', 0, ?2, 'enqueuing', ?2)`,
          runId,
          startedAt,
        );
        return { runId, startedAt };
      }
      case "runPeriodic":
        await self.runPeriodicTasks();
        return { ran: true };
      case "enqueuingState": {
        const nextDueAt = nextEnqueuingRecoveryAt(this as unknown as Parameters<typeof nextEnqueuingRecoveryAt>[0]);
        const retry = body.runId ? (self.enqueuingRetryState.get(body.runId) ?? null) : null;
        return { nextDueAt, retry };
      }
      case "countRunFiles": {
        const total = Number(
          this.ctx.storage.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM run_files`).one().cnt ?? 0,
        );
        const runs = Number(
          this.ctx.storage.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM runs`).one().cnt ?? 0,
        );
        return { runFiles: total, runs };
      }
      default:
        throw new Error(`unknown agent fixture action ${action}`);
    }
  }
}

const fixtureAborts = new Map<string, AbortController>();

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith("/_queue_fixture_abort/") && request.method === "POST") {
      const id = decodeURIComponent(pathname.slice("/_queue_fixture_abort/".length));
      const ctl = fixtureAborts.get(id);
      if (ctl) {
        fixtureAborts.delete(id);
        ctl.abort(new DOMException("Client aborted", "AbortError"));
      }
      return Response.json({ aborted: Boolean(ctl) });
    }
    if (pathname === "/_queue_text_tenant" && request.method === "POST") {
      const tenantId = env.BUILDER_CUTOVER_CREDIT_TENANT_ID!;
      const minted = await mintTenantApiKey(tenantId);
      await getTenantStub(env, tenantId).initTenant({
        tenantId, name: "queue text", initialCreditsUsd: 0, concurrencyLimit: 1,
        keyId: minted.id, keyPrefix: minted.prefix, keyHash: minted.keyHash,
      });
      return Response.json({ tenantId, apiKey: minted.token });
    }
    const tenantMatch = /^\/_queue_fixture\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (tenantMatch) {
      const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantMatch[1]!)) as unknown as TenantDO;
      try {
        const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
        return Response.json(await tenant.queueFixture(tenantMatch[2]!, body));
      } catch (error) {
        return toApiErrorResponse(error);
      }
    }
    const agentMatch = /^\/_agent_fixture\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (agentMatch) {
      const agent = env.AGENT_DO.get(env.AGENT_DO.idFromName(agentMatch[1]!)) as unknown as AgentDO;
      try {
        const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
        return Response.json(await agent.agentFixture(agentMatch[2]!, body));
      } catch (error) {
        return toApiErrorResponse(error);
      }
    }
    const abortId = request.headers.get("x-fixture-abort-id");
    if (abortId) {
      const ctl = new AbortController();
      fixtureAborts.set(abortId, ctl);
      const wrapped = new Request(request, {
        signal: AbortSignal.any([request.signal, ctl.signal]),
      });
      try {
        return await app.fetch(wrapped, env, ctx);
      } finally {
        if (fixtureAborts.get(abortId) === ctl) fixtureAborts.delete(abortId);
      }
    }
    return app.fetch(request, env, ctx);
  },
};
