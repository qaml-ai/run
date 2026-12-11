import type { SettleUsageInput } from "./settlement.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type Env } from "./types.ts";

const usageColumns = "day, model, runs_count, own_key_runs, input_tokens, output_tokens, cache_read_tokens, vm_ms, agent_ms, cost_usd";
const addUsage = `DO UPDATE SET
  runs_count = runs_count + excluded.runs_count,
  own_key_runs = own_key_runs + excluded.own_key_runs,
  input_tokens = input_tokens + excluded.input_tokens,
  output_tokens = output_tokens + excluded.output_tokens,
  cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
  vm_ms = vm_ms + excluded.vm_ms,
  agent_ms = agent_ms + excluded.agent_ms,
  cost_usd = cost_usd + excluded.cost_usd`;

/** Called inside the settlement transaction, after any ledger dedupe and cash clamping. */
export function recordDailyUsage(sql: SqlStorage, day: string, input: SettleUsageInput, responses: number, cost: number) {
  const values = [day, input.model, responses, input.byok === true ? responses : 0, input.inputTokens,
    input.outputTokens, input.cacheReadTokens ?? 0, input.vmMs, input.agentMs ?? 0, cost];
  sql.exec(`INSERT INTO usage_daily (${usageColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, model) ${addUsage}`, ...values);
  if (typeof input.agentId === "string" && input.agentId.length > 0) {
    sql.exec(`INSERT INTO usage_agent_daily (${usageColumns}, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, agent_id, model) ${addUsage}`, ...values, input.agentId);
  }
}

function firstUsageDay(days: number) {
  const clamped = Math.min(365, Math.max(1, Math.floor(days)));
  return new Date(Date.now() - (clamped - 1) * 86_400_000).toISOString().slice(0, 10);
}

function usageKind(model: string) {
  return model.startsWith("image:") ? "image" : "turn";
}

type UsageTotals = {
  cost: number;
  responses: number;
  input: number;
  output: number;
  vmMs: number;
  agentMs: number;
};

function readUsageDaysSince(sql: SqlStorage, since: string, agentId?: string) {
  const source = agentId === undefined ? "usage_daily WHERE day >= ?" : "usage_agent_daily WHERE agent_id = ? AND day >= ?";
  const rows = sql.exec<UsageTotals & { day: string; model: string }>(
    `SELECT day, model, cost_usd AS cost, runs_count AS responses, input_tokens AS input, output_tokens AS output,
       vm_ms AS vmMs, agent_ms AS agentMs FROM ${source} ORDER BY day DESC, model ASC`,
    ...(agentId === undefined ? [] : [agentId]), since,
  );
  // Preserve the original /v2/usage field order for both daily views.
  return rows.toArray().map(({ day, model, cost, responses, input, output, vmMs, agentMs }) => ({
    day, model, kind: usageKind(model), cost: Number(cost), platformCost: Number(cost),
    responses: Number(responses), input: Number(input), output: Number(output), vmMs: Number(vmMs), agentMs: Number(agentMs ?? 0),
  }));
}

export function readUsageDays(sql: SqlStorage, days: number, agentId?: string) {
  return readUsageDaysSince(sql, firstUsageDay(days), agentId);
}

const sumUsage = `COALESCE(SUM(cost_usd), 0) AS cost, COALESCE(SUM(runs_count), 0) AS responses,
  COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output,
  COALESCE(SUM(vm_ms), 0) AS vmMs, COALESCE(SUM(agent_ms), 0) AS agentMs`;
const zeroUsage: UsageTotals = { cost: 0, responses: 0, input: 0, output: 0, vmMs: 0, agentMs: 0 };

function addTotals(total: UsageTotals, usage: UsageTotals) {
  total.cost += usage.cost;
  total.responses += usage.responses;
  total.input += usage.input;
  total.output += usage.output;
  total.vmMs += usage.vmMs;
  total.agentMs += usage.agentMs;
}

type ModelUsage = UsageTotals & { model: string; kind: string };
type AgentUsage = UsageTotals & { agentId: string; models: ModelUsage[] };

/** Rounded to the ledger's 8 decimals for money, whole numbers otherwise, never below zero. */
function remainder(total: UsageTotals, part: UsageTotals): UsageTotals {
  return {
    cost: Math.max(0, Number((total.cost - part.cost).toFixed(8))),
    responses: Math.max(0, Math.round(total.responses - part.responses)),
    input: Math.max(0, Math.round(total.input - part.input)),
    output: Math.max(0, Math.round(total.output - part.output)),
    vmMs: Math.max(0, Math.round(total.vmMs - part.vmMs)),
    agentMs: Math.max(0, Math.round(total.agentMs - part.agentMs)),
  };
}

/**
 * Spend by agent over a range, with the range's daily rows read in the same call, so the parts add up to `days`.
 * SQLite ranks the agents and only the top `limit` are held here: a large account has thousands of agents in a range
 * (about 1,200 agent and model pairs a day on the busiest one, measured 2026-12-01).
 */
export function readUsageByAgent(sql: SqlStorage, days: number, limit: number) {
  const since = firstUsageDay(days);
  const top = Math.min(1000, Math.max(1, Math.floor(limit)));
  // V2-L17: the unary + keeps the ranking on the primary key's day range. Grouping by a bare agent_id makes SQLite
  // walk the whole (agent_id, day) index instead, every day kept (400), to skip a sort. The outer read then seeks that
  // index once per ranked agent, so it reads only the top agents' rows.
  const ranked = `SELECT agent_id FROM usage_agent_daily WHERE day >= ?1 GROUP BY +agent_id
    ORDER BY SUM(cost_usd) DESC, SUM(runs_count) DESC, agent_id ASC LIMIT ?2`;
  const rows = sql.exec<UsageTotals & { agentId: string; model: string }>(
    `SELECT agent_id AS agentId, model, ${sumUsage} FROM usage_agent_daily
     WHERE day >= ?1 AND agent_id IN (${ranked}) GROUP BY agent_id, model`, since, top,
  );
  const grouped = new Map<string, AgentUsage>();
  for (const { agentId, model, ...usage } of rows) {
    let agent = grouped.get(agentId);
    if (!agent) {
      agent = { agentId, ...zeroUsage, models: [] };
      grouped.set(agentId, agent);
    }
    agent.models.push({ model, kind: usageKind(model), ...usage });
    addTotals(agent, usage);
  }
  const shown = [...grouped.values()];
  shown.sort((a, b) => b.cost - a.cost || b.responses - a.responses || a.agentId.localeCompare(b.agentId));
  const keys = new Map<string, string>();
  // DO SQLite accepts at most 100 bound parameters per statement.
  for (let i = 0; i < shown.length; i += 100) {
    const ids = shown.slice(i, i + 100).map(agent => agent.agentId);
    const entries = sql.exec<{ id: string; agent_key: string }>(
      `SELECT id, agent_key FROM agents_index WHERE id IN (${ids.map(() => "?").join(", ")})`, ...ids,
    );
    for (const { id, agent_key } of entries) keys.set(id, agent_key);
  }
  const agents = shown.map(agent => ({
    ...agent, agentKey: keys.get(agent.agentId) ?? null, deleted: !keys.has(agent.agentId),
    models: agent.models.sort((a, b) => b.cost - a.cost || a.model.localeCompare(b.model)),
  }));

  const { count, ...attributed } = sql.exec<UsageTotals & { count: number }>(
    `SELECT COUNT(DISTINCT agent_id) AS count, ${sumUsage} FROM usage_agent_daily WHERE day >= ?1`, since,
  ).one();
  const shownTotals = { ...zeroUsage };
  for (const agent of agents) addTotals(shownTotals, agent);
  const others = Number(count) - agents.length;
  const dailyRows = readUsageDaysSince(sql, since);
  const total = { ...zeroUsage };
  for (const row of dailyRows) addTotals(total, row);
  const stamp = sql.exec<{ v: string }>("SELECT v FROM tenant_kv WHERE k = 'usage_by_agent_since'").toArray()[0];
  return {
    days: dailyRows,
    agents,
    otherAgents: others > 0 ? { count: others, ...remainder(attributed, shownTotals) } : null,
    unattributed: remainder(total, attributed),
    attributedSince: stamp ? new Date(Number(stamp.v)).toISOString().slice(0, 10) : null,
  };
}

export async function readTenantUsage(
  env: Env,
  tenantId: string,
  input: { days?: number; by?: string; agent?: string; limit?: number },
) {
  const days = Number.isFinite(input.days) ? Math.min(365, Math.max(1, Math.floor(input.days!))) : 30;
  const tenant = getTenantStub(env, tenantId);
  if (input.by !== undefined) {
    if (input.by !== "agent") throw new ApiError(400, "invalid_request", "by must be agent");
    if (input.agent !== undefined) throw new ApiError(400, "invalid_request", "Supply only one of by and agent");
    // Only read with by=agent: a request without the opt-ins answers exactly as before, whatever else it carries.
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new ApiError(400, "invalid_request", "limit must be an integer from 1 to 1000");
    }
    // One call reads the days and the split together, so the parts add up to the days.
    return tenant.getUsageByAgent(days, limit);
  }
  const rows = input.agent === undefined ? await tenant.getUsageDays(days) : await tenant.getAgentUsageDays(input.agent, days);
  return { days: rows };
}
