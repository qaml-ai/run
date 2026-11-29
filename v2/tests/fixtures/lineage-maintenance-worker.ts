import app, { AgentDO, TenantDO, VoiceCallDO, CamelfsContainerDO, CamelfsLineageDO as RuntimeLineageDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

/** Exposes raw SQLite and schema re-init so a test can seed pre-migration lineage rows. */
export class CamelfsLineageDO extends RuntimeLineageDO {
  async fixture(action: string, body: Record<string, unknown>): Promise<unknown> {
    const self = this as unknown as {
      sql: SqlStorage;
      initSchema(): void;
      treeCache: Map<string, unknown>;
    };
    switch (action) {
      case "seed-legacy": {
        self.sql.exec(`INSERT OR IGNORE INTO lineage_meta (id, lineage, tenant_id, default_ref, created_at) VALUES (1, 'l', 't', 'main', 1)`);
        for (let i = 0; i < Number(body.rows); i++) {
          self.sql.exec(
            `INSERT INTO meta_objects (hash, kind, json_body, size, created_at) VALUES (?, 'tree', ?, 0, 1)`,
            `h${i}`,
            "x".repeat(10 + i),
          );
        }
        self.sql.exec(`INSERT OR IGNORE INTO commit_index (hash) VALUES ('c1')`);
        this.ctx.storage.kv.delete("camelfs:metaSizeBackfilled");
        return null;
      }
      case "reinit":
        self.initSchema();
        return null;
      case "stats": {
        const m = self.sql.exec(`SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS b, SUM(size = 0) AS zero FROM meta_objects`).toArray()[0];
        const c = self.sql.exec(`SELECT COUNT(*) AS n FROM commit_index`).toArray()[0];
        return { meta: m, commits: c, cache: self.treeCache.size };
      }
      case "delete":
        return this.deleteLineage();
      default:
        throw new Error(`unknown fixture action ${action}`);
    }
  }
}

export { AgentDO, TenantDO, VoiceCallDO, CamelfsContainerDO };

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_lineage_fixture\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const ns = (env as unknown as { CAMELFS_LINEAGE_DO: DurableObjectNamespace<CamelfsLineageDO> }).CAMELFS_LINEAGE_DO;
    const stub = ns.get(ns.idFromName("fixture-lineage"));
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    return Response.json(await stub.fixture(match[1]!, body));
  },
};
