import type { Bounds, Layer, RecordedRunsQuery, RunFilters, RunStatus } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";

export type RunsFilter = Partial<Bounds> & {
  agent?: string; session?: string; personId?: string; actor?: string; status?: RunStatus[]; model?: string;
  tool?: string; errorCode?: string; errorLayer?: Layer; errorCategory?: string; configHash?: string;
  goal?: string; goalHit?: boolean; personFirstSeenSince?: number; personFirstSeenUntil?: number;
  /** Home figures select terminal rows by their end time, including for call charges. */
  ended?: boolean;
  /** Runs a handoff tool ended (`true`) or runs it didn't (`false`). */
  handedOff?: boolean;
  /** Warehouse-backed: runs with an error in this issue, or runs that called this tool (any outcome). */
  issue?: string; calledTool?: string;
};

const keys = [
  "since", "until", "agent", "session", "personId", "actor", "status", "model", "tool", "errorCode",
  "errorLayer", "errorCategory", "configHash", "goal", "goalHit", "personFirstSeenSince", "personFirstSeenUntil",
  "handedOff", "ended", "issue", "calledTool",
] as const;
const statuses: RunStatus[] = ["queued", "running", "input_required", "completed", "failed", "cancelled"];
const layers: Layer[] = ["api", "admission", "model", "tool", "harness", "delivery"];

function parseTime(raw: string) {
  if (/^-?\d+$/.test(raw)) return new Date(Number(raw)).getTime();
  if (!/^\d{4}-\d\d-\d\d(?:T|$)/.test(raw)) return NaN;
  // Date.parse rolls dates like February 30 into the next month.
  const day = raw.slice(0, 10);
  const date = new Date(day);
  return Number.isFinite(+date) && date.toISOString().startsWith(day) ? Date.parse(raw) : NaN;
}

export function runsDrawerValue(filter: RunsFilter): string {
  const params = new URLSearchParams();
  for (const key of keys) {
    const value = filter[key];
    if (value !== undefined) params.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  return params.toString();
}

export function parseRunsFilter(value: string): RunsFilter {
  const params = new URLSearchParams(value);
  const filter: RunsFilter = {};
  for (const key of keys) {
    if (key === "status") {
      // "stopped" is what the console calls a cancelled run, so links may use either word.
      const list = params.getAll(key).flatMap(s => s.split(",")).map(s => s.trim()).map(s => s === "stopped" ? "cancelled" : s)
        .filter((s): s is RunStatus => statuses.some(status => status === s));
      if (list.length) filter.status = [...new Set(list)];
      continue;
    }
    const raw = params.get(key);
    if (!raw?.trim()) continue;
    if (key === "since" || key === "until" || key === "personFirstSeenSince" || key === "personFirstSeenUntil") {
      const ms = parseTime(raw);
      if (Number.isFinite(ms)) filter[key] = ms;
    } else if (key === "goalHit" || key === "handedOff" || key === "ended") {
      if (raw === "true" || raw === "false") filter[key] = raw === "true";
    } else if (key === "errorLayer") {
      const layer = layers.find(layer => layer === raw);
      if (layer) filter.errorLayer = layer;
    } else {
      filter[key] = raw;
    }
  }
  // Issue links always name error or queue events.
  if (filter.issue) delete filter.ended;
  return filter;
}

export function isRecorded(filter: RunsFilter): boolean {
  return filter.issue !== undefined || (!filter.ended && filter.calledTool !== undefined);
}

export function indexQuery({ issue, calledTool, ended, ...query }: RunsFilter & Bounds): RunFilters {
  return query;
}

export function recordedQuery(filter: RunsFilter & Bounds): Omit<RecordedRunsQuery, "limit" | "offset"> {
  const { since, until, agent, session, personId, issue, calledTool, status } = filter;
  return {
    since, until, agent, session, personId, issue, calledTool,
    status: status?.filter(s => s === "completed" || s === "failed" || s === "cancelled"),
  };
}

export function openEndedRuns(filter: RunsFilter) {
  openRuns({ ...filter, ended: true });
}

export function openRuns(filter: RunsFilter) {
  openDrawer("runs", runsDrawerValue(filter));
}
