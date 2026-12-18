import { normalizeActorValue, observeActorSync, resolveUserIdSync } from "./users.ts";
import { recordCamelRunAnalytics, type CamelRunAnalyticsEvent } from "../analytics.ts";
import { emitGoalHits, evaluatePendingToolGoalsAsync, evaluateRunGoalsSync, type PendingToolGoalEval } from "./goals.ts";
import type { Tenant } from "./context.ts";
import type { RunReport } from "../pi/run-report-outbox.ts";
import { normalizeIndexedRunError } from "../runs-observability.ts";

// Bind optional metrics twice by slot: NULL means missing on an older sender, zero is a real sample.
export function indexRunReport(sql: SqlStorage, agentId: string, r: RunReport, code: string | null,
  provider: string | null, now: number, actor: string | null = null, userId: string | null = null,
  previousStart?: number): boolean {
  const cause = normalizeIndexedRunError(r.status, code, provider);
  const identity = actor || userId;
  // Naming started_at in SET rewrites the time index even when the value is unchanged.
  const changeStart = r.startedAt != null && r.startedAt !== previousStart;
  // Match only the immutable session snapshot. Keep the first receipt on equal-sequence replay.
  return sql.exec(`INSERT INTO runs_index (
    run_id, agent_id, agent_key, status, started_at, ended_at, duration_ms, model, definition_slug,
    config_hash, billing_mode, error_code, provider_error, error_layer, error_category, cost_usd, input_tokens, output_tokens,
    cache_read_tokens, cache_write_tokens, vm_ms, agent_ms, first_token_ms, first_tool_ms,
    tool_call_count, tool_error_count, failed_tools_json, files_changed_count, last_seq, updated_at,
    experiment_id, experiment_arm, title, handoff_json${identity ? ", actor, user_id" : ""}
  ) VALUES (
    ?1, ?2, COALESCE((SELECT agent_key FROM agents_index WHERE id = ?2), ''), ?3, COALESCE(?4, ?5),
    ?6, ?7, COALESCE(?8, ''), COALESCE(?9, ''), COALESCE(?10, ''), COALESCE(?11, ''), ?12, ?13, ?29, ?30,
    COALESCE(?14, 0), COALESCE(?15, 0), COALESCE(?16, 0), COALESCE(?17, 0), COALESCE(?18, 0),
    COALESCE(?19, 0), COALESCE(?20, 0), ?21, ?22, COALESCE(?23, 0), COALESCE(?24, 0), COALESCE(?28, '[]'), COALESCE(?25, 0), ?26, ?27,
    ?31, ?32, ?33,
    ${r.terminalHandoff ? `CASE WHEN json_extract(?34,'$.tool') IN
      (SELECT value FROM json_each((SELECT v3_handoff_tools FROM agents_index WHERE id=?2))) THEN ?34 END` : "?34"}${identity ? ", ?35, ?36" : ""}
  ) ON CONFLICT(run_id) DO UPDATE SET
    agent_key = COALESCE(NULLIF(excluded.agent_key, ''), agent_key), status = excluded.status,
    ${changeStart ? "started_at = ?4," : ""}
    ended_at = COALESCE(?6, ended_at), duration_ms = COALESCE(?7, duration_ms),
    model = COALESCE(?8, model), definition_slug = COALESCE(?9, definition_slug),
    config_hash = COALESCE(?10, config_hash), billing_mode = COALESCE(?11, billing_mode),
    error_code = excluded.error_code, provider_error = excluded.provider_error,
    error_layer = excluded.error_layer, error_category = excluded.error_category,
    cost_usd = COALESCE(?14, cost_usd), input_tokens = COALESCE(?15, input_tokens),
    output_tokens = COALESCE(?16, output_tokens), cache_read_tokens = COALESCE(?17, cache_read_tokens),
    cache_write_tokens = COALESCE(?18, cache_write_tokens), vm_ms = COALESCE(?19, vm_ms),
    agent_ms = COALESCE(?20, agent_ms), first_token_ms = COALESCE(?21, first_token_ms),
    first_tool_ms = COALESCE(?22, first_tool_ms), tool_call_count = COALESCE(?23, tool_call_count),
    tool_error_count = COALESCE(?24, tool_error_count),
    failed_tools_json = COALESCE(?28, CASE WHEN excluded.status IN ('completed', 'failed', 'cancelled') THEN '[]' ELSE runs_index.failed_tools_json END),
    files_changed_count = COALESCE(?25, files_changed_count),
    experiment_id = COALESCE(experiment_id, ?31), experiment_arm = COALESCE(experiment_arm, ?32),
    title = COALESCE(title, excluded.title),
    handoff_json = COALESCE(handoff_json, excluded.handoff_json),
    last_seq = excluded.last_seq, updated_at = excluded.updated_at
    ${identity ? ", actor = COALESCE(NULLIF(?35, ''), actor), user_id = COALESCE(NULLIF(?36, ''), user_id)" : ""}
  WHERE excluded.last_seq >= runs_index.last_seq`,
    r.runId, agentId, r.status, r.startedAt ?? null, r.at, r.endedAt ?? null, r.durationMs ?? null,
    r.model ?? null, r.definitionSlug ?? null, r.configHash ?? null, r.billingMode ?? null, code, provider,
    r.costUsd ?? null, r.inputTokens ?? null, r.outputTokens ?? null, r.cacheReadTokens ?? null,
    r.cacheWriteTokens ?? null, r.vmMs ?? null, r.agentMs ?? null, r.firstTokenMs ?? null, r.firstToolMs ?? null,
    r.toolCallCount ?? null, r.toolErrorCount ?? null, r.filesChangedCount ?? null, r.seq, now,
    r.failedTools ? JSON.stringify(r.failedTools) : null, cause?.layer ?? "", cause?.category ?? "",
    r.experimentId ?? null, r.experimentArm ?? null, r.title ?? null,
    r.terminalHandoff ? JSON.stringify(r.terminalHandoff) : null,
    ...(identity ? [actor ?? "", userId ?? ""] : [])).rowsWritten > 0;
}

/**
 * Each agent's latest run (V2-L14). A report needs a newer seq, or a time more than a minute newer: an agent
 * destroyed and recreated under the same id (a delete whose index step failed) starts its seq again.
 */
export function applyRunReportsSync(t: Tenant, tenantId: string, agentId: string, reports: RunReport[],
  outbox: typeof import("./otel-outbox.ts") | undefined, now = Date.now()) {
  const analytics = t.env.ANALYTICS || t.env.ANALYTICS_PIPELINE;
  const indexed: CamelRunAnalyticsEvent[] = [];
  const hits: ReturnType<typeof evaluateRunGoalsSync>["newHits"] = [];
  const pending: PendingToolGoalEval[] = [];
  const sql = t.ctx.storage.sql;
  let anyFailureInserted = false;
  for (const report of reports.slice().sort((a, b) => a.seq - b.seq)) {
    const { runId, status, at, seq } = report;
    const code = status === "failed" || status === "cancelled" ? report.errorCode?.slice(0, 64) ?? null : null;
    const provider = status === "failed" && code === "model_error" ? report.providerError?.slice(0, 64) ?? null : null;
    outbox?.enqueueTrace(t, agentId, report, now);
    const actor = normalizeActorValue(report.actor);
    const userId = actor ? observeActorSync(sql, actor, at, now) : null;
    const terminal = status === "completed" || status === "failed" || status === "cancelled";
    const previous = terminal
      ? sql.exec<{ status: string; started_at: number }>("SELECT status, started_at FROM runs_index WHERE run_id = ?", runId).toArray()[0]
      : undefined;
    if (indexRunReport(sql, agentId, report, code, provider, now, actor, userId, previous?.started_at) && terminal) {
      const run = sql.exec<{ agent_key: string; actor: string }>(
        "SELECT agent_key, actor FROM runs_index WHERE run_id = ?", runId).one();
      const owner = userId ?? (run.actor ? resolveUserIdSync(sql, run.actor) : null);
      const { newHits, pendingToolGoals } = evaluateRunGoalsSync(sql, agentId, run.agent_key, report, run.actor, owner, now);
      pending.push(...pendingToolGoals);
      hits.push(...newHits);
      // Equal-sequence retries can refresh the index. Count only the first terminal transition.
      if (analytics && previous?.status !== "completed" && previous?.status !== "failed" && previous?.status !== "cancelled") {
        // Reuse the v7 event fields only on run_indexed. Read the accepted receipt
        // after the session tool check, never the unverified report.
        const snapshot = t.env.ANALYTICS_PIPELINE && sql.exec<{ goalHits: string; eventName: string; eventProperties: string }>(
          `SELECT goal_hits_json AS goalHits, COALESCE(title, '') AS eventProperties,
                  CASE WHEN handoff_json IS NULL THEN 'standard' ELSE 'handoff' END AS eventName
           FROM runs_index WHERE run_id = ?`, runId).one();
        indexed.push({
          event: "run_indexed", tenantId, agentId, runId, status, actor: run.actor, userId: owner ?? "", ...snapshot,
          model: report.model, configHash: report.configHash, definitionSlug: report.definitionSlug,
          billingMode: report.billingMode === "byok" || report.billingMode === "platform" ? report.billingMode : "",
          errorCode: code ?? undefined, durationMs: report.durationMs, costUsd: report.costUsd,
          inputTokens: report.inputTokens, outputTokens: report.outputTokens, cacheReadTokens: report.cacheReadTokens,
          cacheWriteTokens: report.cacheWriteTokens, vmMs: report.vmMs, agentMs: report.agentMs,
          toolCallCount: report.toolCallCount, filesChangedCount: report.filesChangedCount,
        });
      }
    }
    if (status === "failed") {
      const inserted = sql.exec(
        `INSERT OR IGNORE INTO agent_run_failures (run_id, agent_id, at, error_code)
           SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM agents_index WHERE id = ?2)`,
        runId, agentId, at, code,
      );
      if (inserted.rowsWritten) anyFailureInserted = true;
    }
    sql.exec(
      `UPDATE agents_index SET last_run_id = ?1, last_run_status = ?2, last_run_at = ?3, last_run_error_code = ?4,
           last_run_provider_error = ?5, last_run_seq = ?6, updated_at = MAX(updated_at, ?3)
         WHERE id = ?7 AND (last_run_seq < ?6 OR ?3 > last_run_at + 60000)`,
      runId, status, at, code, provider, seq, agentId,
    );
  }
  if (anyFailureInserted) {
    sql.exec(
      `DELETE FROM agent_run_failures WHERE rowid IN (
           SELECT rowid FROM agent_run_failures WHERE at < ? ORDER BY at LIMIT 500
         )`,
      now - 48 * 3_600_000,
    );
  }
  return () => {
    for (const event of indexed) recordCamelRunAnalytics(t.env, event);
    emitGoalHits(t, tenantId, hits);
    if (pending.length) t.ctx.waitUntil?.(evaluatePendingToolGoalsAsync(t, pending));
  };
}
