import type { Run, SessionRun } from "@/lib/client/types";

/**
 * What a session has cost so far: the runs index's total, plus the recent runs the index doesn't hold yet. Each run
 * counts once: the index's cost, else its own record's; for a run in both, the larger. So the figure never drops when
 * a run ends or resumes before the index catches up.
 */
export function spendSoFar(
  indexTotal: number,
  index: ReadonlyMap<string, Pick<Run, "costUsd">>,
  records: readonly (Pick<SessionRun, "id" | "usage"> | null | undefined)[],
): number {
  const latest = new Map<string, number>();
  for (const record of records) {
    const cost = record?.usage.costUsd;
    if (!record || cost === undefined || !Number.isFinite(cost)) continue;
    latest.set(record.id, Math.max(latest.get(record.id) ?? 0, cost));
  }
  let total = indexTotal;
  for (const [id, cost] of latest) {
    const indexed = index.get(id);
    if (indexed && !Number.isFinite(indexed.costUsd)) return indexTotal;
    total += indexed ? Math.max(0, cost - indexed.costUsd) : cost;
  }
  return total;
}
