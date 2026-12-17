import { AGENT_ID_SQL, AGENT_PREFIX } from "../v3/model.ts";
import type { Tenant } from "./context.ts";

// These generated names also identify rows written before explicit origin tags. v3 customer keys
// never use the heuristic. A caller can always list both kinds with includeSystem.
export function systemKeySql(column: "agent_key" | "?2"): string {
  return [
    "workflow-host", "coder-*--*", "patch-*--*", "agentcore.*", "cma_sesn_*", "oai_sess_*",
    "swm_*", "wfw_*", "*__sub_*",
  ].map(pattern => `${column} GLOB '${pattern}'`).join(" OR ") +
    ` OR (substr(${column},-18,2)='__' AND substr(${column},-16) NOT GLOB '*[^0-9a-f]*')`;
}

/** On first start (also after rollback), only rows predating the binding columns need work. */
export function ensureIdentities(t: Tenant): void {
  const sql = t.ctx.storage.sql;
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_v3_agent ON definitions(v3_id)");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_v3_sessions ON agents_index(v3_agent_id) WHERE v3_agent_id IS NOT NULL");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_v3_legacy ON agents_index(id) WHERE v3_system IS NULL");
  if (!sql.exec(`SELECT 1 FROM definitions WHERE v3_id IS NULL
    UNION ALL SELECT 1 FROM agents_index WHERE v3_system IS NULL LIMIT 1`).toArray().length) return;
  t.ctx.storage.transactionSync(() => {
    sql.exec(`UPDATE definitions SET v3_id=${AGENT_ID_SQL} WHERE v3_id IS NULL`, AGENT_PREFIX);
    // Legacy rows only recorded a slug. A fork can copy it after reuse and a later PUT can
    // populate features_json. Neither timestamps nor features identify the original parent.
    // Keep the label, leave ownership unknown and hide only recognizable system keys.
    sql.exec(`UPDATE agents_index SET v3_system=(${systemKeySql("agent_key")}
      OR (substr(agent_key,-12,6)='-fork-' AND substr(agent_key,-6) NOT GLOB '*[^0-9a-f]*'))
      WHERE v3_system IS NULL`);
  });
}
