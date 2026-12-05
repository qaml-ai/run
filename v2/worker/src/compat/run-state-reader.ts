import type { RunStateRead } from "../agent/runs.ts";
import type { RunRecord } from "../types.ts";

/** The part of an AgentDO stub a reader needs. */
export interface RunStateSource {
  getRunState(opts?: { since?: string }): Promise<RunStateRead>;
}

/**
 * Re-reads an agent's run window for an event stream, fetching only the runs changed since its last read
 * (`getRunState({ since })`) and keeping the rest from that read. The answer is the full window, as
 * `getRunState()` gives it. An AgentDO on code from before versions answers in full (no `version`), and this reads in
 * full until one does; a delta that names a run this reader does not hold is read again in full.
 */
export function runStateReader(source: RunStateSource): () => Promise<RunStateRead> {
  let version: string | undefined;
  let held = new Map<string, RunRecord>();
  const full = async (): Promise<RunStateRead> => {
    const res = await source.getRunState();
    held = new Map(res.runs.map((r) => [r.id, r]));
    version = typeof res.version === "string" ? res.version : undefined;
    return res;
  };
  return async () => {
    if (version === undefined) return full();
    const res = await source.getRunState({ since: version });
    if (typeof res.version !== "string" || !Array.isArray(res.ids)) {
      // Older code, or a new object (another generation), answered in full.
      held = new Map(res.runs.map((r) => [r.id, r]));
      version = typeof res.version === "string" ? res.version : undefined;
      return res;
    }
    for (const r of res.runs) held.set(r.id, r);
    const runs: RunRecord[] = [];
    for (const id of res.ids) {
      const r = held.get(id);
      if (!r) return full();
      runs.push(r);
    }
    held = new Map(runs.map((r) => [r.id, r]));
    version = res.version;
    return { cursor: res.cursor, activeRunId: res.activeRunId, runs, version: res.version };
  };
}
