import { TenantDO } from "../../worker/src/tenant-do.ts";
import { extractApiError } from "../../worker/src/types.ts";

interface LegacyRow {
  ref: string;
  amountUsd: number;
  kind: string;
  note: string | null;
  ageDays: number;
}

export class OpsAggregatesTestTenant extends TenantDO {
  async ledgerRows() {
    return this.ctx.storage.sql
      .exec<{ ref_id: string; amount_usd: number; kind: string; note: string | null; created_at: number }>(
        "SELECT ref_id, amount_usd, kind, note, created_at FROM credit_ledger ORDER BY rowid",
      )
      .toArray();
  }

  async balance() {
    return Number(
      this.ctx.storage.sql.exec<{ balance_usd: number }>("SELECT balance_usd FROM tenant_profile WHERE id = 1").one()
        .balance_usd,
    );
  }

  /**
   * Simulates a tenant that existed before the aggregate trigger: drops the aggregates, inserts
   * rows straight into credit_ledger, and lets the next call re-run the schema step, which records
   * the backfill cutoff at the current max rowid.
   */
  async injectLegacy(rows: LegacyRow[]) {
    const sql = this.ctx.storage.sql;
    sql.exec("DROP TRIGGER IF EXISTS credit_ledger_ops_aggregates_ai");
    sql.exec("DROP TABLE IF EXISTS ledger_totals");
    sql.exec("DROP TABLE IF EXISTS agent_usage_daily");
    sql.exec("DROP TABLE IF EXISTS ops_aggregate_state");
    const now = Date.now();
    for (const [i, row] of rows.entries()) {
      sql.exec(
        "INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        `legacy-${i}`,
        row.ref,
        row.amountUsd,
        row.kind,
        row.note,
        now - row.ageDays * 86_400_000,
      );
    }
    (this as unknown as { schemaReady: boolean }).schemaReady = false;
    return { inserted: rows.length };
  }

  async aggregates() {
    const sql = this.ctx.storage.sql;
    return {
      totals: sql
        .exec<{ kind: string; total_usd: number; row_count: number }>(
          "SELECT kind, total_usd, row_count FROM ledger_totals ORDER BY kind",
        )
        .toArray(),
      agentDaily: sql
        .exec<{ day: string; note: string; responses: number }>(
          "SELECT day, note, responses FROM agent_usage_daily ORDER BY day, note",
        )
        .toArray(),
      pendingBackfill: sql.exec("SELECT 1 FROM ops_aggregate_state WHERE k = 'backfill_cutoff_rowid'").toArray().length > 0,
    };
  }
}

export default {
  async fetch(request: Request, env: { TEST_TENANT: DurableObjectNamespace<OpsAggregatesTestTenant> }) {
    const [, mode, tenantId] = new URL(request.url).pathname.split("/");
    const tenant = env.TEST_TENANT.getByName(tenantId);
    const input = await request.json<{
      amount?: number;
      ref?: string;
      note?: string;
      agentId?: string;
      actor?: string;
      rows?: LegacyRow[];
      lookbackDays?: number;
    }>();
    try {
      switch (mode) {
        case "init":
          return Response.json(
            await tenant.initTenant({
              tenantId,
              name: tenantId,
              initialCreditsUsd: input.amount,
              keyId: "bare-test",
              keyPrefix: "test",
              keyHash: "hash",
            }),
          );
        case "settle":
          return Response.json(
            await tenant.settleUsage({
              refId: input.ref ?? "",
              costUsd: input.amount ?? 0,
              model: "fixture/model",
              inputTokens: 10,
              outputTokens: 20,
              vmMs: 0,
              note: input.note,
              agentId: input.agentId,
              actor: input.actor,
            }),
          );
        case "legacy":
          return Response.json(await tenant.injectLegacy(input.rows ?? []));
        case "ops":
          return Response.json(await tenant.getOpsSnapshot(input.lookbackDays ?? 30));
        case "read":
          return Response.json({
            ledger: await tenant.ledgerRows(),
            balance: await tenant.balance(),
            aggregates: await tenant.aggregates(),
          });
        default:
          return new Response(null, { status: 404 });
      }
    } catch (error) {
      const info = extractApiError(error);
      return Response.json(
        { code: info?.code ?? "fixture_error", message: error instanceof Error ? error.message : String(error) },
        { status: info?.status ?? 500 },
      );
    }
  },
};
