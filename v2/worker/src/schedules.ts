import { ApiError } from "./types.ts";

export function validateScheduleTimeZone(timeZone: unknown): string | undefined {
  if (timeZone === undefined) return undefined;
  if (typeof timeZone !== "string" || !timeZone.trim()) {
    throw new ApiError(400, "invalid_request", "`timeZone` must be a valid IANA timezone");
  }
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
  } catch {
    throw new ApiError(400, "invalid_request", "`timeZone` must be a valid IANA timezone");
  }
  return timeZone;
}

function matchCronField(field: string, value: number): boolean {
  if (field === "*") return true;
  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("*/")) {
      const step = Number.parseInt(trimmed.slice(2), 10);
      if (step > 0 && value % step === 0) return true;
    } else if (trimmed.includes("-")) {
      const [loStr, hiStr] = trimmed.split("-");
      const lo = Number.parseInt(loStr ?? "0", 10);
      const hi = Number.parseInt(hiStr ?? "0", 10);
      if (value >= lo && value <= hi) return true;
    } else if (Number.parseInt(trimmed, 10) === value) {
      return true;
    }
  }
  return false;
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
  if (cronExpr) {
    const parts = cronExpr.trim().split(/\s+/);
    if (parts.length === 5) {
      const [minF, hourF, domF, monF, dowF] = parts as [string, string, string, string, string];
      const formatter = validatedTimeZone ? new Intl.DateTimeFormat("en-US", {
        timeZone: validatedTimeZone,
        hourCycle: "h23",
        minute: "numeric",
        hour: "numeric",
        day: "numeric",
        month: "numeric",
        year: "numeric",
        weekday: "short",
      }) : null;
      const wallClockMinute = (fields: Intl.DateTimeFormatPart[]): number => {
        const value = (name: Intl.DateTimeFormatPartTypes) => Number(fields.find((part) => part.type === name)!.value);
        const local = new Date(0);
        local.setUTCFullYear(value("year"), value("month") - 1, value("day"));
        local.setUTCHours(value("hour"), value("minute"), 0, 0);
        return local.getTime();
      };
      const localWeekEnd = formatter
        ? wallClockMinute(formatter.formatToParts(new Date(fromMs))) + 7 * 24 * 60 * 60_000
        : null;
      const baseMinuteMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
      // Scan real instants, so skipped local times do not fire and repeated times
      // remain distinct instants. A local week can exceed 168 elapsed hours when
      // clocks turn back. Preserve the existing elapsed-week bound for UTC.
      for (let i = 0; formatter || i < 10_080; i++) {
        const candidateMs = baseMinuteMs + i * 60_000;
        const date = new Date(candidateMs);
        let minute = date.getUTCMinutes();
        let hour = date.getUTCHours();
        let day = date.getUTCDate();
        let month = date.getUTCMonth() + 1;
        let weekday = date.getUTCDay();
        if (formatter) {
          const fields = formatter.formatToParts(date);
          if (wallClockMinute(fields) > localWeekEnd!) break;
          const value = (name: Intl.DateTimeFormatPartTypes) => fields.find((part) => part.type === name)!.value;
          minute = Number(value("minute"));
          hour = Number(value("hour"));
          day = Number(value("day"));
          month = Number(value("month"));
          weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(value("weekday"));
        }
        if (
          matchCronField(minF, minute) &&
          matchCronField(hourF, hour) &&
          matchCronField(domF, day) &&
          matchCronField(monF, month) &&
          matchCronField(dowF, weekday)
        ) {
          return candidateMs;
        }
      }
    }
  }
  return fromMs + 60_000;
}
