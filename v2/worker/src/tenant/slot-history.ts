import { apiError } from "../lib/error-codes.ts";
import { queryTimestamp } from "../lib/query-time.ts";
import { isAgentId, UNASSIGNED } from "../v3/model.ts";
import { requireProfile } from "./accounts.ts";
import type { Tenant } from "./context.ts";
import { SLOT_RETENTION_MS } from "./slot-ledger.ts";
import { findAgent } from "./v3.ts";

// One day at five-minute resolution. Page whole series to stay within the
// hosted MCP result envelope (100,000 characters, ~280 per bucket).
const MAX_BUCKETS = 288;
export type SlotHistoryQuery = Partial<Record<"since" | "until" | "bucketMs" | "groupBy" | "agent" | "cursor", string>>;
type Range = { since: number; untilExclusive: number; bucketMs: number };
type Interval = { start: number; end: number; session: string; agent: string | null; reason: "concurrency" | "rate_limit" | null };
type Delta = { running: number; concurrency: number; rate_limit: number; limit?: number };

function invalid(name: string): never {
  throw apiError("invalid_request", "Invalid slot history " + name);
}

function range(q: SlotHistoryQuery, now: number) {
  const until = q.until === undefined ? now : queryTimestamp(q.until, now) ?? invalid("until");
  const untilExclusive = until + 1;
  // Relative bounds count back from the same exclusive end of the current
  // millisecond. Absolute timestamps are independent of the query clock.
  const since = q.since === undefined ? Math.max(0, untilExclusive - 86_400_000) : queryTimestamp(q.since, now + 1) ?? invalid("since");
  if (since < 0 || since > until) invalid("range");
  const bucketMs = Number(q.bucketMs ?? 3_600_000);
  if (!Number.isSafeInteger(bucketMs) || bucketMs < 1 || (q.bucketMs !== undefined && !/^\d+$/.test(q.bucketMs))) invalid("bucketMs");
  if (Math.ceil((untilExclusive - since) / bucketMs) > MAX_BUCKETS) invalid(`range (maximum ${MAX_BUCKETS} buckets)`);
  return { since, untilExclusive, bucketMs };
}

// Read an interval even when its opening edge predates the retention floor.
// Uncollected expirations end at their deadline, just like the live /limits read.
const intervals = `
  SELECT start,end,session,agent,reason FROM slot_history WHERE end>=?1 AND start<?2
  UNION ALL
  SELECT acquired_at,expires_at,agent_id,v3_agent_id,NULL FROM active_leases
    LEFT JOIN agents_index ON id=agent_id WHERE expires_at>=?1 AND acquired_at<?2
  UNION ALL
  SELECT enqueued_at,expires_at,agent_id,v3_agent_id,coalesce(reason,'concurrency') FROM admission_queue
    LEFT JOIN agents_index ON id=agent_id WHERE state='queued' AND expires_at>=?1 AND enqueued_at<?2`;

function edge(changes: Map<number, Delta>, at: number) {
  let d = changes.get(at);
  if (!d) changes.set(at, d = { running: 0, concurrency: 0, rate_limit: 0 });
  return d;
}

// Input is ordered by start. Union overlapping leases of one session before
// adding them to the series. A queue entry always represents one waiting run.
function slotBuckets(
  { since, untilExclusive, bucketMs }: Range, from: number, agentId: string | null,
  intervals: Iterable<Interval>, initialLimit: number, limits: Map<number, number>,
) {
  const changes = new Map<number, Delta>();
  const busyUntil = new Map<string, number>();
  for (const row of intervals) {
    const { session, end, reason } = row;
    const start = reason ? row.start : Math.max(row.start, busyUntil.get(session) ?? 0);
    if (end <= start) continue;
    if (!reason) busyUntil.set(session, end);
    const key = reason ?? "running";
    edge(changes, start < from ? -1 : start)[key]++;
    if (end < untilExclusive) edge(changes, end)[key]--;
  }
  for (const [at, limit] of limits) edge(changes, at).limit = limit;
  const times = [...changes.keys()].sort((a, b) => a - b);
  const buckets = [];
  let running = 0, concurrency = 0, rate = 0, limit = initialLimit, i = 0;
  for (let start = from; start < untilExclusive;) {
    const end = Math.min(untilExclusive, start + bucketMs - (start - since) % bucketMs);
    let transitions = 0, atLimitMs = 0, best = -1;
    let peak;
    // Apply all edges at the same millisecond together. In particular a FIFO
    // handoff cannot show a single run both waiting and occupying a slot.
    for (let at = start; at < end;) {
      while (i < times.length && times[i] <= at) {
        const ts = times[i++];
        const d = changes.get(ts)!;
        if (ts >= start && (d.running || d.concurrency || d.rate_limit || (d.limit !== undefined && d.limit !== limit))) transitions++;
        running += d.running;
        concurrency += d.concurrency;
        rate += d.rate_limit;
        limit = d.limit ?? limit;
      }
      const queued = concurrency + rate;
      if (running + queued > best) {
        best = running + queued;
        peak = { peakAt: at, running, queued, queuedByCause: { concurrency, rate_limit: rate }, limit: limit > 0 ? limit : null };
      }
      const next = Math.min(times[i] ?? end, end);
      if (limit > 0 && running >= limit) atLimitMs += next - at;
      at = next;
    }
    buckets.push({ start, end, agentId, ...peak, limitScope: "tenant", atLimitMs, transitions });
    start = end;
  }
  return buckets;
}

export function slotHistory(t: Tenant, q: SlotHistoryQuery) {
  const profile = requireProfile(t);
  const sql = t.ctx.storage.sql;
  const now = Date.now();
  const { since, untilExclusive, bucketMs } = range(q, now);
  const { agent, cursor, groupBy = agent === undefined ? "tenant" : "agent" } = q;
  if (groupBy !== "tenant" && groupBy !== "agent") invalid("groupBy");
  if (agent !== undefined && groupBy !== "agent") invalid("groupBy");
  if (agent !== undefined && !agent.trim()) invalid("definition"); // Projected to "agent" on the v3 wire.
  if (cursor !== undefined && (groupBy !== "agent" || agent !== undefined || !isAgentId(cursor))) invalid("cursor");
  const owner = agent === undefined || agent === UNASSIGNED ? null :
    isAgentId(agent) ? agent : findAgent(t, agent)?.v3_id;
  if (owner === undefined) throw apiError("definition_not_found", "Definition not found");
  const missingThrough = sql.exec<{ v: string }>("SELECT v FROM tenant_kv WHERE k='slot_history_since'").one();
  const availableSince = Math.max(profile.createdAt, Number(missingThrough.v) + 1, now - SLOT_RETENTION_MS);
  const from = Math.max(since, availableSince), to = Math.min(untilExclusive, now + 1);
  const scope = { tenantId: profile.id, filters: { agent }, groupBy, bucketMs, timeRange: { since, untilExclusive } };
  const coverage = { source: "slot_history", sampled: false, availableSince, untilExclusive: now + 1,
    truncated: from > since || to < untilExclusive };
  const buckets: ReturnType<typeof slotBuckets> = [];
  let nextCursor: string | null = null;
  if (from >= to) return { scope, coverage, buckets, nextCursor };

  let owners = [owner];
  const grouped = groupBy === "agent" && agent === undefined;
  if (grouped) {
    const size = Math.floor(MAX_BUCKETS / Math.ceil((untilExclusive - since) / bucketMs));
    owners = sql.exec<{ agent: string | null }>(`SELECT DISTINCT agent FROM (${intervals})
      WHERE end>?1 AND end>start AND (agent IS NULL OR agent>?3)
      ORDER BY agent NULLS LAST LIMIT ?4`, from, to, cursor ?? "", size + 1).toArray().map(row => row.agent);
    if (!owners.length) return { scope, coverage, buckets, nextCursor };
    if (owners.length > size) {
      owners.pop();
      nextCursor = owners.at(-1)!;
      coverage.truncated = true;
    }
  }

  // Each cap change stores the previous value. Rewind from the current profile
  // through later edits, even for a query that ends before those edits.
  let limit = profile.concurrencyLimit;
  const limits = new Map<number, number>();
  for (const row of sql.exec<{ end: number; previous_limit: number }>(
    "SELECT end,previous_limit FROM slot_history WHERE previous_limit IS NOT NULL AND end>=? ORDER BY end DESC,id DESC", from,
  )) {
    if (row.end < to && !limits.has(row.end)) limits.set(row.end, limit);
    limit = row.previous_limit;
  }

  // Filter before sorting and crossing the SQLite cursor. A narrow read should
  // only have to materialize the requested agent(s), including the null group.
  const series = new Map(owners.map(id => [id, [] as Interval[]]));
  const args: (number | string | null)[] = [from, to];
  let filter = "";
  if (grouped) {
    filter = "WHERE coalesce(agent,'') IN (SELECT value FROM json_each(?3))";
    args.push(JSON.stringify(owners.map(id => id ?? "")));
  } else if (agent !== undefined) {
    filter = "WHERE agent IS ?3";
    args.push(owner);
  }
  for (const row of sql.exec<Interval>(`SELECT * FROM (${intervals}) ${filter} ORDER BY start`, ...args)) {
    series.get(grouped ? row.agent : owner)!.push(row);
  }
  for (const [id, rows] of series) {
    buckets.push(...slotBuckets({ since, untilExclusive: to, bucketMs }, from, id, rows, limit, limits));
  }
  return { scope, coverage, buckets, nextCursor };
}
