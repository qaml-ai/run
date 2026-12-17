type Instant = Date | number;
const local = (date: Instant | string) => new Date(typeof date === "string" ? date + "T00:00:00" : date);
const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const fullDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const stamp = (date: Date, year: boolean) => (year ? fullDate : shortDate).format(date);

export function formatDayLabel(dateOrYmd: Instant | string, now: Instant = Date.now()) {
  const date = local(dateOrYmd);
  const today = local(now);
  if (date.toDateString() === today.toDateString()) return "Today";
  return stamp(date, date.getFullYear() !== today.getFullYear());
}

export function formatDayRange(firstYmd: string, lastYmd: string) {
  const first = local(firstYmd);
  const last = local(lastYmd);
  const years = first.getFullYear() !== last.getFullYear();
  if (firstYmd === lastYmd) return stamp(first, false);
  const end = years || first.getMonth() !== last.getMonth() ? stamp(last, years) : last.getDate();
  return `${stamp(first, years)}–${end}`;
}

const dayMs = 86_400_000;
export function formatElapsed(ms: number) {
  if (ms < 60_000) return `${Math.max(0, Math.floor(ms / 1000))} sec`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`;
  if (ms < dayMs) return `${Math.floor(ms / 3_600_000)} hr`;
  const days = Math.floor(ms / dayMs);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

export function formatAgo(ts: Instant, now: Instant = Date.now()) {
  const elapsed = +now - +ts;
  if (elapsed < 10_000) return "just now";
  if (elapsed < 7 * dayMs) return formatElapsed(elapsed) + " ago";
  return formatDayLabel(ts, now);
}

const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
export const formatClock = (ts: Instant) => clock.format(ts);

export function formatHourSpan(start: Instant, end: Instant) {
  const whole = !local(start).getMinutes() && !local(end).getMinutes();
  const label = (ts: Instant) => whole ? formatClock(ts).replace(":00", "") : formatClock(ts);
  const from = label(start);
  const to = label(end);
  return (from.slice(-2) === to.slice(-2) ? from.slice(0, -3) : from) + "–" + to;
}

const dollars = (digits: number) => new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits,
}).format;

export const formatSpend = dollars(2);
export const formatRunCost = dollars(4);
export const formatCount = new Intl.NumberFormat("en-US").format;
export const formatPercent = (fraction: number, digits = 0) => fraction.toLocaleString("en-US", {
  style: "percent", minimumFractionDigits: digits, maximumFractionDigits: digits,
});

export function formatChange(current: number, previous: number, { then, kind }: {
  then: string; kind: "count" | "money" | "percent";
}) {
  if (current === previous) return "same as " + then;
  const value = { count: formatCount, money: formatSpend, percent: formatPercent }[kind](previous);
  return `${current > previous ? "up" : "down"} from ${value} ${then}`;
}
