import assert from "node:assert/strict";

type Thread = { created_at?: unknown; stats?: unknown };

/**
 * A live (unarchived) session thread's `stats.duration_seconds` is round((now - created_at) / 1000) at read time, so
 * two reads may differ by a second when they straddle a rounding boundary. Asserts the reads are otherwise equal, and
 * each duration is what the server computes for some instant in [beforeMs, afterMs] (clock readings taken before the
 * first read and after the last), non-decreasing in read order.
 */
export function assertSameThreadReads(reads: Thread[], beforeMs: number, afterMs: number): void {
  const durations = reads.map((t) => (t.stats as { duration_seconds: number }).duration_seconds);
  const withoutDuration = (t: Thread) => ({ ...t, stats: { ...(t.stats as Record<string, unknown>), duration_seconds: null } });
  for (const t of reads.slice(1)) assert.deepEqual(withoutDuration(t), withoutDuration(reads[0]!));
  const created = Date.parse(String(reads[0]!.created_at));
  const lo = Math.max(0, Math.round((beforeMs - created) / 1000));
  const hi = Math.max(0, Math.round((afterMs - created) / 1000));
  for (const d of durations) assert.ok(Number.isInteger(d) && d >= lo && d <= hi, `duration_seconds ${d} outside [${lo}, ${hi}]`);
  for (let i = 1; i < durations.length; i++) assert.ok(durations[i]! >= durations[i - 1]!, `duration_seconds went back: ${durations}`);
}
