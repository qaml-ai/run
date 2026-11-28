import app, { AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { enqueueSettlement, settlementBackoffMs } from "../../worker/src/pi/settlement-outbox.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";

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

export class AgentDO extends RuntimeAgentDO {
  outbox(): Array<{ refId: string; kind: string; attempts: number; nextAttemptAt: number; costUsd: number }> {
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
        costUsd: (JSON.parse(row.input_json) as { costUsd: number }).costUsd,
      }));
  }

  runStatuses(): Array<{ id: string; status: string }> {
    return this.ctx.storage.sql
      .exec<{ id: string; status: string }>("SELECT id, status FROM runs ORDER BY started_at")
      .toArray();
  }

  backoffSchedule(): number[] {
    return Array.from({ length: 16 }, (_, attempts) => settlementBackoffMs(attempts));
  }

  /** The lifecycle job that runs the periodic drain, as scheduled right now. */
  periodicJobTime(): number | null {
    const rows = this.ctx.storage.sql
      .exec<{ time: number }>("SELECT time FROM cf_agents_jobs WHERE id = 'camelrun:periodic'")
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
          case "redeliver": {
            const body = await request.json<{ refId: string; tenantId: string; costUsd: number }>();
            await stub.redeliver(body.refId, body.tenantId, body.costUsd);
            return new Response(null, { status: 204 });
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
