import { getAgentStub } from "../agent/shared.ts";
import { randomId } from "../crypto.ts";
import type { ConfigOverrides } from "../lib/config-overrides.ts";
import { apiError } from "../lib/error-codes.ts";
import { callTenantRpcOrPending } from "../tenant-rpc.ts";
import { requireProfile } from "./accounts.ts";
import type { Tenant } from "./context.ts";
import { experimentResults } from "./experiment-results.ts";

export type Draft = { agentKey: string; candidate: ConfigOverrides; candidatePercent: number };
type Experiment = Draft & { id: string; agentId: string; createdAt: number };
type Row = { data: string; state: "draft" | "running" | "stopped" | "promoted" | "discarded" };

function unpack(row: Row) {
  return { ...JSON.parse(row.data) as Experiment, state: row.state };
}

function store(t: Tenant) {
  const sql = t.ctx.storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS experiments (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL)`);
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS one_running ON experiments(agent_id) WHERE state = 'running'");
  return sql;
}

export function runningExperiment(t: Tenant, agentId: string) {
  const row = t.ctx.storage.sql.exec<Row>("SELECT data, state FROM experiments WHERE agent_id = ? AND state = 'running'", agentId).toArray()[0];
  return row ? unpack(row) : null;
}

// Serialize changes per agent across the call to AgentDO. Run submissions read the last committed state.
export async function experiment(t: Tenant, changing: Set<string>, action: string, id?: string, draft?: Draft) {
  const tenantId = requireProfile(t).id;
  const sql = store(t);
  if (draft) {
    const target = sql.exec<{ id: string }>("SELECT id FROM agents_index WHERE agent_key = ?", draft.agentKey).toArray()[0];
    if (!target) throw apiError("agent_not_found", "Unknown agent key");
    const data = { ...draft, id: randomId("exp", 8), agentId: target.id, createdAt: Date.now() };
    sql.exec("INSERT INTO experiments VALUES (?, ?, 'draft', ?)", data.id, target.id, JSON.stringify(data));
    return { ...data, state: "draft" };
  }
  if (action === "list") {
    const rows = sql.exec<Row>("SELECT json_remove(data, '$.candidate') AS data, state FROM experiments ORDER BY rowid DESC");
    return { experiments: rows.toArray().map(row => ({ ...JSON.parse(row.data) as Omit<Experiment, "candidate">, state: row.state })) };
  }
  const row = sql.exec<Row>("SELECT * FROM experiments WHERE id = ?", id!).toArray()[0];
  if (!row) throw apiError("experiment_not_found", "Experiment not found");
  const exp = unpack(row);
  if (action === "get") return exp;
  if (action === "results") return experimentResults(sql, exp.id);

  const state = action === "start" && exp.state === "draft" ? "running"
    : action === "stop" && exp.state === "running" ? "stopped"
    : action === "promote" && exp.state === "stopped" ? "promoted"
    : action === "discard" && (exp.state === "draft" || exp.state === "stopped") ? "discarded" : null;
  if (!state) throw apiError("conflict", `Cannot ${action} a ${exp.state} experiment`);
  if (changing.has(exp.agentId)) throw apiError("conflict", "An experiment change is in progress");
  changing.add(exp.agentId);
  try {
    if (state === "running" || state === "promoted") {
      if (runningExperiment(t, exp.agentId)) throw apiError("conflict", "An experiment is already running on this agent");
      const agent = getAgentStub(t.env, exp.agentId);
      const features = await callTenantRpcOrPending("enableExperiment", () =>
        agent.enableExperiment(tenantId, exp.agentKey, exp.candidate, state === "promoted"), "Agent");
      if (features) sql.exec("UPDATE agents_index SET features_json = ? WHERE id = ?", JSON.stringify(features), exp.agentId);
    }
    sql.exec("UPDATE experiments SET state = ? WHERE id = ?", state, exp.id);
    return { ...exp, state };
  } finally {
    changing.delete(exp.agentId);
  }
}
