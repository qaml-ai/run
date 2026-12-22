import type { FormAnswer } from "@/lib/client/types";

/**
 * An MCP server's form (`requestedSchema`) as fields to draw. MCP allows a flat object of text, numbers, yes or no, and
 * choices: https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation. The schema comes from the
 * server and is untrusted, so `parseForm` reads only what it knows and refuses the whole form for anything else: a
 * form missing a field, or a rule it can't check, is worse than none.
 */
export type Option = { value: string; label: string; description?: string };
type Common = { name: string; label: string; description?: string; required: boolean };
type Limits = { min?: number; max?: number };
export type FormField = Common & (
  | { kind: "text"; format?: "email" | "uri"; /** Room for more than a line. */ long?: true; initial: string } & Limits
  | { kind: "date"; initial: string }
  /** `given`: the server's own default, sent back as it came when it isn't changed. */
  | { kind: "date-time"; initial: DateTime; given?: string }
  | { kind: "number"; integer: boolean; above?: number; below?: number; initial: string } & Limits
  | { kind: "boolean"; initial: string }
  /** Choices are kept by their place in `options`, so any value a server uses is safe. */
  | { kind: "choice"; options: Option[]; initial: string }
  | { kind: "choices"; options: Option[]; initial: string[] } & Limits
);
export type DateTime = { date: string; time: string };
export type FieldValue = string | string[] | DateTime;

const MAX_FIELDS = 50;
/** Names of text that usually runs past one line, for a server that sets no length. */
const LONG = /\b(body|comments?|description|details|instructions|message|notes?|reason|summary)\b/i;
const MAX_OPTIONS = 500;

type Schema = Record<string, unknown>;
const isRecord = (value: unknown): value is Schema => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Words about a field; they change nothing about what may be answered. */
const NOTES = ["title", "description", "default", "examples", "deprecated", "$comment"];
/** Whether the schema says only what's listed (or an `x-` extension). */
const only = (schema: Schema, ...known: string[]) =>
  Object.keys(schema).every(key => known.includes(key) || NOTES.includes(key) || key.startsWith("x-"));

/** Thrown inside `parseForm` for anything it can't draw or check. */
class Unsupported extends Error {}
function refuse(): never { throw new Unsupported(); }

function limit(schema: Schema, key: string, whole = false): number | undefined {
  const value = schema[key];
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || (whole && (!Number.isInteger(value) || value < 0))) refuse();
  return value;
}

function limits(schema: Schema, min: string, max: string, whole = false): Limits {
  const low = limit(schema, min, whole);
  const high = limit(schema, max, whole);
  if (low !== undefined && high !== undefined && low > high) refuse();
  return { ...(low !== undefined && { min: low }), ...(high !== undefined && { max: high }) };
}

function plainOptions(values: unknown, names?: unknown): Option[] {
  if (!Array.isArray(values) || !values.length || values.length > MAX_OPTIONS) refuse();
  if (names !== undefined && (!Array.isArray(names) || names.length !== values.length)) refuse();
  return values.map((value, at) => {
    if (typeof value !== "string") refuse();
    return { value, label: text((names as unknown[] | undefined)?.[at]) ?? text(value) ?? "(empty)" };
  });
}

function titledOptions(values: unknown): Option[] {
  if (!Array.isArray(values) || !values.length || values.length > MAX_OPTIONS) refuse();
  return values.map(option => {
    if (!isRecord(option) || typeof option.const !== "string" || !only(option, "const", "type")) refuse();
    const description = text(option.description);
    return { value: option.const, label: text(option.title) ?? text(option.const) ?? "(empty)", ...(description && { description }) };
  });
}

const placeOf = (options: Option[], value: unknown) => {
  const at = options.findIndex(option => option.value === value);
  return at < 0 ? "" : String(at);
};

function parseField(name: string, schema: unknown, required: boolean): FormField {
  if (!isRecord(schema)) refuse();
  const description = text(schema.description);
  const field: Common = { name, label: text(schema.title) ?? words(name), required, ...(description && { description }) };
  const given = schema.default;
  switch (schema.type) {
    case "string": {
      if (schema.enum !== undefined || schema.oneOf !== undefined) {
        if (!only(schema, "type", ...(schema.enum !== undefined ? ["enum", "enumNames"] : ["oneOf"]))) refuse();
        const options = schema.enum !== undefined ? plainOptions(schema.enum, schema.enumNames) : titledOptions(schema.oneOf);
        return { ...field, kind: "choice", options, initial: placeOf(options, given) };
      }
      const { format } = schema;
      // Schema libraries write a known format's pattern beside it; the format is what's checked. A pattern of its own
      // is a rule nobody could read here, and not one MCP allows.
      const lengths = format === "date" || format === "date-time" ? [] : ["minLength", "maxLength"];
      if (!only(schema, "type", "format", ...lengths, ...(format !== undefined ? ["pattern"] : []))) refuse();
      const bounds = limits(schema, "minLength", "maxLength", true);
      const initial = typeof given === "string" ? given : "";
      switch (format) {
        case undefined: {
          const long = (bounds.max ?? 0) > 200 || initial.includes("\n") || (bounds.max === undefined && LONG.test(`${name} ${field.label}`));
          return { ...field, ...bounds, kind: "text", ...(long && { long }), initial };
        }
        case "email": case "uri": return { ...field, ...bounds, kind: "text", format, initial };
        case "date": return { ...field, kind: "date", initial };
        case "date-time": {
          const local = localDateTime(initial);
          return { ...field, kind: "date-time", initial: local ?? { date: "", time: "" }, ...(local && { given: initial }) };
        }
        default: return refuse();
      }
    }
    case "number": case "integer": {
      if (!only(schema, "type", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum")) refuse();
      const above = limit(schema, "exclusiveMinimum");
      const below = limit(schema, "exclusiveMaximum");
      return {
        ...field, ...limits(schema, "minimum", "maximum"), kind: "number", integer: schema.type === "integer",
        ...(above !== undefined && { above }), ...(below !== undefined && { below }),
        initial: typeof given === "number" && Number.isFinite(given) ? String(given) : "",
      };
    }
    case "boolean":
      if (!only(schema, "type")) refuse();
      return { ...field, kind: "boolean", initial: typeof given === "boolean" ? String(given) : "" };
    case "array": {
      const { items } = schema;
      if (!only(schema, "type", "items", "minItems", "maxItems", "uniqueItems") || !isRecord(items)) refuse();
      if (items.type !== undefined && items.type !== "string") refuse();
      if (!only(items, "type", items.enum !== undefined ? "enum" : "anyOf")) refuse();
      const options = items.enum !== undefined ? plainOptions(items.enum) : titledOptions(items.anyOf);
      const bounds = limits(schema, "minItems", "maxItems", true);
      if ((bounds.min ?? 0) > options.length) refuse();
      const initial = Array.isArray(given) ? [...new Set(given.map(value => placeOf(options, value)).filter(Boolean))] : [];
      return { ...field, ...bounds, kind: "choices", options, initial };
    }
    default: return refuse();
  }
}

/** The form's fields in the server's order, or nothing when any part of it can't be drawn and checked as asked. */
export function parseForm(schema: Schema): FormField[] | undefined {
  try {
    if (schema.type !== "object" || !only(schema, "type", "properties", "required", "additionalProperties", "$schema", "$id")) return;
    const properties = schema.properties ?? {};
    const required = schema.required ?? [];
    if (!isRecord(properties) || !Array.isArray(required)) return;
    const names = Object.keys(properties);
    if (names.length > MAX_FIELDS || !required.every(name => typeof name === "string" && Object.hasOwn(properties, name))) return;
    return names.map(name => parseField(name, properties[name], required.includes(name)));
  } catch (error) {
    if (error instanceof Unsupported) return;
    throw error;
  }
}

/** A property's name as words: "order_id" → "Order ID", "shipBy" → "Ship by". */
function words(name: string): string {
  const parts = name.replace(/([a-z\d])([A-Z])/g, "$1 $2").split(/[\s_.-]+/).filter(Boolean)
    .map(part => /^(id|url|sku|zip)$/i.test(part) ? part.toUpperCase() : /^[A-Z\d]+$/.test(part) ? part : part.toLowerCase());
  const line = parts.join(" ");
  return line ? line[0].toUpperCase() + line.slice(1) : name || "Answer";
}

/** What's in each field, by its place in the form: a server's names may be anything. */
export const initialValues = (fields: FormField[]): FieldValue[] => fields.map(field => field.initial);

// ---- Dates and times --------------------------------------------------------------------------------------------------

const two = (n: number) => String(n).padStart(2, "0");
const isoDate = (at: Date) => `${String(at.getFullYear()).padStart(4, "0")}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;

/** "2026-12-28" (also "2026/12/28" and "2026-1-5"), as a real day. Other orders read differently from place to place. */
export function readDate(value: string): Date | undefined {
  const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value.trim());
  if (!match) return;
  const [year, month, day] = match.slice(1).map(Number);
  const at = new Date(2000, month - 1, day);
  at.setFullYear(year, month - 1, day);
  return at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day ? at : undefined;
}

/** "15:30", "3:30 pm" or "3 pm", as hours, minutes and seconds. */
export function readTime(value: string): [number, number, number] | undefined {
  const match = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(?:([ap])\.?m\.?)?$/i.exec(value.trim());
  if (!match) return;
  const [, hours, minutes, seconds, half] = match;
  if (minutes === undefined && !half) return;
  let hour = Number(hours);
  if (half) {
    if (hour < 1 || hour > 12) return;
    hour = hour % 12 + (half.toLowerCase() === "p" ? 12 : 0);
  }
  const [minute, second] = [Number(minutes ?? 0), Number(seconds ?? 0)];
  return hour < 24 && minute < 60 && second < 60 ? [hour, minute, second] : undefined;
}

/** A date and a time as typed, on this device's clock. */
export function readDateTime({ date, time }: DateTime): Date | undefined {
  const day = readDate(date);
  const clock = readTime(time);
  if (!day || !clock) return;
  day.setHours(...clock);
  return day;
}

function localDateTime(value: string): DateTime | undefined {
  if (!/^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}/.test(value)) return;
  const at = new Date(value);
  if (Number.isNaN(+at)) return;
  return { date: isoDate(at), time: `${two(at.getHours())}:${two(at.getMinutes())}${at.getSeconds() ? `:${two(at.getSeconds())}` : ""}` };
}

/** RFC 3339 with this device's offset, so the moment is exact wherever it's read: "2026-12-28T15:30:00-05:00". */
function rfc3339(at: Date): string {
  const offset = -at.getTimezoneOffset();
  const size = Math.abs(offset);
  return `${isoDate(at)}T${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`
    + (offset ? `${offset < 0 ? "-" : "+"}${two(Math.floor(size / 60))}:${two(size % 60)}` : "Z");
}

const longDay = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "short", day: "numeric", year: "numeric" });
const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZoneName: "short" });

/** A typed date or time read back in words, so a slip shows before it's sent: "Monday, Dec 28, 2026 at 3:30 PM EST". */
export function readBack(field: FormField, value: FieldValue): string | undefined {
  if (field.kind === "date" && typeof value === "string") {
    const day = readDate(value);
    return day && longDay.format(day);
  }
  if (field.kind === "date-time" && isDateTime(value)) {
    const at = readDateTime(value);
    return at && `${longDay.format(at)} at ${clock.format(at)}`;
  }
}

// ---- Checking and sending ----------------------------------------------------------------------------------------------

const isDateTime = (value: FieldValue): value is DateTime => typeof value === "object" && !Array.isArray(value);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

const sentenceCase = (line: string) => line && line[0].toUpperCase() + line.slice(1);

/** "from 1 to 100", "1 or more", "more than 0". A library's stand-in for "any whole number" isn't a limit worth saying. */
function range({ min, max, above, below }: Limits & { above?: number; below?: number }): string {
  const low = min !== undefined && min > Number.MIN_SAFE_INTEGER ? min : undefined;
  const high = max !== undefined && max < Number.MAX_SAFE_INTEGER ? max : undefined;
  return (low !== undefined && high !== undefined ? [`from ${low} to ${high}`] : [low !== undefined && `${low} or more`, high !== undefined && `${high} or less`])
    .concat(above !== undefined && `more than ${above}`, below !== undefined && `less than ${below}`).filter(Boolean).join(" and ");
}

/** The limits a person should know before they type: "3 to 50 characters", "From 1 to 100", "Choose 1 or 2". */
export function hintFor(field: FormField): string | undefined {
  switch (field.kind) {
    case "text": {
      const { min = 0, max } = field;
      if (max === undefined) return min > 1 ? `At least ${plural(min, "character")}` : undefined;
      return min === max ? `Exactly ${plural(max, "character")}` : min > 1 ? `${min} to ${plural(max, "character")}` : `Up to ${plural(max, "character")}`;
    }
    case "number": {
      const limits = range(field);
      if (!field.integer) return sentenceCase(limits) || undefined;
      return `A whole number${limits && (limits.startsWith("from") ? " " : ", ")}${limits}`;
    }
    case "choices": {
      const { min = 0, max = Infinity } = field;
      if (max >= field.options.length) return min ? `Choose at least ${min}` : undefined;
      return min === max ? `Choose ${max}` : min ? `Choose ${min} ${max - min === 1 ? "or" : "to"} ${max}` : `Choose up to ${max}`;
    }
  }
}

type Read = { value: FormAnswer[string] } | { problem: string } | undefined;

/** One field's answer, what's wrong with it, or nothing when it was left empty and may be. */
function read(field: FormField, value: FieldValue): Read {
  const empty = (words: string): Read => field.required ? { problem: words } : undefined;
  switch (field.kind) {
    case "text": {
      const raw = String(value);
      if (!raw.trim()) return empty(field.format === "email" ? "Enter an email address." : field.format === "uri" ? "Enter a web address." : "Fill this in.");
      const answer = field.format ? raw.trim() : raw;
      if (field.format === "email" && !/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(answer)) {
        return { problem: "Enter a full email address, like ana@example.com." };
      }
      if (field.format === "uri" && !(/^[a-z][a-z\d+.-]*:\S+$/i.test(answer) && URL.canParse(answer))) {
        return { problem: "Enter a full address, like https://example.com." };
      }
      return wrongLength(field, answer) ?? { value: answer };
    }
    case "date": {
      if (!String(value).trim()) return empty("Enter a date, like 2026-12-28.");
      const day = readDate(String(value));
      if (!day) return { problem: "Enter a real date as year-month-day, like 2026-12-28." };
      return { value: isoDate(day) };
    }
    case "date-time": {
      if (!isDateTime(value)) return;
      if (!value.date.trim() && !value.time.trim()) return empty("Enter a date and a time.");
      if (field.given !== undefined && value.date === field.initial.date && value.time === field.initial.time) return { value: field.given };
      if (!readDate(value.date)) return { problem: "Enter a real date as year-month-day, like 2026-12-28." };
      const at = readDateTime(value);
      if (!at) return { problem: "Enter a time, like 3:30 PM or 15:30." };
      return { value: rfc3339(at) };
    }
    case "number": {
      const raw = String(value).trim();
      if (!raw) return empty("Enter a number.");
      const answer = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(raw) ? Number(raw) : NaN;
      if (!Number.isFinite(answer)) return { problem: "Enter a number, in digits only, like 1200." };
      if (field.integer && !Number.isInteger(answer)) return { problem: "Enter a whole number." };
      if (field.integer && !Number.isSafeInteger(answer)) return { problem: "That number is too large to send exactly." };
      const { min = -Infinity, max = Infinity, above = -Infinity, below = Infinity } = field;
      if (answer < min || answer > max || answer <= above || answer >= below) {
        const limits = range(field);
        return { problem: limits.startsWith("from") ? `Enter a ${field.integer ? "whole " : ""}number ${limits}.` : `Enter ${limits || "a smaller number"}.` };
      }
      return { value: answer };
    }
    case "boolean": return value === "" ? empty("Choose yes or no.") : { value: value === "true" };
    case "choice": {
      const option = value === "" ? undefined : field.options[Number(value)];
      return option ? { value: option.value } : empty("Choose one.");
    }
    case "choices": {
      const places = Array.isArray(value) ? value : [];
      // Nothing picked in a field that may be empty is no answer, whatever the least number is.
      if (!places.length && !field.required) return;
      const { min = 0, max = Infinity } = field;
      if (places.length < min || places.length > max) return { problem: `${hintFor(field)}.` };
      return { value: field.options.filter((_, at) => places.includes(String(at))).map(option => option.value) };
    }
  }
}

function wrongLength({ min = 0, max = Infinity }: Limits, answer: string): Read {
  const length = [...answer].length;
  if (length < min) return { problem: `Enter at least ${plural(min, "character")}. This has ${length}.` };
  if (length > max) return { problem: `Enter at most ${plural(max, "character")}. This has ${length}.` };
}

/** The form as it would be sent, and each field's problem by its place. A field left empty isn't sent. */
export function readAnswers(fields: FormField[], values: FieldValue[]): { answer: FormAnswer; problems: (string | undefined)[] } {
  const reads = fields.map((field, at) => read(field, values[at]));
  return {
    // From entries, so a field named "__proto__" is only a name.
    answer: Object.fromEntries(reads.flatMap((result, at) => result && "value" in result ? [[fields[at].name, result.value]] : [])),
    problems: reads.map(result => result && "problem" in result ? result.problem : undefined),
  };
}
