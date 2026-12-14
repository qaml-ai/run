import type { BillingUsageEvent } from "../pi/extensions.ts";
import { byokUsageCost, calculateAgentTimeCostUsd } from "../pi/models.ts";
import type { RunRecord, RunResponseUsage, RunResponseTotals } from "../types.ts";

const usd = (n: number) => Number(n.toFixed(8));
type Receipt = Omit<RunResponseUsage, "index">;

// V2-L39: the billing hook also sees failed generations and compaction summaries missing from history.
export function recordRunResponses(
  sql: SqlStorage, runId: string, event: BillingUsageEvent, byok: boolean,
  costUsd: number, costSource: Receipt["costSource"], trace = false,
): void {
  const attempts = event.attempts ?? [event];
  for (const [index, ev] of attempts.entries()) {
    // Retries are billed together. Attribute the first attempt at its own rate and the
    // remainder to the retry, preserving the run's rounding and any combined pricing tier.
    const price = ev === event ? { costUsd, costSource }
      : byok ? byokUsageCost(`${ev.provider}/${ev.model}`, ev) : ev;
    const receipt: Receipt = {
      kind: ev.kind ?? "response", provider: ev.provider, model: ev.model, byok,
      ...(ev.responseId && ev.responseId.length <= 256 ? { responseId: ev.responseId } : {}),
      inputTokens: ev.inputTokens,
      cachedInputTokens: ev.cacheReadTokens,
      cacheWriteTokens: ev.cacheWriteTokens ?? 0,
      uncachedInputTokens: ev.inputTokens - ev.cacheReadTokens - (ev.cacheWriteTokens ?? 0),
      outputTokens: ev.outputTokens,
      reasoningTokens: ev.reasoningTokens ?? 0,
      costUsd: ev === attempts.at(-1) ? costUsd : price.costUsd,
      costSource: price.costSource,
      // These charges settle independently in TenantDO and never enter run.usage.costUsd.
      ...(!byok && (ev.costPending || ev.costUnknown) ? { costPending: true } : {}),
    };
    // Private timing for the OTLP reader. The public receipt and its total are unchanged.
    const timing = trace ? JSON.stringify({
      started: ev.startedAt, ended: ev.endedAt ?? Date.now(), stopReason: ev.stopReason,
      attempt: event.attempts && index + 1, reasoningRetried: event.reasoningRetried,
      hasReasoning: ev.reasoningTokens !== undefined,
    }) : null;
    sql.exec("INSERT INTO run_responses (run_id, usage_json, trace_json) VALUES (?1, ?2, ?3)", runId, JSON.stringify(receipt), timing);
    costUsd = usd(costUsd - receipt.costUsd);
  }
}

export function readRunResponses(sql: SqlStorage, { id, usage }: RunRecord, offset: number) {
  const responses: RunResponseUsage[] = [];
  const totals: RunResponseTotals = {
    inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, uncachedInputTokens: 0,
    outputTokens: 0, reasoningTokens: 0, modelTokensCostUsd: 0,
    vmUsd: usage.vmUsd ?? 0, agentTimeUsd: calculateAgentTimeCostUsd(usage.agentMs ?? 0),
    toolCostUsd: usd((usage.webSearchUsd ?? 0) + (usage.browserUsd ?? 0)),
    costUsd: 0, reconciles: false,
  };
  // Stream the whole run for independent totals, retaining just the requested page.
  let index = 0;
  for (const row of sql.exec<{ usage_json: string }>(
    "SELECT usage_json FROM run_responses WHERE run_id = ?1 ORDER BY rowid", id,
  )) {
    const r = JSON.parse(row.usage_json) as Receipt;
    totals.inputTokens += r.inputTokens;
    totals.cachedInputTokens += r.cachedInputTokens;
    totals.cacheWriteTokens += r.cacheWriteTokens;
    totals.uncachedInputTokens += r.uncachedInputTokens;
    totals.outputTokens += r.outputTokens;
    totals.reasoningTokens += r.reasoningTokens;
    totals.modelTokensCostUsd = usd(totals.modelTokensCostUsd + r.costUsd);
    if (r.costPending) totals.costPending = true;
    if (index >= offset && responses.length < 50) responses.push({ index, ...r });
    index++;
  }
  totals.costUsd = usd(totals.modelTokensCostUsd + totals.vmUsd + totals.agentTimeUsd + totals.toolCostUsd);
  totals.reconciles = totals.costUsd === usage.costUsd && totals.inputTokens === usage.inputTokens &&
    totals.outputTokens === usage.outputTokens && totals.cachedInputTokens === (usage.cacheReadTokens ?? 0) &&
    totals.cacheWriteTokens === (usage.cacheWriteTokens ?? 0);
  const next = offset + responses.length;
  return { responses, totals, ...(next < index ? { nextResponseOffset: next } : {}) };
}
