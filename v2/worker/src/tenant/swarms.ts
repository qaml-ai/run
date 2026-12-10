/**
 * Lightweight TenantDO index for native `/v2/swarms`.
 *
 * Only stores idempotency keys, ownership, and summary counters in `TenantDO`; each swarm's item rows,
 * execution pool, and durable alarms live in its own `AgentDO` (`swarm:<tenantId>:<swarmId>`), keeping
 * `TenantDO` fast even under many concurrent swarms.
 */
import type { Tenant } from "./context.ts";
import { ensureSql } from "./runtime.ts";
import type { SwarmIndexEntry, SwarmStatus } from "../swarm/types.ts";

function ensureSwarmsIndexSql(t: Tenant): void {
  ensureSql(t);
  t.ctx.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS swarms_index (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE,
      status TEXT NOT NULL,
      total_items INTEGER NOT NULL DEFAULT 0,
      completed_items INTEGER NOT NULL DEFAULT 0,
      failed_items INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_swarms_index_created ON swarms_index(created_at DESC);
  `);
}

type SwarmIndexRow = {
  id: string;
  idempotency_key: string | null;
  status: SwarmStatus;
  total_items: number;
  completed_items: number;
  failed_items: number;
  cost_usd: number;
  created_at: number;
  ended_at: number | null;
};

function toEntry(row: SwarmIndexRow): SwarmIndexEntry {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    totalItems: Number(row.total_items),
    completedItems: Number(row.completed_items),
    failedItems: Number(row.failed_items),
    costUsd: Number((Number(row.cost_usd ?? 0)).toFixed(8)),
    createdAt: Number(row.created_at),
    endedAt: row.ended_at !== null ? Number(row.ended_at) : null,
  };
}

export async function registerSwarm(
  t: Tenant,
  input: { id: string; idempotencyKey?: string | null; totalItems: number },
): Promise<{ created: boolean; entry: SwarmIndexEntry }> {
  ensureSwarmsIndexSql(t);
  const key = input.idempotencyKey?.trim() || null;
  if (key) {
    const existing = t.ctx.storage.sql
      .exec<SwarmIndexRow>(`SELECT * FROM swarms_index WHERE idempotency_key = ?1 LIMIT 1`, key)
      .toArray()[0];
    if (existing) {
      return { created: false, entry: toEntry(existing) };
    }
  }
  const now = Date.now();
  t.ctx.storage.sql.exec(
    `INSERT INTO swarms_index (id, idempotency_key, status, total_items, completed_items, failed_items, cost_usd, created_at, ended_at)
       VALUES (?1, ?2, 'running', ?3, 0, 0, 0, ?4, NULL)`,
    input.id,
    key,
    input.totalItems,
    now,
  );
  return {
    created: true,
    entry: {
      id: input.id,
      idempotencyKey: key,
      status: "running",
      totalItems: input.totalItems,
      completedItems: 0,
      failedItems: 0,
      costUsd: 0,
      createdAt: now,
      endedAt: null,
    },
  };
}

/** The swarm registered under an idempotency key, if any (a retried create returns it before any funding check). */
export async function findSwarmByIdempotencyKey(t: Tenant, key: string): Promise<SwarmIndexEntry | null> {
  ensureSwarmsIndexSql(t);
  const row = t.ctx.storage.sql
    .exec<SwarmIndexRow>(`SELECT * FROM swarms_index WHERE idempotency_key = ?1 LIMIT 1`, key.trim())
    .toArray()[0];
  return row ? toEntry(row) : null;
}

export async function getSwarmIndex(t: Tenant, swarmId: string): Promise<SwarmIndexEntry | null> {
  ensureSwarmsIndexSql(t);
  const row = t.ctx.storage.sql
    .exec<SwarmIndexRow>(`SELECT * FROM swarms_index WHERE id = ?1 LIMIT 1`, swarmId)
    .toArray()[0];
  return row ? toEntry(row) : null;
}

/** Max terminal rows retained in `TenantDO.swarms_index` (prevents unbounded index growth). */
export const SWARM_INDEX_MAX_TERMINAL_RETAINED = 500;

export async function updateSwarmIndex(
  t: Tenant,
  patch: {
    id: string;
    status: SwarmStatus;
    completedItems: number;
    failedItems: number;
    costUsd: number;
    endedAt: number | null;
  },
): Promise<void> {
  ensureSwarmsIndexSql(t);
  t.ctx.storage.sql.exec(
    `UPDATE swarms_index
        SET status = ?1,
            completed_items = ?2,
            failed_items = ?3,
            cost_usd = ?4,
            ended_at = ?5
      WHERE id = ?6`,
    patch.status,
    patch.completedItems,
    patch.failedItems,
    patch.costUsd,
    patch.endedAt,
    patch.id,
  );
  if (patch.status !== "running") {
    t.ctx.storage.sql.exec(
      `DELETE FROM swarms_index
        WHERE id IN (
          SELECT id FROM swarms_index
           WHERE status != 'running'
           ORDER BY created_at DESC
           LIMIT -1 OFFSET ?1
        )`,
      SWARM_INDEX_MAX_TERMINAL_RETAINED,
    );
  }
}

export async function deleteSwarmIndex(t: Tenant, swarmId: string): Promise<{ deleted: boolean }> {
  ensureSwarmsIndexSql(t);
  const res = t.ctx.storage.sql.exec(`DELETE FROM swarms_index WHERE id = ?1`, swarmId);
  return { deleted: res.rowsWritten > 0 };
}

export async function listSwarms(
  t: Tenant,
  opts?: { limit?: number; status?: string | null },
): Promise<SwarmIndexEntry[]> {
  ensureSwarmsIndexSql(t);
  const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 50)));
  const status = opts?.status?.trim() || null;
  const rows = status
    ? t.ctx.storage.sql
        .exec<SwarmIndexRow>(
          `SELECT * FROM swarms_index WHERE status = ?1 ORDER BY created_at DESC LIMIT ?2`,
          status,
          limit,
        )
        .toArray()
    : t.ctx.storage.sql
        .exec<SwarmIndexRow>(`SELECT * FROM swarms_index ORDER BY created_at DESC LIMIT ?1`, limit)
        .toArray();
  return rows.map(toEntry);
}
