// Both 24h and -24h mean 24 hours before the query clock.
export function queryTimestamp(value: unknown, now: number): number | undefined {
  const s = String(value);
  if (/^\d+$/.test(s) && +s <= 8.64e15) return +s;
  const duration = /^-?(\d+)([mhd])$/.exec(s);
  if (duration) {
    const ms = now - Number(duration[1]) * (duration[2] === "d" ? 86400000 : duration[2] === "h" ? 3600000 : 60000);
    return ms >= 0 ? ms : undefined;
  }
  const date = /^\d{4}-\d\d-\d\d/.exec(s)?.[0];
  if (date && Number.isFinite(Date.parse(date)) && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(s)
      && Number.isFinite(Date.parse(s)) && new Date(date).toISOString().startsWith(date)) return Date.parse(s);
}
