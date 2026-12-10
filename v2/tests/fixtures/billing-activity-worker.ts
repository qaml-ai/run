import app from "../../worker/src/index.ts";
import { mintTenantApiKey } from "../../worker/src/crypto.ts";
import { TenantDO } from "../../worker/src/tenant-do.ts";
import { extractApiError, type Env } from "../../worker/src/types.ts";

const kinds = ["usage", "topup", "grant", "purchase", "refund"];
const columns = "rowid AS seq, id, ref_id, amount_usd, kind, note, created_at";

export type SeedRow = { id: string; note: string | null; kind?: string; createdAt?: number };

export class BillingTestTenant extends TenantDO {
  async seedLedger(count: number) {
    const sql = this.ctx.storage.sql;
    for (let seq = 1; seq <= count; seq++) {
      const kind = kinds[seq % kinds.length];
      sql.exec("INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?1, ?2, ?3, ?4, ?5)",
        `row-${seq}`, kind === "usage" ? -1 : 1, kind, kind === "usage" ? "Agent old (agt_f)" : kind,
        Math.min(seq, count - 100)); // The newest 101 entries share one timestamp.
    }
    return sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM credit_ledger").one().count;
  }

  async seedRows(rows: SeedRow[], agents: string[], calls: { id: string; agentId: string }[]) {
    const sql = this.ctx.storage.sql;
    for (const id of agents) {
      sql.exec(`INSERT INTO agents_index (id, agent_key, token_hash, sealed_token, model, created_at, updated_at)
        VALUES (?1, ?2, ?1, '', 'fixture', 1, 1)`, id, `key-${id}`);
    }
    for (const call of calls) {
      const reservation = await this.reserveVoiceCall({ ...call, provider: "fixture", limit: calls.length });
      if (!reservation.ok) throw new Error("fixture voice reservation failed");
    }
    for (const row of rows) {
      sql.exec("INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?1, -1, ?2, ?3, ?4)",
        row.id, row.kind ?? "usage", row.note, row.createdAt ?? Date.now());
    }
  }

  async seedUsage(rows: { day: string; model: string; costUsd: number }[]) {
    const sql = this.ctx.storage.sql;
    for (const r of rows) {
      sql.exec(
        "INSERT OR REPLACE INTO usage_daily (day, model, runs_count, input_tokens, output_tokens, cache_read_tokens, vm_ms, agent_ms, cost_usd) VALUES (?1, ?2, 1, 100, 50, 0, 0, 100, ?3)",
        r.day, r.model, r.costUsd,
      );
    }
  }

  async hasVoiceTables() {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'voice_calls'").toArray().length > 0;
  }

  async measurePages(before: number, cursor: string) {
    const sql = this.ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    const statements: { query: string; cursor: { rowsRead: number; rowsWritten: number } }[] = [];
    sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]) => {
      const result = exec<T>(query, ...params);
      statements.push({ query, cursor: result });
      return result;
    };
    const totals = () => {
      let ledgerReads = 0;
      let writes = 0;
      for (const { query, cursor } of statements.splice(0)) {
        if (/\bcredit_ledger\b/i.test(query)) ledgerReads += cursor.rowsRead;
        writes += cursor.rowsWritten;
      }
      return { ledgerReads, writes };
    };
    try {
      const stamp = sql.exec<{ created_at: number }>("SELECT created_at FROM credit_ledger WHERE rowid = ?", before).one().created_at;
      statements.length = 0;
      await this.getBillingPage({ limit: 50 });
      const first = totals();
      const page = await this.getBillingPage({ limit: 50, cursor });
      const middle = totals();
      const byTime = sql.exec<{ id: string }>(`SELECT ${columns} FROM credit_ledger
        WHERE created_at < ?1 OR (created_at = ?1 AND rowid < ?2) ORDER BY created_at DESC, rowid DESC LIMIT 51`,
        stamp, before).toArray();
      const keyset = totals();
      const branches = kinds.map((_, i) => `SELECT ${columns} FROM credit_ledger
        WHERE kind = ?${i + 3} AND (created_at, rowid) < (?1, ?2)`);
      const byKind = sql.exec<{ id: string }>(`${branches.join(" UNION ALL ")} ORDER BY created_at DESC, seq DESC LIMIT 51`,
        stamp, before, ...kinds).toArray();
      const union = totals();
      return { first, middle, keyset, union,
        middleIds: page.recent.map(row => row.id), keysetIds: byTime.map(row => row.id), unionIds: byKind.map(row => row.id) };
    } finally {
      sql.exec = exec;
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const [, prefix, tenantId, action] = new URL(request.url).pathname.split("/");
    if (prefix !== "fixture") return app.fetch(request, env, ctx);
    const namespace = env.TENANT_DO as unknown as DurableObjectNamespace<BillingTestTenant>;
    const tenant = namespace.getByName(tenantId);
    const input = await request.json<{
      limit: number; cursor?: string; count: number; before: number; rows: SeedRow[]; agents?: string[];
      calls?: { id: string; agentId: string }[]; refId: string;
      usageRows?: { day: string; model: string; costUsd: number }[];
    }>();
    try {
      switch (action) {
        case "init": {
          const key = await mintTenantApiKey(tenantId);
          await tenant.initTenant({ tenantId, name: tenantId, keyId: key.id, keyPrefix: key.prefix, keyHash: key.keyHash, initialInfraCreditUsd: 2 });
          return Response.json(key.token);
        }
        case "ledger": return Response.json(await tenant.seedLedger(input.count));
        case "rows":
          await tenant.seedRows(input.rows, input.agents ?? [], input.calls ?? []);
          return Response.json(null);
        case "usage":
          await tenant.seedUsage(input.usageRows ?? []);
          return Response.json(null);
        case "voice-tables": return Response.json(await tenant.hasVoiceTables());
        case "page": return Response.json(await tenant.getBillingPage({ limit: input.limit, cursor: input.cursor }));
        case "measure": return Response.json(await tenant.measurePages(input.before, input.cursor!));
        case "settle":
          return Response.json(await tenant.settleUsage({ refId: input.refId, note: "Agent fixture (agt_f)", model: "fixture", costUsd: 1,
            inputTokens: 1, outputTokens: 1, vmMs: 0 }));
        default: return new Response(null, { status: 404 });
      }
    } catch (error) {
      const info = extractApiError(error);
      return Response.json({ error: { code: info?.code, message: info?.message ?? String(error) } }, { status: info?.status ?? 500 });
    }
  },
};
