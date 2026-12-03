import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { fetchOpenRouterGenerationCost } from "../pi/openrouter-generation.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { isProductionRuntime } from "../lib/runtime-env.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";
import { TENANT_PENDING_COSTS_JOB, scheduleJob } from "./alarms.ts";
import { BadRequestError, NotFoundError, ServiceUnavailableError } from "../effect/errors.ts";

/** Failed generation-cost lookups (about 4 minutes of backoff) before a pending cost is unresolved and its model paused. */
export const PENDING_COST_UNRESOLVED_ATTEMPTS = 7;

// ---- Costs settled after the response (P4): a cost_reported model's response without usage.cost ----

function ensurePendingCostTable(runtime: TenantState): void {
  runtime.exec(`CREATE TABLE IF NOT EXISTS pending_costs (
    ref_id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    generation_id TEXT,
    input_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    unresolved_at INTEGER
  )`);
}

/**
 * Owe a charge whose amount is not known yet: OpenRouter's response for a 0-priced or variable-priced model carried
 * no usage.cost. The exact cost is read from OpenRouter's generation record (GET /api/v1/generation) by the alarm,
 * with backoff, and settled under `refId`. Never guessed: after PENDING_COST_UNRESOLVED_ATTEMPTS failed lookups
 * (or with no generation id at all) the row is marked unresolved, alerted, and the model is refused for this
 * tenant (assertModelCostResolved) until it settles. Idempotent on refId.
 */
export async function owePendingCost(runtime: TenantState, input: {
  refId: string;
  model: string;
  generationId: string | null;
  note?: string;
  agentId?: string;
  actor?: string;
}): Promise<{ queued: true }> {
  requireProfile(runtime);
  ensurePendingCostTable(runtime);
  const now = runtime.now();
  runtime.sql.exec(
    `INSERT OR IGNORE INTO pending_costs (ref_id, model, generation_id, input_json, created_at, next_attempt_at, attempts, unresolved_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5, 0, ?6)`,
    input.refId,
    input.model,
    input.generationId,
    JSON.stringify({ note: input.note, agentId: input.agentId, actor: input.actor }),
    now,
    input.generationId ? null : now,
  );
  if (!input.generationId) alertUnresolvedCost(runtime, input.refId, input.model, "no generation id");
  await scheduleJob(runtime, TENANT_PENDING_COSTS_JOB, now + 1_000);
  return { queued: true };
}

const PendingReference = Schema.Struct({ ref_id: Schema.String });

const findUnresolvedCost = Effect.fn("TenantPendingCosts.findUnresolved")(function*(model: string) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(
    PendingReference, "SELECT ref_id FROM pending_costs WHERE model = ?1 AND unresolved_at IS NOT NULL LIMIT 1", model,
  );
  return row;
});

/** Refuse a model while a charge for it could not be resolved (see owePendingCost). */
export async function assertModelCostResolved(runtime: TenantState, model: string): Promise<void> {
  ensurePendingCostTable(runtime);
  const row = runtime.runSync(findUnresolvedCost(model));
  if (row) {
    throw new ServiceUnavailableError({ code: "model_cost_unresolved", message: `Model '${model}' is paused for this account: the cost of an earlier call (${row.ref_id}) could not be read from the provider yet` });
  }
}

function alertUnresolvedCost(runtime: TenantState, refId: string, model: string, reason: string): void {
  const tenantId = readProfileOrNull(runtime)?.id ?? "";
  console.error(JSON.stringify({ event: "model_cost_unresolved", tenantId, refId, model, reason }));
  if (runtime.env.ANALYTICS) {
    try {
      recordCamelRunAnalytics(runtime.env, {
        event: "model_cost_unresolved", tenantId, agentId: "", model, errorCode: "model_cost_unresolved", errorSummary: `${refId}: ${reason}`,
      });
    } catch {}
  }
}

/** Settles the pending costs that are due; returns when the next lookup is due, or null when none waits. */
export async function resolvePendingCosts(runtime: TenantState): Promise<number | null> {
  if (!readProfileOrNull(runtime)) return null;
  ensurePendingCostTable(runtime);
  const now = runtime.now();
  const due = runtime.sql
    .exec<{ ref_id: string; model: string; generation_id: string | null; input_json: string; attempts: number; unresolved_at: number | null }>(
      "SELECT ref_id, model, generation_id, input_json, attempts, unresolved_at FROM pending_costs WHERE generation_id IS NOT NULL AND next_attempt_at <= ?1 ORDER BY next_attempt_at LIMIT 20",
      now,
    )
    .toArray();
  for (const row of due) {
    const apiKey = runtime.env.OPENROUTER_API_KEY;
    const cost = apiKey ? await fetchOpenRouterGenerationCost(apiKey, row.generation_id!) : null;
    if (cost !== null) {
      const extra = JSON.parse(row.input_json) as { note?: string; agentId?: string; actor?: string };
      await runtime.rpc.settleUsage({
        refId: row.ref_id,
        model: row.model,
        inputTokens: 0,
        outputTokens: 0,
        vmMs: 0,
        costUsd: cost,
        responseCount: 0,
        note: extra.note ?? `OpenRouter generation ${row.generation_id}`,
        ...(extra.agentId ? { agentId: extra.agentId } : {}),
        ...(extra.actor ? { actor: extra.actor } : {}),
      });
      runtime.sql.exec("DELETE FROM pending_costs WHERE ref_id = ?1", row.ref_id);
      if (row.unresolved_at !== null) console.warn(JSON.stringify({ event: "model_cost_resolved", refId: row.ref_id, model: row.model, costUsd: cost }));
      continue;
    }
    const attempts = row.attempts + 1;
    const next = now + Math.min(3_600_000, pendingCostRetryBaseMs(runtime) * 2 ** Math.min(attempts, 11));
    const unresolved = row.unresolved_at === null && attempts >= PENDING_COST_UNRESOLVED_ATTEMPTS;
    runtime.sql.exec(
      "UPDATE pending_costs SET attempts = ?1, next_attempt_at = ?2, unresolved_at = CASE WHEN ?3 = 1 THEN ?4 ELSE unresolved_at END WHERE ref_id = ?5",
      attempts, next, unresolved ? 1 : 0, now, row.ref_id,
    );
    if (unresolved) alertUnresolvedCost(runtime, row.ref_id, row.model, `generation ${row.generation_id} has no cost after ${attempts} lookups`);
  }
  const nextDue = runtime.sql
    .exec<{ at: number | null }>("SELECT MIN(next_attempt_at) AS at FROM pending_costs WHERE generation_id IS NOT NULL")
    .one().at;
  return nextDue === null ? null : Math.max(nextDue, now + 1_000);
}

/** 2 s, doubling. Tests (never production) may shorten it with PENDING_COST_RETRY_BASE_MS. */
function pendingCostRetryBaseMs(runtime: TenantState): number {
  const override = Number(runtime.env.PENDING_COST_RETRY_BASE_MS);
  return !isProductionRuntime(runtime.env) && Number.isFinite(override) && override > 0 ? override : 2_000;
}

/** The charges owed with an amount not settled yet, for operators (ops pending-costs). */
export async function listPendingCosts(runtime: TenantState): Promise<Array<{
  refId: string; model: string; generationId: string | null; createdAt: number; attempts: number; unresolvedAt: number | null;
}>> {
  requireProfile(runtime);
  ensurePendingCostTable(runtime);
  return runtime.sql
    .exec<{ ref_id: string; model: string; generation_id: string | null; created_at: number; attempts: number; unresolved_at: number | null }>(
      "SELECT ref_id, model, generation_id, created_at, attempts, unresolved_at FROM pending_costs ORDER BY created_at",
    )
    .toArray()
    .map((r) => ({ refId: r.ref_id, model: r.model, generationId: r.generation_id, createdAt: r.created_at, attempts: r.attempts, unresolvedAt: r.unresolved_at }));
}

/**
 * An operator settles a pending charge at an amount they established (e.g. from OpenRouter's dashboard) or clears it
 * without charging. Either way the model is unpaused for the tenant, and the action is audited: a row in
 * pending_cost_audit (who, why, what) and a structured log line.
 */
export async function operatorResolvePendingCost(runtime: TenantState, input: {
  refId: string;
  action: "settle" | "clear";
  costUsd?: number;
  reason: string;
  operator: string;
}): Promise<{ refId: string; action: "settle" | "clear"; costUsd: number | null }> {
  const profile = requireProfile(runtime);
  ensurePendingCostTable(runtime);
  runtime.sql.exec(`CREATE TABLE IF NOT EXISTS pending_cost_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ref_id TEXT NOT NULL, model TEXT NOT NULL, action TEXT NOT NULL,
    cost_usd REAL, reason TEXT NOT NULL, operator TEXT NOT NULL, at INTEGER NOT NULL
  )`);
  const row = runtime.sql
    .exec<{ model: string; generation_id: string | null; input_json: string }>(
      "SELECT model, generation_id, input_json FROM pending_costs WHERE ref_id = ?1",
      input.refId,
    )
    .toArray()[0];
  if (!row) throw new NotFoundError({ code: "pending_cost_not_found", message: `No pending charge '${input.refId}'` });
  if (input.action === "settle") {
    if (input.costUsd === undefined || !Number.isFinite(input.costUsd) || input.costUsd < 0) {
      throw new BadRequestError({ code: "invalid_request", message: "`costUsd` (a non-negative amount) is required to settle" });
    }
    const extra = JSON.parse(row.input_json) as { agentId?: string; actor?: string };
    await runtime.rpc.settleUsage({
      refId: input.refId,
      model: row.model,
      inputTokens: 0,
      outputTokens: 0,
      vmMs: 0,
      costUsd: input.costUsd,
      responseCount: 0,
      note: `Pending cost settled by ${input.operator}: ${input.reason}`,
      ...(extra.agentId ? { agentId: extra.agentId } : {}),
      ...(extra.actor ? { actor: extra.actor } : {}),
    });
  }
  const now = runtime.now();
  runtime.sql.exec("DELETE FROM pending_costs WHERE ref_id = ?1", input.refId);
  runtime.sql.exec(
    "INSERT INTO pending_cost_audit (ref_id, model, action, cost_usd, reason, operator, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    input.refId, row.model, input.action, input.action === "settle" ? input.costUsd! : null, input.reason, input.operator, now,
  );
  console.warn(JSON.stringify({
    event: "pending_cost_operator_resolved", tenantId: profile.id, refId: input.refId, model: row.model,
    action: input.action, costUsd: input.action === "settle" ? input.costUsd : null, operator: input.operator,
  }));
  return { refId: input.refId, action: input.action, costUsd: input.action === "settle" ? input.costUsd! : null };
}
