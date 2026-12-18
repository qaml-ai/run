import { useAgents } from "@/lib/client/agents";
import { useRead } from "@/lib/client/request";
import { summarizeRuns } from "@/lib/client/runs";
import type { Scope } from "./data";

export type HandedOff = { runs: number; truncated: boolean };

/** Runs a handoff ended, from one summary over the same scope as How runs ended's totals. Null when the API can't
 *  filter by handoff: it has to echo the filter back, so a count of every run is never passed off as handoffs. There is
 *  no daily split: analytics SQL has no handoff column. */
export async function readHandedOff(scope: Scope, signal?: AbortSignal): Promise<HandedOff | null> {
  const summary = await summarizeRuns({ ...scope, handedOff: true, groupBy: "model" }, signal);
  if (summary.scope.filters.handedOff !== true) return null;
  return { runs: summary.totals.runs, truncated: summary.truncated };
}

export const useHandedOff = (scope: Scope) => useRead(readHandedOff, scope);

/** Whether any agent in scope can hand off: undefined while agents load. */
export function useCanHandOff(agent?: string): boolean | undefined {
  const agents = useAgents();
  if (!agents.data) return undefined;
  return agents.data.some(a => (!agent || a.slug === agent) && !!a.config.handoffTools?.length);
}
