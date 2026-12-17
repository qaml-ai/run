import type { Bounds } from "./client/types";

export type ConfigChange = { at: number; day: string; agent: string; fromHash: string; toHash: string };
export type ConfigChangesQuery = Bounds & { agent?: string };

/** PR 5 (Agents) will find changes to agent configurations in this window. */
export function useConfigChanges({ since, until, agent }: ConfigChangesQuery): { data: ConfigChange[] | undefined } {
  return { data: [] };
}
