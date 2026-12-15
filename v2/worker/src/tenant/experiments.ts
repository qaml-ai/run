import { getAgentStub } from "../agent/shared.ts";
import { randomId } from "../crypto.ts";
import { computeConfigHash } from "../lib/config-hash.ts";
import type { ConfigOverrides } from "../lib/config-overrides.ts";
import { apiError } from "../lib/error-codes.ts";
import { callTenantRpcOrPending, omitWhileUpdating } from "../tenant-rpc.ts";
import { requireProfile } from "./accounts.ts";
import type { Tenant } from "./context.ts";
import { experimentResults } from "./experiment-results.ts";

export type Draft = { agentKey: string; candidate: ConfigOverrides; candidatePercent: number };
type Test = { evalRunId: string; evalSet: string };
export type Change = { confirm?: string; test?: Test };
type Experiment = Draft & Partial<Test> & {
  id: string; agentId: string; createdAt: number; stoppedAt?: number;
};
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
export async function experiment(t: Tenant, changing: Set<string>, action: string, id?: string, draft?: Draft, change?: Change) {
  const tenantId = requireProfile(t).id;
  const sql = store(t);
  if (draft) {
    const target = sql.exec<{ id: string }>("SELECT id FROM agents_index WHERE agent_key = ?", draft.agentKey).toArray()[0];
    if (!target) throw apiError("agent_not_found", "Unknown agent key");
    const data: Experiment = { ...draft, id: randomId("exp", 8), agentId: target.id, createdAt: Date.now() };
    sql.exec("INSERT INTO experiments VALUES (?, ?, 'draft', ?)", data.id, target.id, JSON.stringify(data));
    return { ...data, state: "draft", lifecycle: "Draft" };
  }
  if (action === "list") {
    const rows = sql.exec<Row>("SELECT json_remove(data, '$.candidate') AS data, state FROM experiments ORDER BY rowid DESC");
    return { experiments: rows.toArray().map(unpack) };
  }
  const row = sql.exec<Row>("SELECT * FROM experiments WHERE id = ?", id!).toArray()[0];
  if (!row) throw apiError("experiment_not_found", "Experiment not found");
  const exp = unpack(row);
  if (action === "results") return experimentResults(sql, exp.id);
  if (action === "test" && exp.state === "draft") return exp;

  const agent = getAgentStub(t.env, exp.agentId);
  async function preview() {
    const { canUndo, ...expected } = await callTenantRpcOrPending("reviewExperiment", () =>
      agent.reviewExperiment(tenantId, exp.agentKey, exp.state === "promoted" ? exp.id : undefined), "Agent");
    const action = exp.state === "draft" ? `Go live for ${exp.candidatePercent}% of actors`
      : exp.state === "stopped" ? "Apply for all actors" : "Undo for all actors";
    const digest = computeConfigHash({ experiment: exp, expected });
    return { expected, canUndo, confirmation: `${action} on ${exp.agentKey} [${digest}]` };
  }
  if (action === "get") {
    // Stop must stay available even when the target cannot be read.
    if (exp.state === "running" || exp.state === "discarded") return exp;
    // V2-L72: only GET can omit the preview. Live changes below still require a current review.
    const review = await preview().catch(omitWhileUpdating);
    if (!review) return exp;
    return { ...exp, confirmation: review.confirmation, canUndo: exp.state === "promoted" && review.canUndo };
  }

  const state = action === "go_live" && exp.state === "draft" ? "running"
    : action === "stop" && exp.state === "running" ? "stopped"
    : action === "apply" && exp.state === "stopped" ? "promoted"
    : action === "undo" && exp.state === "promoted" ? "stopped"
    : action === "discard" && (exp.state === "draft" || exp.state === "stopped") ? "discarded" : null;
  // The test was admitted on this immutable draft. Keep its receipt even if someone went live meanwhile.
  if (action === "link" && change?.test) {
    sql.exec("UPDATE experiments SET data = json_patch(data, ?) WHERE id = ?", JSON.stringify(change.test), exp.id);
    return exp;
  }
  if (!state) throw apiError("conflict", `Cannot ${action} a ${exp.state} experiment`);
  if (changing.has(exp.agentId)) throw apiError("conflict", "An experiment change is in progress");
  changing.add(exp.agentId);
  try {
    if (state === "running" || state === "promoted" || action === "undo") {
      if (runningExperiment(t, exp.agentId)) throw apiError("conflict", "An experiment is already running on this agent");
      const { confirmation, expected } = await preview();
      if (change?.confirm !== confirmation) throw apiError("conflict", "Review the experiment and send its current confirmation as confirm");
      const features = action === "undo"
        ? (await callTenantRpcOrPending("undoApply", () => agent.undoApply(tenantId, exp.id), "Agent")).features
        : await callTenantRpcOrPending("confirmExperiment", () =>
          agent.confirmExperiment(tenantId, exp.agentKey, exp.candidate, state === "promoted", exp.id, expected), "Agent");
      if (features) sql.exec("UPDATE agents_index SET features_json = ? WHERE id = ?", JSON.stringify(features), exp.agentId);
    }
    const changes = state === "stopped" ? { stoppedAt: Date.now() } : {};
    sql.exec("UPDATE experiments SET state = ?, data = json_patch(data, ?) WHERE id = ?", state, JSON.stringify(changes), exp.id);
    return { ...exp, ...changes, state, canUndo: state === "promoted" };
  } finally {
    changing.delete(exp.agentId);
  }
}
