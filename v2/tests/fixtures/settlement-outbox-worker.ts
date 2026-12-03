import app, { AgentDO as RuntimeAgentDO, AgentDeletionWorkflow as RuntimeAgentDeletionWorkflow, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { enqueueSettlement, ensureRunSettlementColumn, settlementBackoffMs } from "../../worker/src/pi/settlement-outbox.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";
import { runDeletionSteps } from "../helpers/agent-deletion-steps.ts";

/** TenantDO whose settleUsage can be made to fail N times, counting every attempt. */
export class TenantDO extends RuntimeTenantDO {
  private failures = 0;
  private attempts = 0;

  failNextSettlements(count: number): void {
    this.failures = count;
  }

  settlementAttempts(): number {
    return this.attempts;
  }

  override async settleUsage(input: Parameters<RuntimeTenantDO["settleUsage"]>[0]) {
    this.attempts++;
    if (this.failures > 0) {
      this.failures--;
      throw new Error("Synthetic TenantDO settlement failure");
    }
    return super.settleUsage(input);
  }

  ledgerRefs(): Array<{ refId: string; amountUsd: number }> {
    return this.ctx.storage.sql
      .exec<{ ref_id: string; amount_usd: number }>("SELECT ref_id, amount_usd FROM credit_ledger ORDER BY rowid")
      .toArray()
      .map((row) => ({ refId: row.ref_id, amountUsd: row.amount_usd }));
  }
}

/** The deletion Workflow with one-second retries. */
export class AgentDeletionWorkflow extends RuntimeAgentDeletionWorkflow {
  protected override readonly retries = {
    step: { retries: { limit: 30, delay: "1 second" as const, backoff: "constant" as const } },
    flush: { retries: { limit: 120, delay: "1 second" as const, backoff: "constant" as const } },
    vm: { retries: { limit: 30, delay: "1 second" as const, backoff: "constant" as const } },
    repos: { retries: { limit: 30, delay: "1 second" as const, backoff: "constant" as const } },
  };
}

export class AgentDO extends RuntimeAgentDO {
  private failNextStartRuns = 0;
  private onOldCode = false;

  /** Answers as an object still on code from before the deletion steps (deferred updates) would. */
  simulateOldCode(on: boolean): void {
    this.onOldCode = on;
  }

  override async agentDeletionSupport() {
    if (this.onOldCode) throw new Error('RPC receiver does not implement the method "agentDeletionSupport".');
    return super.agentDeletionSupport();
  }

  configPresent(): boolean {
    return (this as unknown as { readConfigOrNull(): unknown }).readConfigOrNull() !== null;
  }

  /** The deletion Workflow's steps, in this object. */
  destroyAgent() {
    const cfg = (this as unknown as { readConfigOrNull(): { tenantId: string; id: string } | null }).readConfigOrNull();
    if (!cfg) throw new Error("fixture agent has no config");
    return runDeletionSteps(this, cfg.tenantId, cfg.id);
  }

  failStartRuns(count: number): void {
    this.failNextStartRuns = count;
  }

  override async startRun(...args: Parameters<RuntimeAgentDO["startRun"]>) {
    if (this.failNextStartRuns > 0) {
      this.failNextStartRuns--;
      throw new Error("Synthetic scheduled startRun failure");
    }
    return super.startRun(...args);
  }

  /** Insert a due schedule directly so runPeriodicTasks fires it immediately. */
  seedDueSchedule(id: string, prompt: string, intervalSeconds = 60): void {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO schedules (id, interval_seconds, cron_expr, time_zone, prompt, next_due_at, enabled)
       VALUES (?1, ?2, NULL, NULL, ?3, 0, 1)`,
      id,
      intervalSeconds,
      prompt,
    );
  }

  outbox(): Array<{ model: string; refId: string; kind: string; attempts: number; nextAttemptAt: number; costUsd: number }> {
    return this.ctx.storage.sql
      .exec<{ ref_id: string; kind: string; attempts: number; next_attempt_at: number; input_json: string }>(
        "SELECT ref_id, kind, attempts, next_attempt_at, input_json FROM settlements ORDER BY created_at",
      )
      .toArray()
      .map((row) => ({
        refId: row.ref_id,
        kind: row.kind,
        attempts: row.attempts,
        nextAttemptAt: row.next_attempt_at,
        model: (JSON.parse(row.input_json) as { model: string }).model,
        costUsd: (JSON.parse(row.input_json) as { costUsd: number }).costUsd,
      }));
  }

  runStatuses(): Array<{ id: string; status: string; settlementEnqueuedAt: number | null }> {
    return this.ctx.storage.sql
      .exec<{ id: string; status: string; settlement_enqueued_at: number | null }>(
        "SELECT id, status, settlement_enqueued_at FROM runs ORDER BY started_at",
      )
      .toArray()
      .map((row) => ({ id: row.id, status: row.status, settlementEnqueuedAt: row.settlement_enqueued_at }));
  }

  /** Insert a run row directly, as an older build would have left it (no charge-owed row, no stamp). */
  seedRun(input: { id: string; status: string; costUsd: number; endedAt: number | null; stamped?: boolean }): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO runs (id, status, prompt, usage_json, started_at, ended_at, settlement_enqueued_at)
       VALUES (?1, ?2, 'seeded', ?3, ?4, ?5, ?6)`,
      input.id,
      input.status,
      JSON.stringify(input.costUsd > 0
        ? { inputTokens: 1_000, outputTokens: 100, costUsd: input.costUsd, vmMs: 0 }
        : { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 }),
      (input.endedAt ?? Date.now()) - 1_000,
      input.endedAt,
      input.stamped ? (input.endedAt ?? Date.now()) : null,
    );
  }

  /** Re-run the schema step that adds the stamp column, as a deploy onto a pre-outbox object would. */
  dropAndMigrateSettlementColumn(): void {
    this.ctx.storage.sql.exec("ALTER TABLE runs DROP COLUMN settlement_enqueued_at");
    ensureRunSettlementColumn(this.ctx.storage.sql);
  }

  async runPeriodic(): Promise<void> {
    await (this as unknown as { runPeriodicTasks(): Promise<void> }).runPeriodicTasks();
  }

  backoffSchedule(): number[] {
    return Array.from({ length: 16 }, (_, attempts) => settlementBackoffMs(attempts));
  }

  /** The alarm job that runs the periodic drain, as scheduled right now. */
  periodicJobTime(): number | null {
    const rows = this.ctx.storage.sql
      .exec<{ time: number }>("SELECT time FROM camelrun_alarm_jobs WHERE id = 'camelrun:periodic'")
      .toArray();
    return rows[0]?.time ?? null;
  }

  /** Seed a due owed row that has already failed `attempts` times, then run the periodic drain once. */
  async seedAndDrain(refId: string, tenantId: string, attempts: number): Promise<void> {
    enqueueSettlement(this.ctx.storage.sql, {
      refId,
      tenantId,
      kind: "run",
      input: { model: "azure/gpt-6.2-sol", inputTokens: 1, outputTokens: 1, vmMs: 0, costUsd: 0.001 },
    }, 0);
    this.ctx.storage.sql.exec("UPDATE settlements SET attempts = ?1 WHERE ref_id = ?2", attempts, refId);
    await (this as unknown as { runPeriodicTasks(): Promise<void> }).runPeriodicTasks();
  }

  /** Seed a settlement outbox row with an explicit next_attempt_at (e.g., backed off in the future). */
  seedOutboxRow(refId: string, tenantId: string, costUsd: number, nextAttemptAt = Date.now()): void {
    enqueueSettlement(this.ctx.storage.sql, {
      refId,
      tenantId,
      kind: "run",
      input: { model: "azure/gpt-6.2-sol", inputTokens: 1, outputTokens: 1, vmMs: 0, costUsd },
    }, nextAttemptAt);
  }

  /** Re-deliver a charge now: re-insert its row if it was settled, make it due, drain through the periodic job. */
  async redeliver(refId: string, tenantId: string, costUsd: number): Promise<void> {
    enqueueSettlement(this.ctx.storage.sql, {
      refId,
      tenantId,
      kind: "run",
      input: { model: "azure/gpt-6.2-sol", inputTokens: 1, outputTokens: 1, vmMs: 0, costUsd },
    }, 0);
    this.ctx.storage.sql.exec("UPDATE settlements SET next_attempt_at = 0 WHERE ref_id = ?1", refId);
    await (this as unknown as { runPeriodicTasks(): Promise<void> }).runPeriodicTasks();
  }

  /**
   * Race an in-flight triggerDream() that enqueues a billable settlement against destroyAgent(),
   * while verifying concurrent auxiliary calls (triggerDream, compactHistory) are rejected with 409.
   */
  async destroyDuringInFlightDream(refId: string, tenantId: string, costUsd: number): Promise<{
    deleted: boolean;
    deletedEarly: boolean;
    dreamRejectedStatus: number | null;
    dreamRejectedCode: string | null;
    compactRejectedStatus: number | null;
    compactRejectedCode: string | null;
  }> {
    let resolveStarted!: () => void;
    const started = new Promise<void>((r) => { resolveStarted = r; });
    let resolveProceed!: () => void;
    const proceed = new Promise<void>((r) => { resolveProceed = r; });

    const engine = (this as unknown as {
      ensurePiEngine(): { consolidateDream: () => Promise<{ ok: boolean; path: string; commit: string; summary: string }> };
    }).ensurePiEngine();
    engine.consolidateDream = async () => {
      resolveStarted();
      await proceed;
      enqueueSettlement(this.ctx.storage.sql, {
        refId,
        tenantId,
        kind: "dream",
        input: { model: "azure/gpt-6.2-sol", inputTokens: 500, outputTokens: 50, vmMs: 0, costUsd },
      }, Date.now());
      return { ok: true, path: "MEMORY.md", commit: "c_dream", summary: "ok" };
    };

    const inFlightDream = this.triggerDream();
    await started;

    const deletion = this.destroyAgent();
    const deletedEarly = await Promise.race([
      deletion.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 50)),
    ]);

    let dreamRejectedStatus: number | null = null;
    let dreamRejectedCode: string | null = null;
    try {
      await this.triggerDream();
    } catch (err) {
      const e = err as { status?: number; code?: string };
      dreamRejectedStatus = e.status ?? null;
      dreamRejectedCode = e.code ?? null;
    }

    let compactRejectedStatus: number | null = null;
    let compactRejectedCode: string | null = null;
    try {
      await this.compactHistory();
    } catch (err) {
      const e = err as { status?: number; code?: string };
      compactRejectedStatus = e.status ?? null;
      compactRejectedCode = e.code ?? null;
    }

    resolveProceed();
    const [, deletionRes] = await Promise.all([inFlightDream, deletion]);
    return {
      deleted: deletionRes.deleted,
      deletedEarly,
      dreamRejectedStatus,
      dreamRejectedCode,
      compactRejectedStatus,
      compactRejectedCode,
    };
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const tenant = /^\/_fixture\/tenant\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    const agent = /^\/_fixture\/agent\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    try {
      if (tenant) {
        const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenant[1]!)) as unknown as TenantDO;
        switch (tenant[2]) {
          case "fail": await stub.failNextSettlements(Number(url.searchParams.get("count") ?? "1")); return new Response(null, { status: 204 });
          case "attempts": return Response.json(await stub.settlementAttempts());
          case "ledger": return Response.json(await stub.ledgerRefs());
        }
      }
      if (agent) {
        const stub = env.AGENT_DO.get(env.AGENT_DO.idFromName(agent[1]!)) as unknown as AgentDO;
        switch (agent[2]) {
          case "outbox": return Response.json(await stub.outbox());
          case "backoff": return Response.json(await stub.backoffSchedule());
          case "periodic-job": return Response.json(await stub.periodicJobTime());
          case "seed-drain": {
            const body = await request.json<{ refId: string; tenantId: string; attempts: number }>();
            await stub.seedAndDrain(body.refId, body.tenantId, body.attempts);
            return new Response(null, { status: 204 });
          }
          case "runs": return Response.json(await stub.runStatuses());
          case "seed-run": {
            await stub.seedRun(await request.json());
            return new Response(null, { status: 204 });
          }
          case "migrate-stamp": await stub.dropAndMigrateSettlementColumn(); return new Response(null, { status: 204 });
          case "periodic": await stub.runPeriodic(); return new Response(null, { status: 204 });
          case "redeliver": {
            const body = await request.json<{ refId: string; tenantId: string; costUsd: number }>();
            await stub.redeliver(body.refId, body.tenantId, body.costUsd);
            return new Response(null, { status: 204 });
          }
          case "fail-start-runs": {
            await stub.failStartRuns(Number(url.searchParams.get("count") ?? "1"));
            return new Response(null, { status: 204 });
          }
          case "seed-due-schedule": {
            const body = await request.json<{ id: string; prompt: string; intervalSeconds?: number }>();
            await stub.seedDueSchedule(body.id, body.prompt, body.intervalSeconds);
            return new Response(null, { status: 204 });
          }
          case "seed-outbox": {
            const body = await request.json<{ refId: string; tenantId: string; costUsd: number; nextAttemptAt?: number }>();
            await stub.seedOutboxRow(body.refId, body.tenantId, body.costUsd, body.nextAttemptAt);
            return new Response(null, { status: 204 });
          }
          case "old-code": await stub.simulateOldCode(url.searchParams.get("on") === "1"); return new Response(null, { status: 204 });
          case "config-present": return Response.json(await stub.configPresent());
          case "deletion": return Response.json(await stub.getDeletion());
          case "start-deletion-directly": {
            // Marks the agent deleting and creates its Workflow without the Worker's capability check, as a Workflow
            // started on new code would find an object that has since been rolled back (or not yet updated).
            const body = await request.json<{ tenantId: string }>();
            const instanceId = `delete-agent-${agent[1]}`;
            const record = await stub.beginDeletion({ v: 1, tenantId: body.tenantId, agentId: agent[1]!, instanceId, requestedAt: Date.now() });
            await env.AGENT_DELETION_WORKFLOW!.create({ id: instanceId, params: { v: 1, tenantId: record.tenantId, agentId: record.agentId, agentKey: record.agentKey, requestedAt: record.requestedAt } });
            return Response.json({ instanceId });
          }
          case "destroy-during-dream": {
            const body = await request.json<{ refId: string; tenantId: string; costUsd: number }>();
            return Response.json(await stub.destroyDuringInFlightDream(body.refId, body.tenantId, body.costUsd));
          }
        }
      }
      if (tenant || agent) return new Response(null, { status: 404 });
    } catch (error) {
      return toApiErrorResponse(error);
    }
    return app.fetch(request, env, ctx);
  },
};
