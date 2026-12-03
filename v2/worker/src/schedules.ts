import * as Schema from "effect/Schema";
import { ApiError } from "./types.ts";

const MINUTE_MS = 60_000;
const THREE_HOURS_MS = 3 * 60 * MINUTE_MS;
const TWENTY_SIX_HOURS_MS = 26 * 60 * MINUTE_MS;
// 8 years covers leap-day (Feb 29) schedules even across non-leap century boundaries (e.g. 2096 -> 2104).
const CRON_SEARCH_MAX_YEARS = 8;
const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const UINT_RE = /^\d+$/;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const isNonBlankString = Schema.is(Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0)));

interface ParsedCronField {
  values: ReadonlySet<number>;
  sorted: readonly number[];
  isWildcard: boolean;
}

interface ParsedCron {
  minutes: ParsedCronField;
  hours: ParsedCronField;
  doms: ParsedCronField;
  months: ParsedCronField;
  dows: ParsedCronField;
}

export function validateScheduleTimeZone(timeZone: unknown): string | undefined {
  if (timeZone === undefined) return undefined;
  if (!isNonBlankString(timeZone)) {
    throw new ApiError(400, "invalid_request", "`timeZone` must be a valid IANA timezone");
  }
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
  } catch {
    throw new ApiError(400, "invalid_request", "`timeZone` must be a valid IANA timezone");
  }
  return timeZone;
}

function invalidCronError(detail: string): ApiError {
  return new ApiError(400, "invalid_request", `Invalid cron expression: ${detail}`);
}

function parseStrictInt(raw: string, fieldName: string): number {
  if (!UINT_RE.test(raw)) {
    throw invalidCronError(`invalid ${fieldName} value '${raw}'`);
  }
  return Number.parseInt(raw, 10);
}

function parseCronField(
  rawField: string,
  fieldName: string,
  min: number,
  max: number,
  options?: { mapSevenToZero?: boolean },
): ParsedCronField {
  const field = rawField.trim();
  if (!field) {
    throw invalidCronError(`empty ${fieldName} field`);
  }
  const parseMax = options?.mapSevenToZero ? 7 : max;
  const values = new Set<number>();
  let isWildcard = false;

  for (const rawPart of field.split(",")) {
    if (!rawPart) {
      throw invalidCronError(`empty item in ${fieldName} field '${field}'`);
    }
    const slashParts = rawPart.split("/");
    if (slashParts.length > 2) {
      throw invalidCronError(`invalid step syntax '${rawPart}' in ${fieldName}`);
    }
    const rangePart = slashParts[0]!;
    const stepPart = slashParts[1];
    let step = 1;
    if (stepPart !== undefined) {
      step = parseStrictInt(stepPart, `${fieldName} step`);
      if (step <= 0) {
        throw invalidCronError(`${fieldName} step must be a positive integer`);
      }
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      isWildcard = true;
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) {
        throw invalidCronError(`invalid range '${rangePart}' in ${fieldName}`);
      }
      const lo = parseStrictInt(bounds[0]!, fieldName);
      const hi = parseStrictInt(bounds[1]!, fieldName);
      if (lo < min || hi > parseMax || lo > hi) {
        throw invalidCronError(`range '${rangePart}' out of bounds (${min}-${parseMax}) in ${fieldName}`);
      }
      start = lo;
      end = hi;
    } else {
      const value = parseStrictInt(rangePart, fieldName);
      if (value < min || value > parseMax) {
        throw invalidCronError(`value '${rangePart}' out of bounds (${min}-${parseMax}) in ${fieldName}`);
      }
      start = value;
      end = stepPart !== undefined ? Math.max(value, max) : value;
    }

    for (let v = start; v <= end; v += step) {
      values.add(options?.mapSevenToZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw invalidCronError(`${fieldName} field matched no values`);
  }
  const sorted = Array.from(values).sort((a, b) => a - b);
  return {
    values,
    sorted,
    isWildcard,
  };
}

function parseCronExpression(cronExpr: string): ParsedCron {
  const trimmed = cronExpr.trim();
  if (!trimmed) {
    throw invalidCronError("expression must be a non-empty 5-field cron string");
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    throw invalidCronError("expected 5 whitespace-separated fields (minute hour day-of-month month day-of-week)");
  }
  const [minF, hourF, domF, monF, dowF] = parts as [string, string, string, string, string];
  const parsed: ParsedCron = {
    minutes: parseCronField(minF, "minute", 0, 59),
    hours: parseCronField(hourF, "hour", 0, 23),
    doms: parseCronField(domF, "day-of-month", 1, 31),
    months: parseCronField(monF, "month", 1, 12),
    dows: parseCronField(dowF, "day-of-week", 0, 6, { mapSevenToZero: true }),
  };

  // Reject impossible calendar dates (e.g. Feb 31, Apr 31) when day-of-week is unrestricted.
  // When both day-of-month and day-of-week are restricted, standard cron ORs them, so any weekday still matches.
  if (!parsed.doms.isWildcard && parsed.dows.isWildcard) {
    let anyValidDate = false;
    for (const month of parsed.months.sorted) {
      const maxDays = MAX_DAYS_IN_MONTH[month]!;
      if (parsed.doms.sorted[0]! <= maxDays) {
        anyValidDate = true;
        break;
      }
    }
    if (!anyValidDate) {
      throw invalidCronError("matches no valid calendar date");
    }
  }

  return parsed;
}

export function validateCronExpression(cronExpr: unknown): string {
  if (!isNonBlankString(cronExpr)) {
    throw invalidCronError("expression must be a non-empty 5-field cron string");
  }
  const trimmed = cronExpr.trim();
  parseCronExpression(trimmed);
  return trimmed;
}

function matchesDay(cron: ParsedCron, day: number, weekday: number): boolean {
  // Standard Vixie/cronie DOM_STAR / DOW_STAR semantics:
  // when either DOM or DOW contains a wildcard (`*` or `*/n`), BOTH fields must match (AND);
  // when BOTH DOM and DOW are non-wildcard restricted fields, EITHER matches (OR).
  if (cron.doms.isWildcard || cron.dows.isWildcard) {
    return cron.doms.values.has(day) && cron.dows.values.has(weekday);
  }
  return cron.doms.values.has(day) || cron.dows.values.has(weekday);
}

function matchesCron(
  cron: ParsedCron,
  minute: number,
  hour: number,
  day: number,
  month: number,
  weekday: number,
): boolean {
  return (
    cron.minutes.values.has(minute) &&
    cron.hours.values.has(hour) &&
    cron.months.values.has(month) &&
    matchesDay(cron, day, weekday)
  );
}

function firstAtOrAfter(sorted: readonly number[], target: number): number | undefined {
  for (const v of sorted) {
    if (v >= target) return v;
  }
  return undefined;
}

function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Finds the smallest wall-clock timestamp >= `fromWallClockMs` (encoded as UTC ms) matching `cron`,
 * searching through `maxYear` by jumping directly across non-matching months, days, hours, and minutes.
 */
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
      if (nextMonth !== undefined) {
        month = nextMonth;
      } else {
        year += 1;
        month = cron.months.sorted[0]!;
      }
      day = 1;
      hour = cron.hours.sorted[0]!;
      minute = cron.minutes.sorted[0]!;
      continue;
    }

    const maxDay = daysInUtcMonth(year, month);
    if (day > maxDay) {
      month += 1;
      if (month > 12) {
        year += 1;
        month = 1;
      }
      day = 1;
      hour = cron.hours.sorted[0]!;
      minute = cron.minutes.sorted[0]!;
      continue;
    }

    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (!matchesDay(cron, day, weekday)) {
      day += 1;
      hour = cron.hours.sorted[0]!;
      minute = cron.minutes.sorted[0]!;
      continue;
    }

    if (!cron.hours.values.has(hour)) {
      const nextHour = firstAtOrAfter(cron.hours.sorted, hour + 1);
      if (nextHour !== undefined) {
        hour = nextHour;
        minute = cron.minutes.sorted[0]!;
      } else {
        day += 1;
        hour = cron.hours.sorted[0]!;
        minute = cron.minutes.sorted[0]!;
      }
      continue;
    }

    if (!cron.minutes.values.has(minute)) {
      const nextMinute = firstAtOrAfter(cron.minutes.sorted, minute + 1);
      if (nextMinute !== undefined) {
        minute = nextMinute;
      } else {
        hour += 1;
        if (hour > 23) {
          day += 1;
          hour = 0;
        }
        minute = cron.minutes.sorted[0]!;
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
  return {
    year,
    month,
    day,
    hour,
    minute,
    weekday,
    wallClockMs,
    offsetMs: wallClockMs - instantMs,
  };
}

export function computeNextScheduleDue(
  intervalSeconds: number | null,
  cronExpr: string | null,
  fromMs: number,
  timeZone?: string,
): number {
  const validatedTimeZone = validateScheduleTimeZone(timeZone);
  if (intervalSeconds && intervalSeconds > 0) {
    return fromMs + intervalSeconds * 1000;
  }
  if (!cronExpr) {
    throw new ApiError(400, "invalid_request", "Provide `intervalSeconds` or `cronExpr`");
  }

  const cron = parseCronExpression(cronExpr);
  const baseMinuteMs = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;

  if (!validatedTimeZone) {
    const startYear = new Date(baseMinuteMs).getUTCFullYear();
    const nextMs = findNextMatchingWallClockMs(cron, baseMinuteMs, startYear + CRON_SEARCH_MAX_YEARS);
    if (nextMs === null) {
      throw invalidCronError("has no upcoming occurrence");
    }
    return nextMs;
  }

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: validatedTimeZone,
    hourCycle: "h23",
    minute: "numeric",
    hour: "numeric",
    day: "numeric",
    month: "numeric",
    year: "numeric",
    weekday: "short",
  });

  const startLocal = readLocalParts(formatter, baseMinuteMs);
  const maxYear = startLocal.year + CRON_SEARCH_MAX_YEARS;
  let candidateMs = baseMinuteMs;

  // Scan real UTC instants so DST-skipped local times never fire and repeated local times
  // remain distinct instants. Away from DST transitions (verified via constant UTC offset
  // across the next 3 hours), jump directly toward the next matching local wall-clock time.
  for (;;) {
    const local = readLocalParts(formatter, candidateMs);
    if (local.year > maxYear) {
      throw invalidCronError("has no upcoming occurrence");
    }
    if (matchesCron(cron, local.minute, local.hour, local.day, local.month, local.weekday)) {
      return candidateMs;
    }

    const offsetAfterThreeHours = readLocalParts(formatter, candidateMs + THREE_HOURS_MS).offsetMs;
    if (offsetAfterThreeHours !== local.offsetMs) {
      candidateMs += MINUTE_MS;
      continue;
    }

    const targetLocalMs = findNextMatchingWallClockMs(cron, local.wallClockMs + MINUTE_MS, maxYear);
    if (targetLocalMs === null) {
      throw invalidCronError("has no upcoming occurrence");
    }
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
