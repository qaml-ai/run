import type { ConfigOverrides } from "../lib/config-overrides.ts";
import { apiError } from "../lib/error-codes.ts";

// One inverse per target, held by its owner. Only objects that use Apply need this table.
// A normal edit (including Undo) drops the old values. Re-sealing keeps updated_at.
function store(sql: SqlStorage, slug?: string) {
  sql.exec(`CREATE TABLE IF NOT EXISTS apply_undo (
    target TEXT PRIMARY KEY, change_id TEXT, updated_at INTEGER, fields TEXT, config_json TEXT)`);
  if (slug === undefined) {
    sql.exec(`CREATE TRIGGER IF NOT EXISTS clear_apply_undo AFTER UPDATE OF updated_at ON config
      BEGIN DELETE FROM apply_undo; END`);
  } else {
    sql.exec(`CREATE TRIGGER IF NOT EXISTS clear_apply_undo AFTER UPDATE OF updated_at ON definitions
      BEGIN DELETE FROM apply_undo WHERE target = OLD.slug; END;
      CREATE TRIGGER IF NOT EXISTS delete_apply_undo AFTER DELETE ON definitions
      BEGIN DELETE FROM apply_undo WHERE target = OLD.slug; END`);
  }
  return slug ?? "";
}

export function saveUndo(sql: SqlStorage, id: string, updatedAt: number, before: ConfigOverrides & { tenantId?: string },
  patch: ConfigOverrides, slug?: string) {
  // Keep names separately to restore absent settings such as thinkingLevel. Tool headers
  // stay sealed and AgentDO's tenant id allows the normal key rotation sweep to find them.
  const fields = Object.keys(patch) as (keyof ConfigOverrides)[];
  const values = Object.fromEntries(fields.map(key => [key, before[key]]));
  sql.exec("INSERT OR REPLACE INTO apply_undo VALUES (?,?,?,?,?)", store(sql, slug), id, updatedAt,
    JSON.stringify(fields), JSON.stringify({ ...values, tenantId: before.tenantId }));
}

export function hasUndo(sql: SqlStorage, id: string, target = "") {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'apply_undo'").toArray().length > 0 &&
    sql.exec("SELECT 1 FROM apply_undo WHERE target = ? AND change_id = ?", target, id).toArray().length > 0;
}

export function readUndo(sql: SqlStorage, id: string, updatedAt: number, slug?: string): ConfigOverrides {
  const row = sql.exec<{ fields: string; config_json: string }>(
    "SELECT fields, config_json FROM apply_undo WHERE target = ? AND change_id = ? AND updated_at = ?",
    store(sql, slug), id, updatedAt).toArray()[0];
  if (!row) throw apiError("conflict", "Cannot undo. The configuration changed after Apply.");
  const fields: (keyof ConfigOverrides)[] = JSON.parse(row.fields);
  const values: ConfigOverrides = JSON.parse(row.config_json);
  return Object.fromEntries(fields.map(key => [key, values[key]]));
}
