import type { Base, Patch } from "../evals/improvement-store.ts";
import { computeConfigHash } from "../lib/config-hash.ts";
import { apiError } from "../lib/error-codes.ts";
import { assertModelNotRetired } from "../model-ids.ts";
import type { AgentUpsertInput } from "../types.ts";
import type { Tenant } from "./context.ts";

// Compare and patch the stored record synchronously. Leave sealed headers and every other field intact.
export function applyDefinitionImprovement(t: Tenant, slug: string, base: Base, patch: Patch) {
  const sql = t.ctx.storage.sql;
  const row = sql.exec<{ config_json: string; updated_at: number }>(
    "SELECT config_json, updated_at FROM definitions WHERE slug = ?", slug).toArray()[0];
  const config: AgentUpsertInput | undefined = row && JSON.parse(row.config_json);
  if (!config || row.updated_at !== base.updatedAt || computeConfigHash(config) !== base.configHash) {
    throw apiError("conflict", "Definition changed since suggestion");
  }
  assertModelNotRetired(patch.model, t.env);
  sql.exec("UPDATE definitions SET config_json = ?, updated_at = ? WHERE slug = ?",
    JSON.stringify({ ...config, ...patch }), Date.now(), slug);
}
