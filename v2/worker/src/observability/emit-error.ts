import type { AnalyticsSinks } from "../analytics.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { buildIssueKey, normalizeError, type ErrorLayer } from "./error-normalizer.ts";
import { buildErrorRecord } from "./records.ts";

export interface EmitObsErrorInput {
  source: string;
  sourceId: string;
  tenantId: string;
  agentId?: string;
  runId?: string;
  callId?: string;
  code?: string | null;
  message?: string | null;
  providerError?: string | null;
  errorLayer?: ErrorLayer;
  toolName?: string | null;
  httpStatus?: number | null;
  provider?: string;
  model?: string;
  recovered?: boolean;
  runStatus?: string;
  actor?: string;
  userId?: string;
  configHash?: string;
  definitionSlug?: string;
  ts?: string;
}

export function emitObsError(
  target: AnalyticsSinks | undefined,
  input: EmitObsErrorInput,
  waitUntil?: (promise: Promise<unknown>) => void,
): void {
  if (!target || target.ANALYTICS_PIPELINE_ENABLED !== "true" || !input.tenantId) return;
  const norm = normalizeError({
    code: input.code,
    message: input.message,
    providerError: input.providerError,
    source: input.errorLayer,
    toolName: input.toolName,
    httpStatus: input.httpStatus,
  });
  const record = buildErrorRecord({
    source: input.source,
    source_id: input.sourceId,
    ts: input.ts,
    tenant_id: input.tenantId,
    agent_id: input.agentId,
    run_id: input.runId,
    call_id: input.callId,
    issue_key: buildIssueKey(norm, input.toolName),
    layer: norm.layer,
    category: norm.category,
    retryable: norm.retryable,
    raw_code: norm.rawCode,
    provider_error: norm.providerError,
    error_summary: input.message ?? norm.rawCode,
    tool_name: input.toolName ?? "",
    provider: input.provider,
    model: input.model,
    recovered: input.recovered ?? false,
    run_status: input.runStatus ?? "",
    actor: input.actor,
    user_id: input.userId,
    config_hash: input.configHash,
    definition_slug: input.definitionSlug,
  });

  const enqueue = async (): Promise<void> => {
    if (target.TENANT_DO) {
      const stub = getTenantStub({ TENANT_DO: target.TENANT_DO }, input.tenantId) as {
        enqueueObsRecords?: (envelopes: unknown[]) => Promise<unknown>;
      };
      if (typeof stub?.enqueueObsRecords === "function") {
        await stub.enqueueObsRecords([{ stream: "errors", record }]);
        return;
      }
    }
    if (target.ANALYTICS_ERRORS_PIPELINE) {
      await target.ANALYTICS_ERRORS_PIPELINE.send([record]);
    }
  };

  const task = enqueue().catch(() => {});
  if (waitUntil) waitUntil(task);
}
