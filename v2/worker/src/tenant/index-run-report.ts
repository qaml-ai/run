import type { RunReport } from "../pi/run-report-outbox.ts";
import { normalizeIndexedRunError } from "../runs-observability.ts";

// Bind optional metrics twice by slot: NULL means missing on an older sender, zero is a real sample.
export function indexRunReport(sql: SqlStorage, agentId: string, r: RunReport, code: string | null,
  provider: string | null, now: number, actor: string | null = null, userId: string | null = null): boolean {
  const cause = normalizeIndexedRunError(r.status, code, provider);
  const identity = actor || userId;
  return sql.exec(`INSERT INTO runs_index (
    run_id, agent_id, agent_key, status, started_at, ended_at, duration_ms, model, definition_slug,
    config_hash, billing_mode, error_code, provider_error, error_layer, error_category, cost_usd, input_tokens, output_tokens,
    cache_read_tokens, cache_write_tokens, vm_ms, agent_ms, first_token_ms, first_tool_ms,
    tool_call_count, tool_error_count, failed_tools_json, files_changed_count, last_seq, updated_at${identity ? ", actor, user_id" : ""}
  ) VALUES (
    ?1, ?2, COALESCE((SELECT agent_key FROM agents_index WHERE id = ?2), ''), ?3, COALESCE(?4, ?5),
    ?6, ?7, COALESCE(?8, ''), COALESCE(?9, ''), COALESCE(?10, ''), COALESCE(?11, ''), ?12, ?13, ?29, ?30,
    COALESCE(?14, 0), COALESCE(?15, 0), COALESCE(?16, 0), COALESCE(?17, 0), COALESCE(?18, 0),
    COALESCE(?19, 0), COALESCE(?20, 0), ?21, ?22, COALESCE(?23, 0), COALESCE(?24, 0), COALESCE(?28, '[]'), COALESCE(?25, 0), ?26, ?27${identity ? ", ?31, ?32" : ""}
  ) ON CONFLICT(run_id) DO UPDATE SET
    agent_key = COALESCE(NULLIF(excluded.agent_key, ''), agent_key), status = excluded.status,
    started_at = COALESCE(?4, started_at), ended_at = COALESCE(?6, ended_at), duration_ms = COALESCE(?7, duration_ms),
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
    last_seq = excluded.last_seq, updated_at = excluded.updated_at
    ${identity ? ", actor = COALESCE(NULLIF(?31, ''), actor), user_id = COALESCE(NULLIF(?32, ''), user_id)" : ""}
  WHERE excluded.last_seq >= runs_index.last_seq`,
    r.runId, agentId, r.status, r.startedAt ?? null, r.at, r.endedAt ?? null, r.durationMs ?? null,
    r.model ?? null, r.definitionSlug ?? null, r.configHash ?? null, r.billingMode ?? null, code, provider,
    r.costUsd ?? null, r.inputTokens ?? null, r.outputTokens ?? null, r.cacheReadTokens ?? null,
    r.cacheWriteTokens ?? null, r.vmMs ?? null, r.agentMs ?? null, r.firstTokenMs ?? null, r.firstToolMs ?? null,
    r.toolCallCount ?? null, r.toolErrorCount ?? null, r.filesChangedCount ?? null, r.seq, now,
    r.failedTools ? JSON.stringify(r.failedTools) : null, cause?.layer ?? "", cause?.category ?? "",
    ...(identity ? [actor ?? "", userId ?? ""] : [])).rowsWritten > 0;
}
