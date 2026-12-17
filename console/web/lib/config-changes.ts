import { useMemo } from "react";
import { localDay, useAgentVersions, type AgentVersion } from "./client/agents";
import { isAnalyticsUnavailable, type ApiError } from "./client/request";
import type { Bounds } from "./client/types";
import { openDrawer } from "./drawers";

export type ConfigChange = { at: number; day: string; agent: string; fromHash: string; toHash: string };
export type ConfigChangesQuery = Bounds & { agent?: string };

export function configChanges(versions: AgentVersion[], { since, until, agent }: ConfigChangesQuery): ConfigChange[] {
  const previous = new Map<string, string>();
  const changes: ConfigChange[] = [];
  // Keep each agent's predecessor even when it first appeared before the window.
  for (const version of versions.toSorted((a, b) => a.firstAt - b.firstAt)) {
    if (agent !== undefined && version.agent !== agent) continue;
    const { firstAt: at, agent: slug, hash: toHash } = version;
    const fromHash = previous.get(slug);
    if (fromHash !== undefined && since <= at && at < until) {
      changes.push({ at, day: localDay(new Date(at)), agent: slug, fromHash, toHash });
    }
    previous.set(slug, toHash);
  }
  return changes;
}

export function useConfigChanges({ since, until, agent }: ConfigChangesQuery): {
  data: ConfigChange[] | undefined; loading: boolean; error?: ApiError;
} {
  const { data, loading, error } = useAgentVersions(agent);
  const changes = useMemo(() => {
    if (error && isAnalyticsUnavailable(error)) return [];
    return data && configChanges(data.versions, { since, until, agent });
  }, [data, error, since, until, agent]);
  return { data: changes, loading, error };
}

type ChangeTarget = Pick<ConfigChange, "agent" | "toHash">;
export const changeKey = ({ agent, toHash }: ChangeTarget) => `${agent}:${toHash}`;

export function parseChangeKey(value: string): { agent: string; hash: string } | undefined {
  const separator = value.lastIndexOf(":");
  if (separator < 1) return;
  const agent = value.slice(0, separator), hash = value.slice(separator + 1);
  if (/^[A-Za-z0-9_.-]+$/.test(agent) && /^[a-f0-9]+$/.test(hash)) return { agent, hash };
}

export function openConfigChange(change: ChangeTarget): void {
  openDrawer("change", changeKey(change));
}
