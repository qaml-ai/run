import app, {
  AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO,
  CamelfsLineageDO as RuntimeLineageDO, CamelfsContainerDO as RuntimeContainerDO,
  CamelfsObjectIndexDO as RuntimeObjectIndexDO,
} from "../../worker/src/index.ts";
import { mintTenantApiKey, randomId } from "../../worker/src/crypto.ts";
import { GC_CONTROL_NAME, gcShardNames } from "../../worker/src/camelfs/object-index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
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

  constructor(storage: DurableObjectStorage) {
    // The hidden KV table has no cursors. Track successful API operations separately
    // (keys requested, entries listed, keys put/deleted) and one write per setAlarm.
    for (const target of [storage, storage.kv]) {
      for (const method of ["get", "put", "list", "delete", "setAlarm"] as const) {
        const original = Reflect.get(target, method);
        if (!original) continue;
        Object.assign(target, { [method]: (...args: unknown[]) => {
          const record = (result: unknown) => {
            const key = args[0];
            if (method === "list" && !(result instanceof Map)) result = new Map(result as Iterable<[string, unknown]>);
            const rowsRead = method === "list" && result instanceof Map ? result.size
              : method === "get" ? (Array.isArray(key) ? key.length : 1) : 0;
            const rowsWritten = method === "setAlarm" ? 1
              : method === "delete" ? Number(result)
              : method === "put" ? (typeof key === "string" ? 1 : Object.keys(key as object).length) : 0;
            const sql = method === "list" && (key as SyncKvListOptions | undefined)?.prefix === "slot_released:"
              ? "storage.list.slot_released" : "storage." + method;
            this.cursors.push({ sql, cursor: { rowsRead, rowsWritten } });
            return result;
          };
          const result = Reflect.apply(original, target, args);
          return result instanceof Promise ? result.then(record) : record(result);
        } });
      }
    }
    const sql = storage.sql;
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
      const { rowsRead, rowsWritten } = cursor;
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

// Run actual turns with the storage statements from 4ab230326 (before #2021).
// Pi 1.10.0, run inserts, event IDs and transcript reads were unchanged. Keep
// those paths real and restore just the SQL that differed at the time.
function useLegacySql(sql: SqlStorage) {
  const exec = sql.exec.bind(sql);
  sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) => {
    const text = query.trimStart();
    if (text.startsWith("CREATE TABLE IF NOT EXISTS config (")) {
      query = query.replace("idempotency_key TEXT,", "idempotency_key TEXT UNIQUE,")
        .replace("seq INTEGER PRIMARY KEY,", "seq INTEGER PRIMARY KEY AUTOINCREMENT,");
    } else if (text.startsWith("CREATE TABLE IF NOT EXISTS camelrun_history_state")) {
      query = "CREATE TABLE IF NOT EXISTS camelrun_history_state (k TEXT PRIMARY KEY, v INTEGER NOT NULL)";
    } else if (text.startsWith("INSERT INTO camelrun_history_state")) {
      query = `INSERT INTO camelrun_history_state (k, v) VALUES ('scanned_through', ?), ('messages', ?), ('rows_written', ?)
        ON CONFLICT (k) DO UPDATE SET v = CASE WHEN k = 'scanned_through' THEN MAX(v, excluded.v) ELSE v + excluded.v END`;
      bindings[2] = Number(bindings[2]) + 2; // three state rows instead of one
    } else if (text.startsWith("SELECT * FROM camelrun_history_state")) {
      query = "SELECT k, v FROM camelrun_history_state";
    } else if (text.startsWith("INSERT INTO runtime_kv (k, v) VALUES ('event_seq_reserved_until'")) {
      query = "INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('event_seq_reserved_until', ?1)";
    } else if (text.startsWith("CREATE INDEX IF NOT EXISTS idx_runs_unsettled") ||
        text.startsWith("CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency") ||
        text.startsWith("ALTER TABLE camelrun_history_state") ||
        text.startsWith("DROP INDEX IF EXISTS pi_tasks_by_background") ||
        (text.startsWith("SELECT sql FROM sqlite_master") && text.includes("pi_document_revisions"))) {
      return exec<T>("SELECT 1 WHERE 0"); // these migrations did not run on the old worker
    }
    return exec<T>(query, ...bindings);
  };
}

export class AgentDO extends RuntimeAgentDO {
  private readonly meter: SqlMeter;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const legacy = ctx.storage.kv.get("budget-mode") === "legacy";
    this.meter = new SqlMeter(ctx.storage);
    if (legacy) useLegacySql(ctx.storage.sql);
  }
  setBudgetMode(mode: string) {
    const { sql, kv } = this.ctx.storage;
    // Upsert has already initialized the agent. Only the first legacy open
    // replaces empty tables. Rollback must keep the populated new tables.
    if (mode === "legacy" && !sql.exec("SELECT 1 FROM runs LIMIT 1").toArray().length) {
      sql.exec("DROP TABLE runs; DROP TABLE events; DROP TABLE IF EXISTS camelrun_history_state");
    }
    kv.put("budget-mode", mode);
  }
  private reportsEnabled = true;
  disableReports() { this.reportsEnabled = false; }
  protected override queueRunReport(...args: Parameters<RuntimeAgentDO["queueRunReport"]>) {
    if (this.reportsEnabled) super.queueRunReport(...args);
  }
  meterSnapshot() { return this.meter.snapshot(); }
  meterReset() { this.meter.reset(); }
  evict() { this.ctx.abort("test interrupted text"); }
  async wake() { await this.ctx.storage.setAlarm(Date.now()); }
  seedSettledRuns() {
    this.ctx.storage.sql.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1000)
      INSERT INTO runs(id, prompt, status, started_at, ended_at, settlement_enqueued_at)
      SELECT 'old-'||n, 'old', 'completed', n, n, n FROM ids`);
  }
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
    this.meter = new SqlMeter(ctx.storage);
  }
  meterSnapshot() { return this.meter.snapshot(); }
  meterReset() { this.meter.reset(); }
}

export class CamelfsContainerDO extends RuntimeContainerDO {
  private readonly meter = new SqlMeter(this.ctx.storage);
  meterSnapshot() { return this.meter.snapshot(); }
  meterReset() { this.meter.reset(); }
}

export class CamelfsObjectIndexDO extends RuntimeObjectIndexDO {
  private readonly meter = new SqlMeter(this.ctx.storage);
  meterSnapshot() { return this.meter.snapshot(); }
  meterReset() { this.meter.reset(); }
}

export class CamelfsLineageDO extends RuntimeLineageDO {
  private readonly meter = new SqlMeter(this.ctx.storage);
  // Inspect the VM list and outbox outside the measured interval.
  private vmIds() {
    return this.ctx.storage.sql.exec<{ vm_id: string }>("SELECT vm_id FROM vms").toArray().map(row => row.vm_id);
  }
  async meterSnapshot() {
    const lineage = this.meter.snapshot();
    return { lineage, ids: this.vmIds(), pending: (await this.outboxStatus()).pending };
  }
  async meterReset() {
    const ids = this.vmIds();
    if ((await this.outboxStatus()).pending) throw new Error("Repo setup still flushing to R2");
    this.meter.reset();
    return ids;
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/test-sql/init") {
      const tenantId = randomId("tnt", 8);
      const key = await mintTenantApiKey(tenantId);
      await env.TENANT_DO.getByName(tenantId).initTenant({
        tenantId, name: "SQL budget", initialCreditsUsd: 5, keyId: key.id, keyPrefix: key.prefix, keyHash: key.keyHash,
      });
      return Response.json({ tenantId, apiKey: key.token });
    }
    const blob = /^\/_test\/container-blobs\/([^/]+)\/([a-f0-9]{64})$/.exec(url.pathname);
    if (blob) return env.CAMELFS_CONTAINER_DO!.getByName(decodeURIComponent(blob[1]!)).readBlob(blob[2]!);
    const match = /^\/test-sql\/(agent|tenant|lineage)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!match) return app.fetch(request, env, ctx);
    if (match[1] === "lineage") {
      const stub = env.CAMELFS_LINEAGE_DO!.getByName(match[2]!) as unknown as CamelfsLineageDO;
      const containers = (ids: string[]) => ids.map(id => env.CAMELFS_CONTAINER_DO!.getByName(id) as unknown as CamelfsContainerDO);
      const index = [GC_CONTROL_NAME, ...gcShardNames()].map(id => env.CAMELFS_OBJECT_INDEX_DO!.getByName(id) as unknown as CamelfsObjectIndexDO);
      if (match[3] === "reset") {
        await Promise.all([...index, ...containers(await stub.meterReset())].map(obj => obj.meterReset()));
        return new Response(null, { status: 204 });
      }
      const { ids, lineage, pending } = await stub.meterSnapshot();
      const container = (await Promise.all(containers(ids).map(obj => obj.meterSnapshot()))).flat();
      const objectIndex = (await Promise.all(index.map(obj => obj.meterSnapshot()))).flat();
      return Response.json({ lineage, pending, container, objectIndex });
    }
    const stub = (match[1] === "agent"
      ? env.AGENT_DO.getByName(match[2]!)
      : env.TENANT_DO.get(env.TENANT_DO.idFromName(match[2]!))) as unknown as AgentDO;
    switch (match[3]) {
      case "history-index":
        return Response.json((await stub.getState()).historyIndex);
      case "coverage":
        return Response.json(await (stub as unknown as TenantDO).getObsCoverage());
      case "reopen":
      case "evict":
        // Commit the mode before aborting. Only the mid-stream eviction
        // needs an immediate alarm to restart the active run.
        if (match[3] === "reopen") await stub.setBudgetMode(url.searchParams.get("mode")!);
        try {
          await stub.evict();
        } catch {
          if (match[3] === "evict") await (env.AGENT_DO.getByName(match[2]!) as unknown as AgentDO).wake();
          return new Response(null, { status: 204 });
        }
        throw new Error("Expected a durable object reset");
      case "seed":
        await stub.seedSettledRuns();
        return new Response(null, { status: 204 });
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
