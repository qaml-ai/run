import app, { TenantDO as RuntimeTenantDO, CamelfsLineageDO as RuntimeLineageDO } from "../../worker/src/index.ts";
import { ApiError, type Env } from "../../worker/src/types.ts";
import { DEFAULT_REF, encodeCommitBytes, encodeTreeBytes, type CommitObject, type TreeEntry } from "../../worker/src/camelfs/objects.ts";

export class TenantDO extends RuntimeTenantDO {
  private storageBarrier: { remaining: number; wait: Promise<void>; release: () => void } | null = null;

  async armStorageBarrier(parties: number): Promise<void> {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    this.storageBarrier = { remaining: parties, wait, release };
  }

  private async waitForStorageBarrier(): Promise<void> {
    const barrier = this.storageBarrier;
    if (!barrier) return;
    if (--barrier.remaining === 0) {
      this.storageBarrier = null;
      barrier.release();
    }
    await barrier.wait;
  }

  override async beginAbuseStorageWrites(objects: Array<{key: string; bytes: number}>): Promise<string[]> {
    const tokens = await super.beginAbuseStorageWrites(objects);
    await this.waitForStorageBarrier();
    return tokens;
  }

  override async admitAbuseStorage(objects: Array<{key: string; bytes: number}>): Promise<void> {
    await super.admitAbuseStorage(objects);
    await this.waitForStorageBarrier();
  }

  async pendingStorageWrites(): Promise<number> {
    return this.ctx.storage.sql.exec<{n: number}>("SELECT COUNT(*) n FROM abuse_storage_writes").one().n;
  }
}

/** Exposes raw SQLite and schema re-init so a test can seed pre-migration lineage rows. */
export class CamelfsLineageDO extends RuntimeLineageDO {
  async fixture(action: string, body: Record<string, unknown>): Promise<unknown> {
    const self = this as unknown as {
      sql: SqlStorage;
      initSchema(): void;
      treeCache: Map<string, unknown>;
    };
    switch (action) {
      case "cas-reservations": {
        const tenant = this.env.TENANT_DO.getByName("t");
        await tenant.initTenant({ tenantId: "t", name: "CAS fixture", keyId: "key", keyHash: "hash", keyPrefix: "test" });
        await tenant.configureAbuseIdentity({ kind: "self_serve", email: "cas@example.com", verified: true, provider: "github" });
        const initial = await this.createLineage({ lineage: "l", tenantId: "t" });
        const results = await Promise.allSettled(["winner-a", "winner-b"].map(content => this.write({
          ref: initial.defaultRef, expectedCommit: initial.commit, puts: [{ path: "conflict.txt", content }],
        })));
        const metadata = self.sql.exec<{ kind: string; json_body: string }>("SELECT kind,json_body FROM meta_objects").toArray();
        const expectedBytes = metadata.reduce((sum, row) => sum + (row.kind === "tree"
          ? encodeTreeBytes(JSON.parse(row.json_body) as TreeEntry[]).byteLength
          : encodeCommitBytes(JSON.parse(row.json_body) as CommitObject).byteLength), 0)
          + self.sql.exec<{ bytes: number }>("SELECT COALESCE(SUM(size),0) bytes FROM hot_blobs").one().bytes;
        return { accepted: results.filter(result => result.status === "fulfilled").length,
          rejected: results.filter(result => result.status === "rejected").length,
          expectedBytes, usage: (await tenant.getAbuseStatus()).usage.r2Bytes };
      }
      case "restore-cas-reservations": {
        const tenant = this.env.TENANT_DO.getByName("t") as unknown as TenantDO;
        const head = self.sql.exec<{name: string; commit_hash: string}>("SELECT name,commit_hash FROM refs WHERE name=?", DEFAULT_REF).one();
        await tenant.armStorageBarrier(2);
        const results = await Promise.allSettled(["restore-a", "restore-b"].map(message => this.restore({
          ref: head.name, targetCommit: head.commit_hash, expectedCommit: head.commit_hash, message,
        })));
        // A committed restore starts a background R2 flush with its own write
        // reservation. Join it before asserting that all reservations settled.
        await this.flushOutboxToR2();
        const metadata = self.sql.exec<{kind: string; json_body: string}>("SELECT kind,json_body FROM meta_objects").toArray();
        const expectedBytes = metadata.reduce((sum, row) => sum + (row.kind === "tree"
          ? encodeTreeBytes(JSON.parse(row.json_body) as TreeEntry[]).byteLength
          : encodeCommitBytes(JSON.parse(row.json_body) as CommitObject).byteLength), 0)
          + self.sql.exec<{bytes: number}>("SELECT COALESCE(SUM(size),0) bytes FROM hot_blobs").one().bytes;
        return {
          accepted: results.filter(result => result.status === "fulfilled").length,
          rejectedCodes: results.flatMap(result => result.status === "rejected"
            ? [result.reason instanceof ApiError ? result.reason.code : String(result.reason)] : []),
          expectedBytes, usage: (await tenant.getAbuseStatus()).usage.r2Bytes,
          pending: await tenant.pendingStorageWrites(),
        };
      }
      case "parallel-disjoint-writes":
      case "parallel-same-path-conflict": {
        // Continue on the quota-enabled lineage created by cas-reservations.
        const tenant = this.env.TENANT_DO.getByName("t") as unknown as TenantDO;
        const disjoint = action === "parallel-disjoint-writes";
        const puts = Array.from({ length: disjoint ? 20 : 2 }, (_, i) => ({
          path: disjoint ? `photos/p-${i}.jpg` : "same.txt", content: disjoint ? `photo-${i}` : `same-${i}`,
        }));
        await tenant.armStorageBarrier(puts.length);
        const results = await Promise.allSettled(puts.map(put => this.write({ ref: DEFAULT_REF, puts: [put] })));
        await this.flushOutboxToR2();
        const contents = await Promise.all(puts.map(async ({ path }) => (await this.read({ path })).content));
        const metadata = self.sql.exec<{kind: string; json_body: string}>("SELECT kind,json_body FROM meta_objects").toArray();
        const expectedBytes = metadata.reduce((sum, row) => sum + (row.kind === "tree"
          ? encodeTreeBytes(JSON.parse(row.json_body) as TreeEntry[]).byteLength
          : encodeCommitBytes(JSON.parse(row.json_body) as CommitObject).byteLength), 0)
          + self.sql.exec<{bytes: number}>("SELECT COALESCE(SUM(size),0) bytes FROM hot_blobs").one().bytes;
        return {
          contents,
          accepted: results.filter(result => result.status === "fulfilled").length,
          rejectedCodes: results.flatMap(result => result.status === "rejected"
            ? [result.reason instanceof ApiError ? result.reason.code : String(result.reason)] : []),
          expectedBytes, usage: (await tenant.getAbuseStatus()).usage.r2Bytes,
          pending: await tenant.pendingStorageWrites(),
        };
      }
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

export * from "../../worker/src/index.ts";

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
