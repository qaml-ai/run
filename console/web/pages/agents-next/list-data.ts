import { columns, literal, sql, timeFilter } from "@/lib/client/analytics";
import { summarizeRuns } from "@/lib/client/runs";
import type { Agent, RunsSummary } from "@/lib/client/types";
import { compareRates } from "@/lib/config-changes";
import { incomplete, parseCount, requireComplete } from "../home/usage/queries";

export type AgentStats = { slug: string; summary?: RunsSummary; previous?: RunsSummary; failed?: true };

export async function readAgentStats(
  q: { slugs: string[]; since: number; until: number; prevSince: number; prevUntil: number }, signal?: AbortSignal,
): Promise<AgentStats[]> {
  // Only four summaries are in flight at once, across both periods. Feed the queue incrementally so a large
  // list never queues hundreds of requests ahead of other cards.
  const jobs = q.slugs.flatMap((slug, i) => [[i, slug, true], [i, slug, false]] as const);
  const pending = jobs.values();
  const reads: PromiseSettledResult<RunsSummary>[][] = q.slugs.map(() => []);
  async function worker() {
    for (const [i, slug, isCurrent] of pending) {
      signal?.throwIfAborted();
      const [since, until] = isCurrent ? [q.since, q.until] : [q.prevSince, q.prevUntil];
      const [result] = await Promise.allSettled([
        summarizeRuns({ agent: slug, since, until, groupBy: "session", limit: 1 }, signal),
      ]);
      signal?.throwIfAborted();
      reads[i][isCurrent ? 0 : 1] = result;
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return q.slugs.map((slug, i): AgentStats => {
    const [current, previous] = reads[i];
    if (current.status === "rejected") return { slug, failed: true };
    return { slug, summary: current.value, previous: previous.status === "fulfilled" ? previous.value : undefined };
  });
}

export function failedChange(stats: AgentStats): { moved: "up" | "down"; previousRate: number } | undefined {
  const { summary, previous } = stats;
  if (!summary || !previous || summary.truncated || previous.truncated) return;
  const moved = compareRates(previous.totals, summary.totals);
  if (moved === "up" || moved === "down") return { moved, previousRate: previous.totals.failed / previous.totals.runs };
}

const generatedSlug = /^untitled-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUntitledAgent(agent: Agent): boolean {
  return generatedSlug.test(agent.slug) && (agent.name == null || agent.name === "Untitled agent");
}

/** What the list calls an agent: its slug, except a renamed untitled agent, whose generated slug means nothing. */
export function agentLabel(agent: Agent): string {
  return generatedSlug.test(agent.slug) && agent.name ? agent.name : agent.slug;
}

export type UntitledStats = { sessions: number; runs: number; failed: number; spendUsd: number };

function spendUsd(value: unknown): number {
  if (value === null) return 0; // SUM over no runs
  const n = typeof value === "string" && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Error("Invalid analytics spend");
  return n;
}

export async function readUntitledStats(
  q: { since: number; until: number; exclude: string[] }, signal?: AbortSignal,
): Promise<UntitledStats> {
  const exclude = q.exclude.length ? ` AND ${columns.agent} NOT IN (${q.exclude.map(literal).join(", ")})` : "";
  const page = await sql<Record<string, unknown>>(`SELECT COUNT(DISTINCT ${columns.sessionId}) AS sessions,
    COUNT(*) AS runs, COUNT(CASE WHEN status = 'failed' THEN 1 END) AS failed, SUM(cost_usd) AS spend
    FROM runs WHERE ${timeFilter(q)} AND ${columns.agent} LIKE 'untitled-%'${exclude}`, 1, signal);
  requireComplete(page);
  const [row] = page.rows;
  if (!row) throw incomplete();
  return {
    sessions: parseCount(row.sessions), runs: parseCount(row.runs), failed: parseCount(row.failed), spendUsd: spendUsd(row.spend),
  };
}
