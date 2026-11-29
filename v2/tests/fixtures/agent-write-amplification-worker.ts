import app, { AgentDO as RuntimeAgentDO } from "../../worker/src/index.ts";
export { TenantDO, VoiceCallDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

/**
 * Counts SQLite rows written by AgentDO per table, through every writer (AgentDO, the pi engine,
 * pi-durable's own tables, the lifecycle job queue), by wrapping `ctx.storage.sql.exec` before any
 * of them run. `rowsWritten` is what Cloudflare bills.
 */
export class AgentDO extends RuntimeAgentDO {
  private readonly cursors: Array<{ table: string; cursor: { rowsWritten: number } }> = [];
  private statementCount = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) => {
      const cursor = exec<T>(query, ...bindings);
      const m = /\b(?:INTO|UPDATE|FROM|TABLE(?: IF NOT EXISTS)?|INDEX(?: IF NOT EXISTS)?)\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(query);
      if (m && /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)/i.test(query.trimStart().split("\n")[0]!) || /\b(?:INSERT|UPDATE|DELETE)\b/i.test(query)) {
        this.cursors.push({ table: m?.[1]?.toLowerCase() ?? "?", cursor });
        this.statementCount++;
      }
      return cursor;
    };
  }

  readWriteCounters(): { statements: number; rowsWritten: number; byTable: Record<string, number> } {
    const byTable: Record<string, number> = {};
    let rowsWritten = 0;
    for (const { table, cursor } of this.cursors) {
      let n = 0;
      try {
        n = cursor.rowsWritten;
      } catch {
        n = 0;
      }
      rowsWritten += n;
      byTable[table] = (byTable[table] ?? 0) + n;
    }
    return { statements: this.statementCount, rowsWritten, byTable };
  }

  resetWriteCounters(): void {
    this.cursors.length = 0;
    this.statementCount = 0;
  }

  readRunRow(runId: string) {
    return this.ctx.storage.sql
      .exec<{ status: string; text: string; tool_calls_json: string | null; pi_progress_json: string | null }>(
        "SELECT status, text, tool_calls_json, pi_progress_json FROM runs WHERE id = ?",
        runId,
      )
      .one();
  }

  tableSizes() {
    const sql = this.ctx.storage.sql;
    const names = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").toArray();
    const out: Record<string, { rows: number; bytes: number }> = {};
    for (const { name } of names) {
      const cols = sql.exec<{ name: string; type: string }>(`PRAGMA table_info(${name})`).toArray();
      const textCols = cols.filter((c) => /TEXT|BLOB|CHAR|JSON/i.test(c.type) || c.type === "").map((c) => `COALESCE(length(${c.name}), 0)`);
      const expr = textCols.length ? textCols.join(" + ") : "0";
      const row = sql.exec<{ rows: number; bytes: number | null }>(`SELECT count(*) AS rows, SUM(${expr}) AS bytes FROM ${name}`).one();
      out[name] = { rows: Number(row.rows), bytes: Number(row.bytes ?? 0) };
    }
    return { databaseSize: sql.databaseSize, tables: out };
  }

  countEvents() {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events").one().n;
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/test-writes\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!match) return app.fetch(request, env, ctx);
    const stub = env.AGENT_DO.getByName(match[1]!) as unknown as AgentDO;
    switch (match[2]) {
      case "counters":
        return Response.json(await stub.readWriteCounters());
      case "reset":
        await stub.resetWriteCounters();
        return new Response(null, { status: 204 });
      case "run":
        return Response.json(await stub.readRunRow(url.searchParams.get("runId")!));
      case "tables":
        return Response.json(await stub.tableSizes());
      case "events":
        return Response.json({ events: await stub.countEvents() });
      default:
        return new Response(null, { status: 404 });
    }
  },
};
