import type { RecordedRun, Run, RunStatus } from "@/lib/client/types";

export type ListRun = {
  id: string; sessionId: string; sessionKey?: string; agent: string; personId: string; actor: string;
  status: RunStatus; startedAt: number; endedAt?: number | null; durationMs: number | null; costUsd: number;
  failedTools: string[]; errorCategory: string | null; errorCode: string | null; errorSummary: string | null;
  /** The first customer message, null when the run has none, undefined when the source doesn't say. */
  title?: string | null;
  /** A handoff tool ended the run. Undefined means unknown: never shown as either. */
  handedOff?: boolean;
};

function common(run: Run | RecordedRun) {
  const { id, sessionId, agent, personId, actor, status, startedAt, endedAt, durationMs, costUsd, errorCode, failedTools } = run;
  return { id, sessionId, agent, personId, actor, status, startedAt, endedAt, durationMs, costUsd, errorCode, failedTools };
}

export function fromRun(run: Run): ListRun {
  return {
    ...common(run), sessionKey: run.sessionKey, errorCategory: run.error?.category ?? null, errorSummary: null,
    title: run.title, handedOff: run.handedOff,
  };
}

export function fromRecordedRun(run: RecordedRun): ListRun {
  return { ...common(run), errorCategory: run.errorCategory, errorSummary: run.errorSummary, handedOff: run.handedOff };
}

export function byLocalDay(runs: ListRun[]): { day: string; runs: ListRun[] }[] {
  const groups = new Map<string, ListRun[]>();
  for (const run of runs) {
    const date = new Date(run.endedAt ?? run.startedAt);
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = `${date.getFullYear()}-${month}-${String(date.getDate()).padStart(2, "0")}`;
    const group = groups.get(day);
    if (group) group.push(run);
    else groups.set(day, [run]);
  }
  return [...groups.keys()].sort().reverse().map(day => ({ day, runs: groups.get(day)! }));
}

const toolVerb: Record<string, string> = {
  timeout: "timed out", tool_denied: "was denied", tool_execution: "failed", mcp_error: "failed", browser_error: "failed",
};
// Category keys can come straight from a drawer URL.
export const categoryWords: Record<string, string> = Object.assign(Object.create(null), {
  auth: "Couldn't authenticate",
  rate_limit: "Rate limited",
  quota_or_budget: "Hit a spend limit",
  validation: "The request wasn't valid",
  not_found: "Something it needed wasn't found",
  conflict: "Conflicted with another change",
  timeout: "Timed out",
  context_length: "Too long for the model's context",
  content_filter: "Blocked by a content filter",
  reasoning_required: "The model needed reasoning turned on",
  runaway_output: "Hit the output limit",
  output_limit: "Hit the output limit",
  model_unavailable: "The model was unavailable",
  provider_error: "The model provider returned an error",
  tool_execution: "A tool failed",
  tool_denied: "A tool call was denied",
  sandbox_or_vm: "The sandbox failed",
  mcp_error: "An MCP server failed",
  browser_error: "The browser failed",
  admission_queue: "Waited for a free slot",
  concurrency_limit: "At your limit of sessions at the same time",
  crash_or_recovery: "Interrupted",
  cancelled: "Stopped",
  delivery_failed: "The reply wasn't delivered",
  upstream_unavailable: "A service it needed was unavailable",
  internal: "A camelRun error",
  unknown: "Failed",
});

/** v3 keeps the first 120 characters of a run's first message. A title that long may have been cut, so it says so. */
export function runTitle(title: string | null | undefined): string | undefined {
  if (!title) return undefined;
  return [...title].length >= 120 ? title.trimEnd() + "…" : title;
}

/** Only a completed run can be handed off, and only when the API says so. */
export const isHandedOff = (run: { status: RunStatus; handedOff?: boolean }) => run.status === "completed" && run.handedOff === true;

export function runReason(run: ListRun): string | undefined {
  const tool = run.failedTools[0];
  // One wording everywhere a run is shown: lists, the run's own header and the person's runs.
  if (isHandedOff(run)) return tool ? `${tool} failed before the handoff` : undefined;
  if (run.status === "completed" && tool) return `${tool} failed along the way`;
  if (run.status !== "failed") return;
  const category = run.errorCategory ?? "";
  if (tool) return `${tool} ${toolVerb[category] ?? "failed"}`;
  // Plain words only: a raw error code never stands in for a reason.
  return categoryWords[category] || run.errorSummary || undefined;
}

export function formatTook(ms: number | null): string {
  if (ms === null) return "–";
  // Whole seconds in lists and headers, like mock F ("4s", "66s"); only a sub-second run gets a decimal.
  return ms < 1_000 ? `${Math.max(0.1, Math.round(ms / 100) / 10)}s` : `${Math.round(ms / 1000)}s`;
}

export function formatStepTook(ms: number): string {
  if (ms < 60_000) return `${(Math.round(ms / 100) / 10).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
