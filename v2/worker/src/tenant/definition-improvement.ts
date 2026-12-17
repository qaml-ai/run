import { readUndo, saveUndo } from "../agent/config-undo.ts";
import type { Base, Patch } from "../evals/improvement-store.ts";
import { computeConfigHash } from "../lib/config-hash.ts";
import { apiError } from "../lib/error-codes.ts";
import { assertModelNotRetired } from "../model-ids.ts";
import type { AgentUpsertInput } from "../types.ts";
import type { Tenant } from "./context.ts";

// Compare and patch the stored record synchronously. Leave sealed headers and every other field intact.
export function changeDefinition(t: Tenant, slug: string, id: string, apply?: { base: Base; patch: Patch }) {
  const sql = t.ctx.storage.sql;
  const row = sql.exec<{ config_json: string; updated_at: number }>(
    "SELECT config_json, updated_at FROM definitions WHERE slug = ? AND v3_inline_session IS NULL", slug).toArray()[0];
  const config: AgentUpsertInput | undefined = row && JSON.parse(row.config_json);
  if (!config || (apply && (row.updated_at !== apply.base.updatedAt || computeConfigHash(config) !== apply.base.configHash))) {
    throw apiError("conflict", "Definition changed since suggestion");
  }
  const patch: Patch = apply ? apply.patch : readUndo(sql, id, row.updated_at, slug);
  assertModelNotRetired(patch.model, t.env);
  const updatedAt = Math.max(Date.now(), row.updated_at + 1);
  t.ctx.storage.transactionSync(() => {
    sql.exec("UPDATE definitions SET config_json = ?, updated_at = ? WHERE slug = ?",
      JSON.stringify({ ...config, ...patch }), updatedAt, slug);
    if (apply) saveUndo(sql, id, updatedAt, config, patch, slug);
  });
  return { updatedAt };
}
