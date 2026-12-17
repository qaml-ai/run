import { columns, literal, sql, timeFilter } from "./analytics";
import { api } from "./api";
import { useRead } from "./request";
import type { Bounds, Poll, SqlResult } from "./types";

export const { listAgents, getAgent } = api;
export const useAgents = (options?: Poll) => useRead(listAgents, undefined, options);
export const useAgent = (slug: string, options?: Poll) => useRead(getAgent, slug, options);

export type AgentVersion = { agent: string; hash: string; firstAt: number; lastAt: number; runs: number };
export type AgentVersions = { versions: AgentVersion[]; recordedSince: number | null; complete: boolean };

const pageSize = 1000;
const pageComplete = (page: SqlResult<unknown>) => !page.truncated && !page.cut && !page.coverage.truncated;

// Basin can return UTC timestamps without a zone and with a space instead of T.
function timestamp(value: string | null) {
  if (!value) return null;
  const iso = value.replace(" ", "T");
  const ms = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : iso + "Z");
  return Number.isFinite(ms) ? ms : null;
}

function count(value: number | string) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

type VersionRow = {
  agent: string; config_hash: string; first_at: string; last_at: string; runs: number | string;
};

async function readVersions(agent?: string): Promise<AgentVersions> {
  const filter = agent === undefined ? "" : ` AND ${columns.agent} = ${literal(agent)}`;
  const page = await sql<VersionRow>(`SELECT ${columns.agent} AS agent, config_hash, MIN(ts) AS first_at, MAX(ts) AS last_at, COUNT(*) AS runs
    FROM runs WHERE ${columns.agent} <> '' AND config_hash <> ''${filter}
    GROUP BY 1, 2 ORDER BY 1, 3`, pageSize);
  let complete = pageComplete(page);
  const versions: AgentVersion[] = [];
  for (const row of page.rows) {
    const firstAt = timestamp(row.first_at), lastAt = timestamp(row.last_at), runs = count(row.runs);
    if (firstAt === null || lastAt === null || lastAt < firstAt || runs === null) {
      complete = false;
      continue;
    }
    versions.push({ agent: row.agent, hash: row.config_hash, firstAt, lastAt, runs });
  }
  versions.sort((a, b) => a.agent === b.agent ? b.firstAt - a.firstAt : a.agent < b.agent ? -1 : 1);
  return { versions, recordedSince: timestamp(page.coverage.dataStartAt), complete };
}

// The only query field is the agent. An in-flight read has no expiry and belongs to all its subscribers.
const versionCache = new Map<string | undefined, { result: Promise<AgentVersions>; expiresAt: number }>();

export async function listAgentVersions({ agent }: { agent?: string }, signal?: AbortSignal): Promise<AgentVersions> {
  signal?.throwIfAborted();
  const now = Date.now();
  for (const [key, entry] of versionCache) {
    if (entry.expiresAt <= now) versionCache.delete(key);
  }
  let cached = versionCache.get(agent);
  if (!cached) {
    const entry = { result: readVersions(agent), expiresAt: Infinity };
    versionCache.set(agent, entry);
    entry.result.then(
      () => { entry.expiresAt = Date.now() + 60_000; },
      () => versionCache.delete(agent),
    );
    cached = entry;
  }
  const data = await cached.result;
  signal?.throwIfAborted();
  return data;
}

export const useAgentVersions = (agent?: string, options?: Poll) => useRead(listAgentVersions, { agent }, options);

export function shortHash(hash: string, others: readonly string[]): string {
  for (let length = 4; length < hash.length; length++) {
    const prefix = hash.slice(0, length);
    if (!others.some(other => other !== hash && other.startsWith(prefix))) return prefix;
  }
  return hash;
}

function midnight(day: Date, offset = 0) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset);
}

function* localDays(since: number, until: number) {
  if (since >= until) return;
  for (let day = midnight(new Date(since)); +day < until; day = midnight(day, 1)) yield day;
}

export function localDay(day: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}

/** Up to seven local calendar days, including the day of the last run. */
export function versionWindow({ firstAt, lastAt }: Pick<AgentVersion, "firstAt" | "lastAt">) {
  const since = Math.max(+midnight(new Date(firstAt)), +midnight(new Date(lastAt), -6));
  const until = lastAt + 1;
  return { since, until, days: [...localDays(since, until)].length };
}

export type ActivityDay = { date: string; runs: number; failed: number };
export type Activity = {
  days: ActivityDay[]; runs: number; failed: number; recordedSince: number | null; complete: boolean;
};
export type ActivityQuery = Bounds & { agent?: string; session?: string };

export function midnightSplits(since: number, until: number): string[] {
  const splits = new Set<string>();
  for (const day of localDays(since, until)) splits.add(day.toISOString().slice(11, 16));
  splits.delete("00:00");
  return [...splits].sort();
}

export function activitySql(query: ActivityQuery, splits: readonly string[], offset = 0): string {
  const conditions = splits.map((time, i) => `WHEN SUBSTR(CAST(ts AS VARCHAR), 12, 5) < ${literal(time)} THEN ${i}`);
  const part = splits.length ? `CASE ${conditions.join(" ")} ELSE ${splits.length} END` : "0";
  const filters = [timeFilter(query)];
  if (query.agent !== undefined) filters.push(`${columns.agent} = ${literal(query.agent)}`);
  if (query.session !== undefined) filters.push(`${columns.sessionId} = ${literal(query.session)}`);
  return `SELECT SUBSTR(CAST(ts AS VARCHAR), 1, 10) AS utc_day, ${part} AS part,
    COUNT(*) AS runs, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
    FROM runs WHERE ${filters.join(" AND ")}
    GROUP BY 1, 2 ORDER BY 1, 2 LIMIT ${pageSize} OFFSET ${offset}`;
}

type ActivityRow = { utc_day: string; part: number | string; runs: number | string; failed: number | string };

export function assembleActivity(rows: readonly ActivityRow[], splits: readonly string[], since: number, until: number) {
  const byDate = new Map<string, ActivityDay>();
  for (const day of localDays(since, until)) {
    const date = localDay(day);
    byDate.set(date, { date, runs: 0, failed: 0 });
  }
  const starts = ["00:00", ...splits];
  let runs = 0, failed = 0, complete = true;
  for (const row of rows) {
    // No local midnight falls inside a part, so its start identifies the day of every run in it.
    const part = count(row.part);
    const start = part === null ? undefined : starts[part];
    const day = start && byDate.get(localDay(new Date(`${row.utc_day}T${start}:00Z`)));
    const total = count(row.runs), failures = count(row.failed);
    if (!day || total === null || failures === null || failures > total) {
      complete = false;
      continue;
    }
    day.runs += total;
    day.failed += failures;
    runs += total;
    failed += failures;
  }
  return { days: [...byDate.values()], runs, failed, complete };
}

export async function getActivity(query: ActivityQuery, signal?: AbortSignal): Promise<Activity> {
  const { since, until } = query;
  const splits = midnightSplits(since, until);
  const rows: ActivityRow[] = [];
  let recordedSince: number | null = null;
  for (let offset = 0; ; offset += pageSize) {
    const page = await sql<ActivityRow>(activitySql(query, splits, offset), pageSize, signal);
    recordedSince ??= timestamp(page.coverage.dataStartAt);
    rows.push(...page.rows);
    // The Worker flags full pages with more rows as truncated. Only the last page
    // tells us if anything remains unread. The SQL guard caps OFFSET at 10,000.
    if (page.rows.length < pageSize || offset === 10_000) {
      const activity = assembleActivity(rows, splits, since, until);
      return { ...activity, recordedSince, complete: activity.complete && pageComplete(page) };
    }
  }
}

export const useActivity = (query: ActivityQuery, options?: Poll) => useRead(getActivity, query, options);
