import app, { AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
export { VoiceCallDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export interface StatementStats {
  sql: string;
  calls: number;
  rowsRead: number;
  rowsWritten: number;
}

/**
 * Wraps `ctx.storage.sql.exec` and keeps every cursor, so rowsRead / rowsWritten (what Cloudflare bills)
 * can be summed per normalized statement after the fact. Reads are lazy: a cursor's rowsRead is final only
 * once it was consumed, which every caller here does before the snapshot.
 */
class SqlMeter {
  private cursors: Array<{ sql: string; cursor: { rowsRead: number; rowsWritten: number } }> = [];

  constructor(sql: SqlStorage) {
    const exec = sql.exec.bind(sql);
    sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) => {
      const cursor = exec<T>(query, ...bindings);
      this.cursors.push({ sql: query.replace(/\s+/g, " ").trim().slice(0, 160), cursor });
      return cursor;
    };
  }

  snapshot(): StatementStats[] {
    const by = new Map<string, StatementStats>();
    for (const { sql, cursor } of this.cursors) {
      let rowsRead = 0;
      let rowsWritten = 0;
      try {
        rowsRead = cursor.rowsRead;
        rowsWritten = cursor.rowsWritten;
      } catch {
        // cursor already released
      }
      const row = by.get(sql) ?? { sql, calls: 0, rowsRead: 0, rowsWritten: 0 };
      row.calls++;
      row.rowsRead += rowsRead;
      row.rowsWritten += rowsWritten;
      by.set(sql, row);
    }
    return [...by.values()];
  }

  reset(): void {
    this.cursors.length = 0;
  }
}

export class AgentDO extends RuntimeAgentDO {
  private readonly meter: SqlMeter;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.meter = new SqlMeter(ctx.storage.sql);
  }
  private reportsEnabled = true;
  disableReports() { this.reportsEnabled = false; }
  protected override queueRunReport(...args: Parameters<RuntimeAgentDO["queueRunReport"]>) {
    if (this.reportsEnabled) super.queueRunReport(...args);
  }
  meterSnapshot() { return this.meter.snapshot(); }
  meterReset() { this.meter.reset(); }
  schemaIndexes() {
    return this.ctx.storage.sql
      .exec<{ name: string; tbl_name: string; sql: string | null }>("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY tbl_name, name")
      .toArray();
  }
  explain(query: string, ...params: SqlStorageValue[]) {
    return this.ctx.storage.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params).toArray().map((r) => r.detail);
  }
  select(query: string) {
    if (!/^\s*SELECT\b/i.test(query)) throw new Error("select only");
    return this.ctx.storage.sql.exec(query).toArray();
  }
}

export class TenantDO extends RuntimeTenantDO {
  private readonly meter: SqlMeter;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.meter = new SqlMeter(ctx.storage.sql);
  }
  meterSnapshot() { return this.meter.snapshot(); }
  meterReset() { this.meter.reset(); }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/test-sql\/(agent|tenant)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!match) return app.fetch(request, env, ctx);
    const stub = (match[1] === "agent"
      ? env.AGENT_DO.getByName(match[2]!)
      : env.TENANT_DO.get(env.TENANT_DO.idFromName(match[2]!))) as unknown as AgentDO;
    switch (match[3]) {
      case "disable-reports":
        await stub.disableReports();
        return new Response(null, { status: 204 });
      case "snapshot":
        return Response.json(await stub.meterSnapshot());
      case "reset":
        await stub.meterReset();
        return new Response(null, { status: 204 });
      case "indexes":
        return Response.json(await stub.schemaIndexes());
      case "explain":
        return Response.json(await stub.explain(url.searchParams.get("q")!, ...url.searchParams.getAll("p").map((p) => (/^-?\d+$/.test(p) ? Number(p) : p))));
      case "select":
        return Response.json(await stub.select(url.searchParams.get("q")!));
      default:
        return new Response(null, { status: 404 });
    }
  },
};
