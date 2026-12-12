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
  async usageState() {
    const sql = this.ctx.storage.sql;
    return {
      daily: sql.exec("SELECT * FROM usage_daily ORDER BY day, model").toArray(),
      agents: sql.exec("SELECT * FROM usage_agent_daily ORDER BY day, agent_id, model").toArray(),
      since: sql.exec<{ v: string }>("SELECT v FROM tenant_kv WHERE k = 'usage_by_agent_since'").one().v,
    };
  }

  async pruneRetentionBoundary() {
    const today = Date.now();
    for (const age of [400, 401]) {
      const day = new Date(today - age * 86_400_000).toISOString().slice(0, 10);
      this.ctx.storage.sql.exec("INSERT INTO usage_agent_daily (day, agent_id, model) VALUES (?, 'agt_old', ?)", day, `age-${age}`);
    }
    await this.getOpsSnapshot(30);
  }

  async schemaWakeWrites(snapshot: boolean) {
    const changes = () => this.ctx.storage.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
    const before = changes();
    (this as unknown as { schemaReady: boolean }).schemaReady = false;
    if (snapshot) await this.getOpsSnapshot(400);
    else await this.getUsageDays(1);
    return changes() - before;
  }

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

  async inflateAggregates() {
    this.ctx.storage.sql.exec(`
      DELETE FROM ops_aggregate_state;
      UPDATE ledger_totals SET total_usd = total_usd * 2, row_count = row_count * 2;
      UPDATE agent_usage_daily SET responses = responses * 2;
    `);
  }

  // Simulate a tenant that existed before the aggregate trigger.
  async injectLegacy(rows: LegacyRow[]) {
    const sql = this.ctx.storage.sql;
    // Even INSERT OR IGNORE fires a BEFORE INSERT trigger. A second schema pass must skip the marker entirely.
    sql.exec(`CREATE TRIGGER guard_usage_since BEFORE INSERT ON tenant_kv WHEN NEW.k = 'usage_by_agent_since'
      BEGIN SELECT RAISE(ABORT, 'repeated usage_by_agent_since insert'); END`);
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
      pendingBackfill: sql.exec("SELECT 1 FROM ops_aggregate_state WHERE k = 'rebuild_v1'").toArray().length === 0,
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
      model?: string;
      skipLedger?: boolean;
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
              model: input.model ?? "fixture/model",
              inputTokens: 10,
              outputTokens: 20,
              cacheReadTokens: 5,
              vmMs: 11,
              agentMs: 13,
              skipLedger: input.skipLedger,
              note: input.note,
              agentId: input.agentId,
              actor: input.actor,
            }),
          );
        case "legacy":
          return Response.json(await tenant.injectLegacy(input.rows ?? []));
        case "usage":
          return Response.json(await tenant.usageState());
        case "schema-wake":
        case "ops-wake":
          return Response.json(await tenant.schemaWakeWrites(mode === "ops-wake"));
        case "inflate":
          await tenant.inflateAggregates();
          return Response.json(null);
        case "prune-retention":
          await tenant.pruneRetentionBoundary();
          return Response.json(null);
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
