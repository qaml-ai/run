const MISSING = "–";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const cents = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fractionalPrice = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const wholePrice = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const compactTokens = new Intl.NumberFormat("en-US", { notation: "compact", minimumFractionDigits: 1, maximumFractionDigits: 1 });
const wholeTokens = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const numberFormat = new Intl.NumberFormat("en-US");
const seconds = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const dateSameYear = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const dateOtherYear = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const dateTimeSameYear = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const dateTimeOtherYear = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const utcDayFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function formatMoney(value: number, formatter: Intl.NumberFormat, minimum = 0): string {
  const amount = Math.abs(value);
  const sign = value < 0 ? "−" : "";
  if (amount > 0 && amount < minimum) return `${sign}<$${formatter.format(minimum)}`;
  return `${sign}$${formatter.format(amount)}`;
}

/** Format a USD amount to two decimal places. */
export function formatUsd(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return MISSING;
  return formatMoney(value, cents, 0.01);
}

/** Format a USD amount with up to four decimal places for tooltips. */
export function formatUsdPrecise(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return MISSING;
  if (Math.abs(value) >= 1) return formatUsd(value);
  return formatMoney(value, fractionalPrice, 0.0001);
}

/** Format input and output prices per million tokens. */
export function formatPricePerMillion(cost: { input: number; output: number }): string {
  const { input, output } = cost;
  if (!Number.isFinite(input) || !Number.isFinite(output) || (input === 0 && output === 0)) return "";
  const inputPrice = formatMoney(input, Number.isInteger(input) ? wholePrice : fractionalPrice);
  const outputPrice = formatMoney(output, Number.isInteger(output) ? wholePrice : fractionalPrice);
  return `${inputPrice} / ${outputPrice} per 1M`;
}

/**
 * Format a token count: a plain integer below 1,000, then always one decimal ("15.0K", "907.5K", "3.0M"), so
 * right-aligned columns line up and in/out parts visibly add up.
 */
export function formatTokens(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return MISSING;
  return Math.abs(value) < 1_000 ? wholeTokens.format(value) : compactTokens.format(value);
}

/** Format an epoch timestamp as elapsed time or a local date. */
export function formatRelative(value: number | null | undefined, now: number = Date.now()): string {
  if (!value || !Number.isFinite(value)) return MISSING;
  const diff = now - value;
  if (diff < MINUTE) return "just now";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h ago`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d ago`;
  return formatDate(value, now);
}

const normalizeSpaces = (formatted: string): string => formatted.replace(/[\u202f\u00a0]/g, " ");

function formatLocalDate(value: number | null | undefined, now: number, withTime: boolean): string {
  if (!value) return MISSING;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return MISSING;
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  const formatter = withTime
    ? (sameYear ? dateTimeSameYear : dateTimeOtherYear)
    : (sameYear ? dateSameYear : dateOtherYear);
  return normalizeSpaces(formatter.format(date));
}

/** Format a local date, including the year when it differs from the current year. */
export function formatDate(value: number | null | undefined, now: number = Date.now()): string {
  return formatLocalDate(value, now, false);
}

/** Format a local date and time, including the year when it differs from the current year. */
export function formatDateTime(value: number | null | undefined, now: number = Date.now()): string {
  return formatLocalDate(value, now, true);
}

/** Format a YYYY-MM-DD UTC day for a chart tick. */
export function formatDay(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) return day;
  return normalizeSpaces(utcDayFormat.format(date));
}

/** Format a duration in milliseconds with up to two units. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return MISSING;
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < MINUTE) return `${seconds.format(ms / 1_000)}s`;
  if (ms < HOUR) {
    const minutes = Math.floor(ms / MINUTE);
    const remainingSeconds = Math.floor((ms % MINUTE) / 1_000);
    return remainingSeconds === 0 ? `${minutes}m` : `${minutes}m ${remainingSeconds}s`;
  }
  const hours = Math.floor(ms / HOUR);
  const remainingMinutes = Math.floor((ms % HOUR) / MINUTE);
  return remainingMinutes === 0 ? `${hours}h` : `${hours}h ${remainingMinutes}m`;
}

/** Format an integer count with grouping separators. */
export const formatCount = (value: number): string => numberFormat.format(value);

/** A count and its noun, singular or plural: "1 agent", "3 agents". */
export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;

/** "a", "a and b", "a, b and c"; or "a or b" to ask any one of them. */
export const joinWords = (items: string[], last: "and" | "or" = "and"): string =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;

export const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
