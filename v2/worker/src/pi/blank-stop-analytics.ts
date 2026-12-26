import type { AssistantMessage } from "@earendil-works/pi-ai";
import { recordCamelRunAnalytics, type AnalyticsTarget } from "../analytics.ts";
import { lookupCatalogModel } from "../model-catalog-data.ts";
import { PLATFORM_AZURE_MODELS } from "../model-ids.ts";
import { messageShape, type BlankStopEvidence } from "./empty-stop.ts";

interface Destination {
  analytics?: AnalyticsTarget;
  tenantId: string;
  agentId?: string;
  getActiveRunId?: () => string | null;
  getRunId?: () => string | undefined;
}

export type ClaimDenial = "no_tracker" | "tracker_aborted" | "tracker_settled" | "no_last_entry" | "no_baseline" | "already_claimed";

// Snapshot before billing changes usage or settlement detaches the tracker. Only the outcome may arrive later.
export function blankDecision(target: Destination, model: string, message: AssistantMessage, prior: boolean,
  stream?: { evidence: BlankStopEvidence; attempt: number; retry: boolean }) {
  try {
    const { tenantId, agentId = "", analytics } = target;
    const runId = target.getRunId?.() ?? target.getActiveRunId?.() ?? undefined;
    const knownModel = model.startsWith("azure/") && PLATFORM_AZURE_MODELS.has(model.slice(6)) ||
      lookupCatalogModel(model)?.id === model;
    const base = { event: "blank_stop_decision" as const, tenantId, agentId, runId, model: knownModel ? model : "other" };
    const summary = JSON.stringify({ path: stream ? "stream" : "committed", attempt: stream?.attempt ?? null,
      retry: stream?.retry ?? null, prior, ...messageShape(message), ...stream?.evidence.metadata() });
    // Fixed-width header keeps parts sortable even for two blanks in the same millisecond.
    const id = crypto.randomUUID().slice(0, 12);
    const size = 220;
    const count = Math.ceil(summary.length / size);
    return (errorCode: string) => {
      for (let i = 0; i < count; i++) {
        const header = `${id}:${String(i + 1).padStart(2, "0")}/${String(count).padStart(2, "0")} `;
        const point = { ...base, errorCode, errorSummary: header + summary.slice(i * size, (i + 1) * size) };
        try { recordCamelRunAnalytics(analytics, point); } catch {}
        try { console.log(JSON.stringify(point)); } catch {}
      }
    };
  } catch { return () => {}; }
}
