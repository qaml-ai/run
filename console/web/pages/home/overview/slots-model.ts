import { midnight, ymd } from "@/lib/local-day";
import { formatClock, formatCount, formatDayLabel, formatHourSpan } from "@/lib/time-words";

/** What the chart reads from a slot history bucket (`GET /v3/slots/history`). */
export type SlotBucket = {
  start: number; end: number; peakAt: number; running: number; queued: number; limit: number | null; atLimitMs: number;
};
export type SlotCoverage = { availableSince: number; untilExclusive: number; truncated: boolean };
export type SlotSpan = "day" | "week" | "month";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Bars stay readable: a day by 15 minutes, 7 days by the hour, 30 days by the day. Never more than 288. */
export const BUCKET_MS: Record<SlotSpan, number> = { day: 15 * MINUTE, week: HOUR, month: DAY };
const STRETCH: Record<SlotSpan, string> = { day: "15 minutes", week: "hour", month: "day" };

export function slotSpan(days: number): SlotSpan {
  return days === 1 ? "day" : days <= 7 ? "week" : "month";
}

export type SlotRow = {
  /** Category key, in order. */
  i: number;
  /** Where the slot starts on the requested grid. */
  at: number;
  kind: "past" | "now" | "unrecorded" | "ahead";
  /** The stretch a past bar covers; for now, the moment. */
  start: number; end: number;
  running?: number; queued?: number;
  nowRunning?: number; nowQueued?: number;
  /** Under an agent filter: that agent's share of the sessions in progress (its own busiest moment, at most the bar). */
  mine?: number; nowMine?: number;
  /** The stretch that holds now, so its end is now. */
  soFar?: boolean;
  limit?: number | null; peakAt?: number;
  /** Over 30 days the bar for now is a narrow mark beside today, not another day. */
  barScale?: number;
  top: number;
  cut?: boolean;
};
export type Live = { running: number; queued: number; mine?: number };

/**
 * One row per stretch of the requested grid. A day keeps its clock: 15-minute slots from midnight to midnight, the
 * rest of the day still to come, with now in its own slot. Longer ranges end with a bar for now after the last stretch.
 * Stretches the history doesn't cover stay on the axis as unrecorded, never as zero.
 */
export function slotRows({ span, since, until, buckets, live, mine }: {
  span: SlotSpan; since: number; until: number; buckets: SlotBucket[]; live?: Live;
  /** One agent's own series on the same grid, for its share of each bar. */
  mine?: SlotBucket[];
}): SlotRow[] {
  const size = BUCKET_MS[span];
  const end = span === "day" ? +midnight(new Date(since), 1) : until;
  const count = Math.max(1, Math.ceil((end - since) / size));
  const cell = (bucket: SlotBucket) => Math.floor((bucket.start - since) / size);
  const byCell = new Map<number, SlotBucket>();
  for (const bucket of buckets) byCell.set(cell(bucket), bucket);
  const own = mine && new Map(mine.map(bucket => [cell(bucket), bucket.running]));
  const rows: SlotRow[] = [];
  for (let i = 0; i < count; i++) {
    const start = since + i * size;
    const stop = Math.min(start + size, end);
    const bucket = byCell.get(i);
    if (start >= until) rows.push({ i, at: start, kind: "ahead", start, end: stop, top: 0 });
    else if (!bucket) rows.push({ i, at: start, kind: "unrecorded", start, end: Math.min(stop, until), top: 0 });
    else {
      const { running, queued, limit, peakAt } = bucket;
      rows.push({
        i, at: start, kind: "past", start: bucket.start, end: bucket.end, running, queued, limit, peakAt, top: running + queued,
        ...(live && bucket.end >= until && { soFar: true }),
        ...(own && { mine: Math.min(running, own.get(i) ?? 0) }),
      });
    }
  }
  if (!live) return rows;
  const now = {
    kind: "now" as const, start: until, end: until, nowRunning: live.running, nowQueued: live.queued, top: live.running + live.queued,
    ...(live.mine != null && { nowMine: Math.min(live.running, live.mine) }),
  };
  if (span === "day") {
    // The quarter that holds now is now: its few minutes so far fold into the bar for now.
    const at = Math.min(count - 1, Math.floor((until - 1 - since) / size));
    rows[at] = { i: at, at: rows[at].at, ...now };
    return rows;
  }
  rows.push({ i: count, at: until, ...now, ...(span === "month" && { barScale: 0.5 }) });
  return rows;
}

const nice = (raw: number) => {
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  return [1, 2, 2.5, 5, 10].map(m => m * magnitude).find(step => step >= raw)!;
};
// Sessions and runs are whole: a round step of at least one, never 0.5 or 2.5.
const wholeStep = (raw: number) => Math.max(1, Math.ceil(nice(raw)));

export type SlotScale = { max: number; ticks: number[]; cut: boolean };

/**
 * An honest axis: a queue rises above the limit line, and with no queue it tops just above the limit. Days far busier
 * than the rest (over twice the median day's peak, and well past the limit) are cut at the top, with their value
 * written above, so one day can't flatten all the others. Marks the cut rows.
 */
export function slotScale(rows: SlotRow[], limit: number | null, span: SlotSpan): SlotScale {
  const drawn = rows.filter(row => row.kind === "past" || row.kind === "now");
  const byDay = new Map<string, number>();
  for (const row of drawn) {
    const day = ymd(new Date(row.kind === "now" ? row.start - 1 : row.start));
    byDay.set(day, Math.max(byDay.get(day) ?? 0, row.top));
  }
  const peaks = [...byDay.values()].sort((a, b) => a - b);
  const median = peaks[Math.floor(peaks.length / 2)] ?? 0;
  const floor = limit ?? 0;
  const threshold = span !== "day" && peaks.length > 2 ? Math.max(floor * 1.5, median * 2, 1) : Infinity;
  const top = Math.max(floor, ...drawn.map(row => row.top).filter(value => value <= threshold));
  const max = limit != null && limit > 0 ? (top > limit ? top * 1.1 : limit * 1.16) : Math.max(1, top * 1.1);
  let cut = false;
  for (const row of drawn) if (row.top > max) row.cut = cut = true;
  return { max, ticks: slotTicks(limit, max), cut };
}

/** Below the limit the axis counts slots in use; above it, only queued runs (labelled "20 queued"). */
export function slotTicks(limit: number | null, max: number) {
  if (limit == null || limit <= 0) {
    const step = wholeStep(max / 3);
    return [step, step * 2, step * 3].filter(value => value <= max && Number.isInteger(value));
  }
  const ticks = [limit];
  if (max > limit * 1.2) {
    const step = wholeStep((max - limit) / 2.6);
    for (let q = step; limit + q <= max; q += step) if (q > max * 0.14) ticks.push(limit + q);
  } else if (limit >= 4) {
    const half = wholeStep(limit / 2);
    ticks.push(half < limit * 0.8 ? half : Math.round(limit / 2));
  }
  return ticks.sort((a, b) => a - b);
}

export function tickLabel(value: number, limit: number | null) {
  if (limit != null && value === limit) return "Limit " + formatCount(limit);
  if (limit != null && value > limit) return formatCount(value - limit) + " queued";
  return formatCount(value);
}

/** "45 min", "2 hr 15 min", "12 hr". */
export function limitSpan(ms: number) {
  if (ms < MINUTE) return "under a minute";
  if (ms < HOUR) return Math.round(ms / MINUTE) + " min";
  if (ms < 3 * HOUR) {
    const minutes = Math.round(ms / (5 * MINUTE)) * 5;
    const rest = minutes % 60;
    return Math.floor(minutes / 60) + " hr" + (rest ? ` ${rest} min` : "");
  }
  return Math.round(ms / HOUR) + " hr";
}

const clockHour = (ts: number) => formatClock(ts).replace(":00", "");

/** The hover line: "Dec 12, 10–11 AM · 10 running · 44 queued". */
export function slotTooltip(row: SlotRow, span: SlotSpan, current: number | null, agent?: string) {
  if (row.kind === "ahead") return "";
  let when: string;
  if (row.kind === "now") when = "Now, " + formatClock(row.start);
  else if (span === "month") when = row.soFar ? "Today so far" : formatDayLabel(row.at + DAY / 2);
  else when = formatDayLabel(row.start) + ", " + formatHourSpan(row.start, row.end);
  if (row.kind === "unrecorded") return when + " · not recorded";
  const running = row.kind === "now" ? row.nowRunning! : row.running!;
  const queued = row.kind === "now" ? row.nowQueued! : row.queued!;
  const limit = row.kind === "past" && row.limit != null && current != null && row.limit !== current
    ? ` · limit ${formatCount(row.limit)} then` : "";
  const mine = row.kind === "now" ? row.nowMine : row.mine;
  const share = agent && mine != null ? ` (${formatCount(mine)} ${agent})` : "";
  // A past bar is one moment, the busiest in its stretch: not a total over it.
  const busiest = row.kind === "past" ? "at its busiest, " : "";
  return `${when} · ${busiest}${formatCount(running)} running${share}${queued ? ` · ${formatCount(queued)} queued` : ""}${limit}`;
}

/** What the title's hover says the bars are. */
export function slotsExplainer(span: SlotSpan, limit: number | null, live: boolean) {
  const against = limit ? `, against your limit of ${formatCount(limit)}` : "";
  return `Sessions busy at the same time${against}. Each bar is the busiest moment in its ${STRETCH[span]}: sessions running, ` +
    `with any runs that queued for a free slot stacked on top${limit ? ", above the limit" : ""}.${live ? " The last bar is now." : ""}`;
}

type Stretch = { start: number; end: number; atLimitMs: number };

function stretches(buckets: SlotBucket[]) {
  const runs: Stretch[] = [];
  for (const bucket of buckets) {
    if (bucket.atLimitMs <= 0) continue;
    const last = runs.at(-1);
    if (last && last.end >= bucket.start) {
      last.end = bucket.end;
      last.atLimitMs += bucket.atLimitMs;
    } else runs.push({ start: bucket.start, end: bucket.end, atLimitMs: bucket.atLimitMs });
  }
  return runs;
}

/** The hour of day with the most time at the limit, from hourly buckets. */
export function busiestHour(hourly: SlotBucket[]) {
  const byHour = new Map<number, number>();
  for (const bucket of hourly) {
    if (bucket.atLimitMs <= 0) continue;
    const hour = new Date(bucket.start).getHours();
    byHour.set(hour, (byHour.get(hour) ?? 0) + bucket.atLimitMs);
  }
  let best: number | undefined;
  for (const [hour, ms] of byHour) if (best === undefined || ms > byHour.get(best)! || (ms === byHour.get(best) && hour < best)) best = hour;
  return best;
}

function peakPhrase(bucket: SlotBucket, span: SlotSpan, now: number) {
  const at = formatClock(bucket.peakAt);
  if (span === "day") return "at " + at;
  const day = formatDayLabel(bucket.peakAt, now);
  return (day === "Today" ? "today" : day) + " at " + at;
}

/**
 * The sentence over the chart, about capacity: how long every slot was full, and when.
 * `phrase` is the range in words ("in the last 7 days", "today", "on Dec 12").
 */
export function slotHeadline({ span, buckets, phrase, limit, live, hourly, agent, mine, now }: {
  span: SlotSpan; buckets: SlotBucket[]; phrase: string; limit: number | null; live?: Live;
  /** Hourly buckets for "most often" when the chart's own buckets are longer than an hour. */
  hourly?: SlotBucket[];
  /** Under an agent filter, the team's buckets stay in `buckets` and the agent's own series is `mine`. */
  agent?: string; mine?: SlotBucket[]; now: number;
}) {
  if (!buckets.length) return "";
  const busiest = buckets.reduce((best, bucket) => bucket.running > best.running ? bucket : best);
  const total = buckets.reduce((sum, bucket) => sum + Math.max(0, bucket.atLimitMs), 0);
  if (agent) {
    const most = Math.max(0, ...(mine ?? []).map(bucket => bucket.running), live?.mine ?? 0);
    const whose = limit ? ` of your ${formatCount(limit)}` : "";
    const team = total ? ` All agents together were at your limit for ${limitSpan(total)}.` : "";
    return `${agent} used up to ${formatCount(most)}${whose} ${most === 1 ? "slot" : "slots"} ${phrase}.${team}`;
  }
  if (limit == null || limit <= 0) {
    if (!busiest.running) return `No sessions were busy ${phrase}.`;
    return `No limit on sessions at the same time. Busiest: ${formatCount(busiest.running)}, ${peakPhrase(busiest, span, now)}.`;
  }
  if (!total) {
    const soFar = live && span === "day" ? " so far" : "";
    if (live && live.running > busiest.running) {
      return `Never at your limit ${phrase}. Busiest${soFar}: ${formatCount(live.running)} of ${formatCount(limit)}, right now.`;
    }
    if (!busiest.running) return `No sessions were busy ${phrase}.`;
    return `Never at your limit ${phrase}. Busiest${soFar}: ${formatCount(busiest.running)} of ${formatCount(limit)}, ${peakPhrase(busiest, span, now)}.`;
  }
  if (span === "day") {
    const runs = stretches(buckets);
    const last = runs.at(-1)!;
    const lastBucket = buckets.at(-1)!;
    if (live && live.running >= limit && last.end >= lastBucket.end) {
      // Still at the limit: it began within its first quarter.
      const began = Math.max(last.start, last.start + (BUCKET_MS.day - Math.min(BUCKET_MS.day, buckets.find(b => b.start === last.start)!.atLimitMs)));
      return `At your limit since ${formatClock(began)} (${limitSpan(now - began)}).`;
    }
    const longest = runs.reduce((best, run) => run.end - run.start > best.end - best.start ? run : best);
    const when = formatHourSpan(longest.start, longest.end);
    return `At your limit for ${limitSpan(total)} ${phrase}, ${runs.length > 1 ? "longest " : ""}${when}.`;
  }
  const hour = busiestHour(span === "week" ? buckets : hourly ?? []);
  const often = hour === undefined ? "" : `, most often ${formatHourSpan(new Date(2026, 0, 1, hour), new Date(2026, 0, 1, hour + 1))}`;
  return `At your limit for ${limitSpan(total)} ${phrase}${often}.`;
}

/** Bucket starts where a label goes, and its text. */
export function slotTicksX(rows: SlotRow[], span: SlotSpan, now: number): Map<number, string> {
  const labels = new Map<number, string>();
  if (span === "day") {
    for (const row of rows) {
      const date = new Date(row.at);
      if (!date.getMinutes() && date.getHours() % 6 === 0) labels.set(row.i, clockHour(+date));
    }
    return labels;
  }
  const days = new Map<string, SlotRow[]>();
  for (const row of rows) {
    if (row.kind === "now") continue;
    const key = ymd(new Date(span === "month" ? row.at + DAY / 2 : row.at));
    days.set(key, [...(days.get(key) ?? []), row]);
  }
  const list = [...days.values()];
  list.forEach((own, d) => {
    const label = formatDayLabel(own[0].at + (span === "month" ? DAY / 2 : 0), now);
    if (span === "week") labels.set(own[Math.floor(own.length / 2)].i, label);
    else if (d === 0 || d === list.length - 1 || (d % 5 === 0 && d < list.length - 3)) labels.set(own[0].i, label);
  });
  return labels;
}

/** Category keys where a new local day begins, for the faint lines between days over 7 days. */
export function dayStarts(rows: SlotRow[]) {
  return rows.filter((row, n) => n > 0 && row.kind !== "now" && new Date(row.at).setHours(0, 0, 0, 0) === row.at).map(row => row.i);
}
