// Ported from v2/worker/src/schedules.ts. Keep parsing and search in sync with the worker.
const MINUTE_MS = 60_000;
const THREE_HOURS_MS = 3 * 60 * MINUTE_MS;
const TWENTY_SIX_HOURS_MS = 26 * 60 * MINUTE_MS;
// Eight years covers leap days across non-leap century boundaries (2096 to 2104).
const CRON_SEARCH_MAX_YEARS = 8;
const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const UINT_RE = /^\d+$/;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** One parsed five-field cron expression, with sorted, unique field values. */
export interface CronSchedule {
  minutes: number[];
  hours: number[];
  days: number[]; // Day of month, 1–31.
  months: number[]; // 1–12.
  weekdays: number[]; // 0–6. Both 0 and 7 parse as Sunday.
  dayWildcard: boolean; // The day-of-month field contains `*` or `*/n` as a list item.
  weekdayWildcard: boolean; // The day-of-week field contains `*` or `*/n` as a list item.
}

interface ParsedCronField {
  values: ReadonlySet<number>;
  sorted: number[];
  isWildcard: boolean;
}

interface ParsedCron {
  minutes: ParsedCronField;
  hours: ParsedCronField;
  days: ParsedCronField;
  months: ParsedCronField;
  weekdays: ParsedCronField;
}

/** True when Intl accepts the zone under the worker's validation rule. */
export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== "string" || !timeZone.trim()) return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

function parseStrictInt(raw: string): number | null {
  return UINT_RE.test(raw) ? Number.parseInt(raw, 10) : null;
}

function parseCronField(field: string, min: number, max: number, mapSevenToZero = false): ParsedCronField | null {
  const parseMax = mapSevenToZero ? 7 : max;
  const values = new Set<number>();
  let isWildcard = false;

  for (const part of field.split(",")) {
    const slashParts = part.split("/");
    if (slashParts.length > 2) return null;
    const [rangePart, stepPart] = slashParts;
    const step = stepPart === undefined ? 1 : parseStrictInt(stepPart);
    if (step === null || step <= 0) return null;

    let start: number;
    let end: number;
    if (rangePart === "*") {
      isWildcard = true;
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) return null;
      const lo = parseStrictInt(bounds[0]);
      const hi = parseStrictInt(bounds[1]);
      if (lo === null || hi === null || lo < min || hi > parseMax || lo > hi) return null;
      start = lo;
      end = hi;
    } else {
      const value = parseStrictInt(rangePart);
      if (value === null || value < min || value > parseMax) return null;
      start = value;
      end = stepPart === undefined ? value : Math.max(value, max);
    }

    for (let value = start; value <= end; value += step) {
      values.add(mapSevenToZero && value === 7 ? 0 : value);
    }
  }

  return { values, sorted: Array.from(values).sort((a, b) => a - b), isWildcard };
}

function parseCronExpression(expr: string): ParsedCron | null {
  if (typeof expr !== "string") return null;
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const days = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const weekdays = parseCronField(fields[4], 0, 6, true);
  if (!minutes || !hours || !days || !months || !weekdays) return null;

  // When both day fields are restricted, a weekday can match even if the month day never occurs.
  if (!days.isWildcard && weekdays.isWildcard &&
      !months.sorted.some((month) => days.sorted[0] <= MAX_DAYS_IN_MONTH[month])) {
    return null;
  }

  return { minutes, hours, days, months, weekdays };
}

/** The parsed expression, or null if the worker would reject it. */
export function parseCron(expr: string): CronSchedule | null {
  const cron = parseCronExpression(expr);
  if (!cron) return null;
  return {
    minutes: cron.minutes.sorted,
    hours: cron.hours.sorted,
    days: cron.days.sorted,
    months: cron.months.sorted,
    weekdays: cron.weekdays.sorted,
    dayWildcard: cron.days.isWildcard,
    weekdayWildcard: cron.weekdays.isWildcard,
  };
}

function matchesDay(cron: ParsedCron, day: number, weekday: number): boolean {
  // Vixie cron requires both days to match when either field contains a wildcard.
  if (cron.days.isWildcard || cron.weekdays.isWildcard) {
    return cron.days.values.has(day) && cron.weekdays.values.has(weekday);
  }
  return cron.days.values.has(day) || cron.weekdays.values.has(weekday);
}

function firstAtOrAfter(sorted: readonly number[], target: number): number | undefined {
  return sorted.find((value) => value >= target);
}

/** Search wall-clock time encoded as UTC, jumping over non-matching fields. */
function findNextMatchingWallClockMs(cron: ParsedCron, fromWallClockMs: number, maxYear: number): number | null {
  const start = new Date(fromWallClockMs);
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth() + 1;
  let day = start.getUTCDate();
  let hour = start.getUTCHours();
  let minute = start.getUTCMinutes();

  while (year <= maxYear) {
    if (!cron.months.values.has(month)) {
      const nextMonth = firstAtOrAfter(cron.months.sorted, month + 1);
      if (nextMonth === undefined) {
        year += 1;
        month = cron.months.sorted[0];
      } else {
        month = nextMonth;
      }
      day = 1;
      hour = cron.hours.sorted[0];
      minute = cron.minutes.sorted[0];
      continue;
    }

    const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day > maxDay) {
      month += 1;
      if (month > 12) {
        year += 1;
        month = 1;
      }
      day = 1;
      hour = cron.hours.sorted[0];
      minute = cron.minutes.sorted[0];
      continue;
    }

    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (!matchesDay(cron, day, weekday)) {
      day += 1;
      hour = cron.hours.sorted[0];
      minute = cron.minutes.sorted[0];
      continue;
    }

    if (!cron.hours.values.has(hour)) {
      const nextHour = firstAtOrAfter(cron.hours.sorted, hour + 1);
      if (nextHour === undefined) {
        day += 1;
        hour = cron.hours.sorted[0];
      } else {
        hour = nextHour;
      }
      minute = cron.minutes.sorted[0];
      continue;
    }

    if (!cron.minutes.values.has(minute)) {
      const nextMinute = firstAtOrAfter(cron.minutes.sorted, minute + 1);
      if (nextMinute === undefined) {
        hour += 1;
        if (hour > 23) {
          day += 1;
          hour = 0;
        }
        minute = cron.minutes.sorted[0];
      } else {
        minute = nextMinute;
      }
      continue;
    }

    return Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  }

  return null;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
  wallClockMs: number;
  offsetMs: number;
}

function readLocalParts(formatter: Intl.DateTimeFormat, instantMs: number): LocalDateParts {
  const parts = formatter.formatToParts(new Date(instantMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "weekday":
        weekday = WEEKDAYS.indexOf(part.value as (typeof WEEKDAYS)[number]);
        break;
    }
  }
  const wallClockMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  return { year, month, day, hour, minute, weekday, wallClockMs, offsetMs: wallClockMs - instantMs };
}

function findNextZonedRun(cron: ParsedCron, baseMinuteMs: number, timeZone: string): number | null {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    minute: "numeric",
    hour: "numeric",
    day: "numeric",
    month: "numeric",
    year: "numeric",
    weekday: "short",
  });

  const maxYear = readLocalParts(formatter, baseMinuteMs).year + CRON_SEARCH_MAX_YEARS;
  let candidateMs = baseMinuteMs;

  // Scan UTC minutes near offset changes to skip gaps and find both instants of a repeated local time.
  // Elsewhere, use wall-clock jumps with the worker's three-hour offset probes and 26-hour approach window.
  for (;;) {
    const local = readLocalParts(formatter, candidateMs);
    if (local.year > maxYear) return null;
    if (cron.minutes.values.has(local.minute) && cron.hours.values.has(local.hour) &&
        cron.months.values.has(local.month) && matchesDay(cron, local.day, local.weekday)) {
      return candidateMs;
    }

    const offsetAfterThreeHours = readLocalParts(formatter, candidateMs + THREE_HOURS_MS).offsetMs;
    if (offsetAfterThreeHours !== local.offsetMs) {
      candidateMs += MINUTE_MS;
      continue;
    }

    const targetLocalMs = findNextMatchingWallClockMs(cron, local.wallClockMs + MINUTE_MS, maxYear);
    if (targetLocalMs === null) return null;
    const diffMs = targetLocalMs - local.wallClockMs;
    if (diffMs <= THREE_HOURS_MS) {
      candidateMs += diffMs;
    } else if (diffMs <= TWENTY_SIX_HOURS_MS) {
      const probeMs = candidateMs + diffMs - THREE_HOURS_MS;
      if (readLocalParts(formatter, probeMs).offsetMs === local.offsetMs) {
        candidateMs = probeMs;
      } else {
        candidateMs += THREE_HOURS_MS;
      }
    } else {
      candidateMs += diffMs - TWENTY_SIX_HOURS_MS;
    }
  }
}

/** The next run starting at the minute after `fromMs`, or null if invalid or exhausted. */
export function nextCronRun(expr: string, fromMs: number, timeZone?: string): number | null {
  const cron = parseCronExpression(expr);
  if (!cron) return null;
  const baseMinuteMs = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;

  if (timeZone === undefined) {
    const startYear = new Date(baseMinuteMs).getUTCFullYear();
    return findNextMatchingWallClockMs(cron, baseMinuteMs, startYear + CRON_SEARCH_MAX_YEARS);
  }

  if (!isValidTimeZone(timeZone)) return null;
  try {
    return findNextZonedRun(cron, baseMinuteMs, timeZone);
  } catch {
    return null;
  }
}
