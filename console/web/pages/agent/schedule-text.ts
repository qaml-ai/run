/**
 * Schedules in words: "Every 15 minutes", "Weekdays at 9:00 AM UTC", "Mon, Dec 7 · 3:00 AM CST". A cadence reads in the
 * schedule's own time zone (UTC when it has none, as the server runs it); a next run reads in the reader's.
 */

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ORDINAL = (n: number) => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
};

const plural = (n: number, unit: string) => (n === 1 ? `Every ${unit}` : `Every ${n.toLocaleString("en-US")} ${unit}s`);

/** "Every 15 minutes" from a number of seconds. */
export function describeInterval(seconds: number): string {
  if (seconds % 604_800 === 0) return plural(seconds / 604_800, "week");
  if (seconds % 86_400 === 0) return plural(seconds / 86_400, "day");
  if (seconds % 3_600 === 0) return plural(seconds / 3_600, "hour");
  if (seconds % 60 === 0) return plural(seconds / 60, "minute");
  return plural(seconds, "second");
}

/** "UTC", or the zone's short name at that moment ("EST", "GMT+1"). */
export function zoneLabel(timeZone: string | undefined, at = Date.now()): string {
  if (!timeZone || timeZone === "UTC" || timeZone === "Etc/UTC") return "UTC";
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" }).formatToParts(at).find(p => p.type === "timeZoneName");
    return part?.value ?? timeZone;
  } catch {
    return timeZone;
  }
}

const clock = (hour: number, minute: number) =>
  new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" })
    .format(Date.UTC(2000, 0, 1, hour, minute))
    .replace(/[  ]/g, " ");

const NUM = /^\d+$/;
const list = (field: string) => (field.split(",").every(part => NUM.test(part)) ? field.split(",").map(Number) : undefined);
const join = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/**
 * A cron expression in words, or undefined when it isn't one of the common shapes (the page then shows the
 * expression itself). `zone` is appended to clock times: "Every day at 9:00 AM UTC".
 */
export function describeCron(expr: string, zone = "UTC"): string | undefined {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return undefined;
  const [minute, hour, day, month, weekday] = fields;
  if (month !== "*") return undefined;

  const step = (field: string) => (field === "*" ? 1 : /^\*\/\d+$/.test(field) ? Number(field.slice(2)) : undefined);

  // Every n minutes / every hour at :mm / every n hours
  if (day === "*" && weekday === "*") {
    const everyMinutes = step(minute);
    if (everyMinutes && hour === "*") return everyMinutes === 1 ? "Every minute" : `Every ${everyMinutes} minutes`;
    if (NUM.test(minute)) {
      const at = Number(minute);
      const everyHours = step(hour);
      if (everyHours) {
        const base = everyHours === 1 ? "Every hour" : `Every ${everyHours} hours`;
        return at === 0 ? base : `${base} at :${String(at).padStart(2, "0")}`;
      }
    }
  }

  // Clock times: a fixed minute and one or more fixed hours.
  const hours = list(hour);
  if (!NUM.test(minute) || !hours) return undefined;
  const times = `${join(hours.map(h => clock(h, Number(minute))))} ${zone}`;

  if (day === "*" && weekday === "*") return `Every day at ${times}`;
  if (day === "*") {
    if (weekday === "1-5") return `Weekdays at ${times}`;
    if (weekday === "0,6" || weekday === "6,0" || weekday === "6,7") return `Weekends at ${times}`;
    const days = list(weekday);
    if (days && days.every(d => d >= 0 && d <= 7)) {
      const names = [...new Set(days.map(d => DAYS[d % 7]))];
      return names.length === 1 ? `Every ${names[0]} at ${times}` : `${join(names.map(name => `${name}s`))} at ${times}`;
    }
    return undefined;
  }
  if (weekday === "*") {
    const dates = list(day);
    if (dates && dates.every(d => d >= 1 && d <= 31)) return `Monthly on the ${join(dates.map(ORDINAL))} at ${times}`;
  }
  return undefined;
}

/**
 * When a run is, always with its date and zone, in the given zone: "Mon, Dec 7 · 3:00 AM CST". The year shows only
 * when it isn't this year's: "Fri, Jan 1, 2027 · 9:00 AM UTC".
 */
export function describeNext(at: number, timeZone: string, now = Date.now()): string {
  const format = (options: Intl.DateTimeFormatOptions, ms = at) => new Intl.DateTimeFormat("en-US", { timeZone, ...options }).format(ms);
  const otherYear = format({ year: "numeric" }) !== format({ year: "numeric" }, now);
  const date = format({ weekday: "short", month: "short", day: "numeric", ...(otherYear ? { year: "numeric" } : {}) });
  const time = format({ hour: "numeric", minute: "2-digit" }).replace(/[\u202f\u00a0]/g, " ");
  return `${date} · ${time} ${zoneLabel(timeZone, at)}`;
}

/** Whether two zones show the same clock at that moment (Chicago and its alias US/Central do; Chicago and UTC don't). */
export function sameClock(a: string, b: string, at = Date.now()): boolean {
  if (a === b) return true;
  const clock = (timeZone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).format(at);
  try {
    return clock(a) === clock(b);
  } catch {
    return false;
  }
}

/** A zone's name without its city: "Eastern Time", "Central European Time", "UTC". */
export function zoneName(timeZone: string): string {
  if (timeZone === "UTC" || timeZone === "Etc/UTC") return "UTC";
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" }).formatToParts(Date.now()).find(part => part.type === "timeZoneName")?.value ?? timeZone;
  } catch {
    return timeZone;
  }
}

/** A zone as people say it: "Central Time (Chicago)", or "UTC". */
export function friendlyZone(timeZone: string): string {
  if (timeZone === "UTC" || timeZone === "Etc/UTC") return "UTC";
  const city = timeZone.split("/").pop()?.replace(/_/g, " ");
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" }).formatToParts(Date.now()).find(part => part.type === "timeZoneName")?.value;
    return name && city && !name.includes(city) ? `${name} (${city})` : name ?? timeZone;
  } catch {
    return timeZone;
  }
}

/** The browser's own zone ("America/Chicago"), or UTC when it can't tell. */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
