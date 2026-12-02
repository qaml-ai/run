import app, { AgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export { AgentDO };

type Options = Parameters<RuntimeTenantDO["listAgents"]>[0];
interface Statement { sql: string; rowsRead: number; rowsWritten: number; plan: string[] }

export class TenantDO extends RuntimeTenantDO {
  /** Runs `fn` with every statement's rows read and written, and each SELECT's query plan. */
  private async metered<T>(fn: () => Promise<T> | T): Promise<{ result: T; statements: Statement[] }> {
    const sql = this.ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    const seen: Array<{ sql: string; bindings: SqlStorageValue[]; cursor: { rowsRead: number; rowsWritten: number } }> = [];
    sql.exec = <R extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) => {
      const cursor = exec<R>(query, ...bindings);
      seen.push({ sql: query.replace(/\s+/g, " ").trim(), bindings, cursor });
      return cursor;
    };
    let result: T;
    try {
      result = await fn();
    } finally {
      sql.exec = exec;
    }
    return {
      result,
      statements: seen.map(({ sql: query, bindings, cursor }) => ({
        sql: query, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten,
        plan: /^SELECT\b/i.test(query)
          ? exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings).toArray().map(r => r.detail)
          : [],
      })),
    };
  }

  meteredList(options: Options) { return this.metered(() => this.listAgents(options)); }

  /** A directory of `n` agents with ASCII keys, folded as the inserts fold them. */
  seedAgents(n: number) {
    this.ctx.storage.sql.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < ?1)
      INSERT INTO agents_index(id, agent_key, token_hash, sealed_token, model, created_at, updated_at, agent_key_lc)
      SELECT 'agt_bulk'||n, 'Bulk-'||n, 'bulk-hash-'||n, '', 'mock/default', 0, n, 'bulk-'||n FROM ids`, n);
  }

  /** The schema before V2-L27: no folded key and no index. */
  dropFoldedKey() {
    this.ctx.storage.sql.exec("DROP INDEX idx_agents_key_lc");
    this.ctx.storage.sql.exec("ALTER TABLE agents_index DROP COLUMN agent_key_lc");
  }

  /** An insert as code before V2-L27 makes it: no folded key. */
  insertUnfolded(id: string, key: string) {
    this.ctx.storage.sql.exec(`INSERT INTO agents_index(id, agent_key, token_hash, sealed_token, model, created_at, updated_at)
      VALUES (?1, ?2, ?1, '', 'mock/default', 0, 0)`, id, key);
  }

  /** The next start's schema step, as a fresh object on new code runs it. */
  restart() {
    return this.metered(() => {
      const self = this as unknown as { schemaReady: boolean; ensureSql(): void };
      self.schemaReady = false;
      self.ensureSql();
    });
  }

  foldedKeys() {
    return this.ctx.storage.sql.exec<{ agent_key: string; agent_key_lc: string | null }>(
      "SELECT agent_key, agent_key_lc FROM agents_index ORDER BY agent_key",
    ).toArray();
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_prefix\/([^/]+)\/([a-z-]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const [, tenantId, action] = match;
    const body = request.method === "POST" ? await request.json<{ options?: Options; n?: number; id?: string; key?: string }>() : {};
    const t = env.TENANT_DO.getByName(tenantId!) as unknown as TenantDO;
    switch (action) {
      case "list": return Response.json(await t.meteredList(body.options!));
      case "seed": await t.seedAgents(body.n!); break;
      case "drop-folded-key": await t.dropFoldedKey(); break;
      case "insert-unfolded": await t.insertUnfolded(body.id!, body.key!); break;
      case "restart": return Response.json(await t.restart());
      case "folded-keys": return Response.json(await t.foldedKeys());
      default: return new Response(null, { status: 404 });
    }
    return new Response(null, { status: 204 });
  },
};
