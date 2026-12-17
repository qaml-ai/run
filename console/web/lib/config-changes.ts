import { useMemo } from "react";
import { localDay, useAgentVersions, versionWindow, type AgentVersion } from "./client/agents";
import { isAnalyticsUnavailable, useRead, type ApiError } from "./client/request";
import { listRuns, summarizeRuns } from "./client/runs";
import type { Bounds, SummaryEntry } from "./client/types";
import { openDrawer } from "./drawers";
import { formatCount, formatPercent } from "./time-words";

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

export type Moved = "up" | "down" | "same";
type Tally = { failed: number; runs: number };

/**
 * Whether a failure rate really moved: a two-proportion test at 95%, so noise reads "about the same".
 * Undefined while either side has too few runs to tell.
 */
export function compareRates(before: Tally, after: Tally): Moved | undefined {
  if (before.runs < 30 || after.runs < 30) return undefined;
  const p0 = before.failed / before.runs, p1 = after.failed / after.runs;
  const pooled = (before.failed + after.failed) / (before.runs + after.runs);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / before.runs + 1 / after.runs));
  if (!se) return p1 === p0 ? "same" : p1 > p0 ? "up" : "down";
  const z = (p1 - p0) / se;
  return Math.abs(z) < 1.96 ? "same" : z > 0 ? "up" : "down";
}

/** A typical value (reply time, spend a run) moved when it changed by a tenth or more. */
export function compareValues(before: number | null | undefined, after: number | null | undefined): Moved | undefined {
  if (before == null || after == null || before <= 0) return undefined;
  const change = (after - before) / before;
  return Math.abs(change) < 0.1 ? "same" : change > 0 ? "up" : "down";
}

// ---- Comparing a version with the one before it, the same way on the agent page and in Compare runs.

const ERROR_WORDS: Record<string, [one: string, many: string]> = {
  tool_timeout: ["Tool timed out", "tool timeouts"],
  tool_error: ["Tool error", "tool errors"],
  model_error: ["Model error", "model errors"],
  "": ["No error code", "failures without a code"],
};
/** An error code in words: the row label ("Tool timed out") and the plural for a sentence ("tool timeouts"). */
export function errorWords(code: string): { label: string; plural: string } {
  const known = ERROR_WORDS[code];
  if (known) return { label: known[0], plural: known[1] };
  const words = code.replace(/[_-]+/g, " ").trim();
  return { label: words.charAt(0).toUpperCase() + words.slice(1), plural: words };
}

export type VersionSide = { version: AgentVersion; window: Bounds; days: number };
/** Each version's last 7 days live, the windows the Versions table shows, so every figure agrees. */
export function versionSide(version: AgentVersion): VersionSide {
  const { since, until, days } = versionWindow(version);
  return { version, window: { since, until }, days };
}

type SideRead = { totals: SummaryEntry; errors: SummaryEntry[] };
export type ChangeDetail = {
  after: SideRead; before?: SideRead;
  /** The error that moved most, per day, and the tool most of its newest failures name (half or more of them). */
  driver?: { code: string; before: number; after: number; tool?: string };
};

async function readSide(agent: string, side: VersionSide, signal?: AbortSignal): Promise<SideRead> {
  const query = { agent, configHash: side.version.hash, ...side.window };
  const [totals, errors] = await Promise.all([
    summarizeRuns({ ...query, groupBy: "model", limit: 1 }, signal),
    summarizeRuns({ ...query, status: "failed", groupBy: "errorCode", limit: 8 }, signal),
  ]);
  return { totals: totals.totals, errors: errors.groups };
}

async function readChange({ agent, after, before }: { agent: string; after: VersionSide; before?: VersionSide }, signal?: AbortSignal): Promise<ChangeDetail> {
  const [a, b] = await Promise.all([readSide(agent, after, signal), before && readSide(agent, before, signal)]);
  if (!b) return { after: a };
  const perDay = (read: SideRead, days: number, code: string) => (read.errors.find(e => e.key === code)?.runs ?? 0) / days;
  const codes = [...new Set([...a.errors, ...b.errors].map(e => e.key))];
  const moves = codes.map(code => ({ code, before: perDay(b, before!.days, code), after: perDay(a, after.days, code) }))
    .sort((x, y) => Math.abs(y.after - y.before) - Math.abs(x.after - x.before));
  const top = moves[0];
  if (!top || top.after === top.before) return { after: a, before: b };
  // Name the tool when most of this error's newest failures share one (from up to 100 of them).
  const side = top.after > top.before ? after : before!;
  const runs = await listRuns({ agent, configHash: side.version.hash, ...side.window, status: "failed", errorCode: top.code, limit: 100 }, signal);
  const counts = new Map<string, number>();
  for (const run of runs.runs) for (const tool of new Set(run.failedTools)) counts.set(tool, (counts.get(tool) ?? 0) + 1);
  const [tool, n] = [...counts].sort((x, y) => y[1] - x[1])[0] ?? [];
  return { after: a, before: b, driver: { ...top, tool: tool && n! * 2 >= runs.runs.length ? tool : undefined } };
}

export function useChangeDetail(agent: string, next?: AgentVersion, previous?: AgentVersion) {
  const query = next ? { agent, after: versionSide(next), before: previous && versionSide(previous) } : undefined;
  return useRead(readChange, query!, undefined, !!query);
}

const pct = (n: number) => formatPercent(n, 1);
/** A count a day: one decimal under ten ("5.7"), whole numbers above ("921"). The table and drawer share it. */
export const perDayText = (n: number) => (n < 10 ? n.toFixed(1).replace(/\.0$/, "") : formatCount(Math.round(n)));

/**
 * One plain sentence on the failure rate, then what drove it: the same words on the agent page and in Compare runs.
 * "The failure rate went up from 1.9% to 3.4%. Most of the rise is tool timeouts in create_refund (2.3 → 25 a day)."
 */
export function describeChange(detail: ChangeDetail | undefined) {
  const after = detail?.after.totals, before = detail?.before?.totals;
  if (!after || !before) return undefined;
  if (!before.runs || !after.runs) return undefined;
  const moved = compareRates(before, after);
  const r0 = pct(before.failed / before.runs), r1 = pct(after.failed / after.runs);
  const rate = moved === undefined ? `too few runs to compare yet (${formatCount(before.runs)} before, ${formatCount(after.runs)} after)`
    : moved === "same" ? `no clear change in the failure rate (${r0} → ${r1})`
      : `the failure rate went ${moved} from ${r0} to ${r1}`;
  const d = detail?.driver;
  const rising = d && d.after > d.before;
  const driver = d && moved && moved !== "same" && (moved === "up") === rising
    ? `${moved === "up" ? "Most of the rise is" : "Most of the drop is"} ${errorWords(d.code).plural}${d.tool ? ` in ${d.tool}` : ""} (${perDayText(d.before)} → ${perDayText(d.after)} a day).`
    : undefined;
  const reply = compareValues(before.durationMs.p50, after.durationMs.p50);
  const spend = compareValues(before.costUsd / before.runs, after.costUsd / after.runs);
  const steady = [reply === "same" ? "reply time" : "", spend === "same" ? "spend a run" : ""].filter(Boolean);
  return { moved, rate, driver, steady: steady.length ? `${steady.join(" and ")} ${steady.length > 1 ? "are" : "is"} about the same` : undefined };
}

/** An agent's page. Route ids are decoded once, so encode once; a slug that looks like a session id is marked. */
export const agentPath = (slug: string) => `agents/${encodeURIComponent(slug)}${slug.startsWith("agt_") ? "?definition=1" : ""}`;
