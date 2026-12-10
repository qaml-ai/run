// Abuse quota days reset at UTC midnight. Fixtures that backdate VM time by minutes expect all of it in today, which is
// false for a run in the first minutes after 00:00 UTC. They pin the quota day instead (TenantDO.abuseControlsOptions).

const DAY_MS = 86_400_000;

/** The `quotaDayShiftMs` that puts `now` `into` ms past the start of its quota day. */
export function quotaDayShift(into: number, now = Date.now()): number {
  return into - (now % DAY_MS);
}

let midday: number | undefined;
/**
 * One shift for the whole worker isolate: quota days that began 12 hours before its first call, so no test straddles
 * a quota day whatever the wall clock. Call it from request context (Date.now() is 0 in a Worker's global scope).
 */
export function middayQuotaDayShift(): number {
  return (midday ??= quotaDayShift(12 * 3_600_000));
}

/** The `abuse_daily` key of the pinned quota day `ms` falls in (for fixtures that write usage rows directly). */
export function middayQuotaDayKey(ms = Date.now()): string {
  return new Date(ms + middayQuotaDayShift()).toISOString().slice(0, 10);
}
