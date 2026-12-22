import { afterEach, describe, expect, it, vi } from "vitest";
import { hintFor, initialValues, parseForm, readAnswers, readBack, type FieldValue, type FormField } from "@/pages/sessions/session/form-fields";

const form = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });
const one = (schema: unknown, required = false) => parseForm(form({ field: schema }, required ? ["field"] : []))?.[0];
const read = (field: FormField, value: FieldValue) => {
  const { answer, problems } = readAnswers([field], [value]);
  return problems[0] ?? answer.field;
};

afterEach(() => void vi.unstubAllEnvs());

describe("the fields a form can have", () => {
  it.each([
    [{ type: "string", title: "Order", description: "From the receipt", default: "51302" }, { kind: "text", label: "Order", description: "From the receipt", initial: "51302" }],
    [{ type: "string", maxLength: 500 }, { kind: "text", max: 500, long: true }],
    [{ type: "string", format: "email", pattern: "^.+@.+$" }, { kind: "text", format: "email" }],
    [{ type: "string", format: "uri" }, { kind: "text", format: "uri" }],
    [{ type: "string", format: "date", default: "2026-12-28" }, { kind: "date", initial: "2026-12-28" }],
    [{ type: "string", format: "date-time" }, { kind: "date-time", initial: { date: "", time: "" } }],
    [{ type: "number", minimum: 0, maximum: 1, default: 0.5 }, { kind: "number", integer: false, min: 0, max: 1, initial: "0.5" }],
    [{ type: "integer", exclusiveMinimum: 0 }, { kind: "number", integer: true, above: 0, initial: "" }],
    [{ type: "boolean", default: false }, { kind: "boolean", initial: "false" }],
    [{ type: "string", enum: ["low", "high"], default: "high" }, { kind: "choice", options: [{ value: "low", label: "low" }, { value: "high", label: "high" }], initial: "1" }],
    [{ type: "string", enum: ["a", "b"], enumNames: ["First", "Second"] }, { kind: "choice", options: [{ value: "a", label: "First" }, { value: "b", label: "Second" }] }],
    [{ type: "string", oneOf: [{ const: "#f00", title: "Red" }, { const: "#0f0", title: "Green" }] }, { kind: "choice", options: [{ value: "#f00", label: "Red" }, { value: "#0f0", label: "Green" }] }],
    [{ type: "array", items: { type: "string", enum: ["a", "b"] }, default: ["b"], minItems: 1 }, { kind: "choices", min: 1, initial: ["1"] }],
    [{ type: "array", items: { anyOf: [{ const: "a", title: "First" }] }, maxItems: 1 }, { kind: "choices", max: 1, options: [{ value: "a", label: "First" }] }],
  ])("reads %j", (schema, field) => {
    expect(one(schema)).toMatchObject({ name: "field", required: false, ...field });
  });

  it("marks what's required and names a field from its key when it has no title", () => {
    const fields = parseForm(form({ order_id: { type: "string" }, shipBy: { type: "string" } }, ["shipBy"]))!;
    expect(fields.map(({ label, required }) => [label, required])).toEqual([["Order ID", false], ["Ship by", true]]);
  });

  it("ignores a default that isn't one of the answers", () => {
    expect(one({ type: "integer", default: "7" })).toMatchObject({ initial: "" });
    expect(one({ type: "string", enum: ["a"], default: "z" })).toMatchObject({ initial: "" });
    expect(one({ type: "array", items: { type: "string", enum: ["a"] }, default: ["a", "z", "a"] })).toMatchObject({ initial: ["0"] });
  });

  it("allows a form with nothing to fill in", () => expect(parseForm({ type: "object", properties: {} })).toEqual([]));

  it.each([
    ["a nested object", { type: "object", properties: {} }],
    ["a list of anything", { type: "array", items: { type: "string" } }],
    ["a list of numbers", { type: "array", items: { type: "integer", enum: [1] } }],
    ["a pattern of its own", { type: "string", pattern: "^A" }],
    ["an unknown format", { type: "string", format: "ipv4" }],
    ["two types", { type: ["string", "null"] }],
    ["no type", { title: "Anything" }],
    ["choices that aren't text", { type: "string", enum: ["a", 1] }],
    ["no choices", { type: "string", enum: [] }],
    ["names that don't match the choices", { type: "string", enum: ["a", "b"], enumNames: ["A"] }],
    ["a rule it can't check", { type: "number", multipleOf: 5 }],
    ["limits that can't be met", { type: "string", minLength: 5, maxLength: 2 }],
    ["more choices than there are", { type: "array", items: { type: "string", enum: ["a"] }, minItems: 2 }],
    ["a limit that isn't a number", { type: "string", maxLength: "9" }],
    ["not a schema", "string"],
  ])("refuses the whole form for %s", (_, schema) => {
    expect(parseForm(form({ name: { type: "string" }, field: schema }))).toBeUndefined();
  });

  it.each([
    { type: "array" }, { type: "object", properties: [] }, form({}, ["missing"]), { ...form({}), allOf: [] },
    { ...form({}), if: {} }, form(Object.fromEntries(Array.from({ length: 51 }, (_, at) => [`f${at}`, { type: "string" }]))),
  ])("refuses a form it can't read: %#", schema => expect(parseForm(schema)).toBeUndefined());
});

describe("answers", () => {
  it.each<[string, unknown, FieldValue, unknown]>([
    ["text as typed", { type: "string" }, " two words ", " two words "],
    ["an email, trimmed", { type: "string", format: "email" }, " ana@example.com ", "ana@example.com"],
    ["a web address", { type: "string", format: "uri" }, "https://example.com/a?b=1", "https://example.com/a?b=1"],
    ["a date in other writing", { type: "string", format: "date" }, "2026/1/5", "2026-01-05"],
    ["a decimal", { type: "number" }, "-12.50", -12.5],
    ["a whole number", { type: "integer" }, "1200", 1200],
    ["zero", { type: "integer" }, "0", 0],
    ["no", { type: "boolean" }, "false", false],
    ["a choice's value", { type: "string", oneOf: [{ const: "x1", title: "Express" }] }, "0", "x1"],
    ["choices in the server's order", { type: "array", items: { type: "string", enum: ["a", "b", "c"] } }, ["2", "0"], ["a", "c"]],
  ])("sends %s", (_, schema, value, answer) => expect(read(one(schema, true)!, value)).toEqual(answer));

  it.each<[unknown, FieldValue, string]>([
    [{ type: "string" }, "  ", "Fill this in."],
    [{ type: "string", format: "email" }, "", "Enter an email address."],
    [{ type: "string", format: "email" }, "ana@example", "Enter a full email address, like ana@example.com."],
    [{ type: "string", format: "uri" }, "example.com", "Enter a full address, like https://example.com."],
    [{ type: "string", format: "date" }, "", "Enter a date, like 2026-12-28."],
    [{ type: "string", format: "date" }, "2026-02-30", "Enter a real date as year-month-day, like 2026-12-28."],
    [{ type: "string", format: "date" }, "12/28/2026", "Enter a real date as year-month-day, like 2026-12-28."],
    [{ type: "string", format: "date-time" }, { date: "", time: "" }, "Enter a date and a time."],
    [{ type: "string", format: "date-time" }, { date: "2026-12-28", time: "" }, "Enter a time, like 3:30 PM or 15:30."],
    [{ type: "string", minLength: 3 }, "ab", "Enter at least 3 characters. This has 2."],
    [{ type: "string", maxLength: 2 }, "👍👍👍", "Enter at most 2 characters. This has 3."],
    [{ type: "number" }, "1,200", "Enter a number, in digits only, like 1200."],
    [{ type: "number" }, "", "Enter a number."],
    [{ type: "integer" }, "1.5", "Enter a whole number."],
    [{ type: "integer" }, "9007199254740993", "That number is too large to send exactly."],
    [{ type: "integer", minimum: 1, maximum: 10 }, "11", "Enter a whole number from 1 to 10."],
    [{ type: "number", exclusiveMinimum: 0 }, "0", "Enter more than 0."],
    [{ type: "number", maximum: 5 }, "6", "Enter 5 or less."],
    [{ type: "boolean" }, "", "Choose yes or no."],
    [{ type: "string", enum: ["a"] }, "", "Choose one."],
    [{ type: "array", items: { type: "string", enum: ["a", "b", "c"] }, minItems: 1, maxItems: 2 }, ["0", "1", "2"], "Choose 1 or 2."],
  ])("says what's wrong with %j given %j", (schema, value, problem) => expect(read(one(schema, true)!, value)).toBe(problem));

  it("leaves out optional fields left empty, and says when a needed list is empty", () => {
    const fields = parseForm(form({
      a: { type: "string", minLength: 3 }, b: { type: "integer", minimum: 1 }, c: { type: "boolean" }, d: { type: "string", enum: ["x"] },
      e: { type: "array", items: { type: "string", enum: ["x"] }, minItems: 1 }, f: { type: "string", format: "date-time" },
    }))!;
    expect(readAnswers(fields, initialValues(fields))).toEqual({ answer: {}, problems: Array(6).fill(undefined) });
    const list = one({ type: "array", items: { type: "string", enum: ["x"] } }, true)!;
    expect(read(list, [])).toEqual([]);
  });

  it("keeps any name a server gives a field", () => {
    const fields = parseForm(form(JSON.parse('{ "__proto__": { "type": "string" }, "constructor": { "type": "string" } }')))!;
    const { answer } = readAnswers(fields, ["one", "two"]);
    expect(JSON.stringify(answer)).toBe('{"__proto__":"one","constructor":"two"}');
  });

  it("sends a time with this device's offset, and an untouched default as it came", () => {
    vi.stubEnv("TZ", "America/New_York");
    const field = one({ type: "string", format: "date-time" }, true)!;
    expect(read(field, { date: "2026-12-28", time: "3:30 pm" })).toBe("2026-12-28T15:30:00-05:00");
    expect(read(field, { date: "2026-07-01", time: "00:05" })).toBe("2026-07-01T00:05:00-04:00");
    const given = one({ type: "string", format: "date-time", default: "2026-12-28T20:30:00.250Z" }, true)!;
    expect(given).toMatchObject({ initial: { date: "2026-12-28", time: "15:30" } });
    expect(read(given, initialValues([given])[0])).toBe("2026-12-28T20:30:00.250Z");
    vi.stubEnv("TZ", "UTC");
    expect(read(field, { date: "2026-12-28", time: "15:30" })).toBe("2026-12-28T15:30:00Z");
  });
});

it("reads a typed date and time back in words", () => {
  expect(readBack(one({ type: "string", format: "date" })!, "2026-12-28")).toBe("Monday, Dec 28, 2026");
  const field = one({ type: "string", format: "date-time" })!;
  expect(readBack(field, { date: "2026-12-28", time: "3 PM" })).toMatch(/^Monday, Dec 28, 2026 at 3:00 PM \S+$/);
  expect(readBack(field, { date: "2026-12-28", time: "" })).toBeUndefined();
});

it.each([
  [{ type: "string", minLength: 3, maxLength: 50 }, "3 to 50 characters"],
  [{ type: "string", maxLength: 50 }, "Up to 50 characters"],
  [{ type: "string", minLength: 1 }, undefined],
  [{ type: "integer", minimum: 1, maximum: 100 }, "A whole number from 1 to 100"],
  [{ type: "integer", minimum: -9007199254740991, maximum: 9007199254740991 }, "A whole number"],
  [{ type: "integer", minimum: 1 }, "A whole number, 1 or more"],
  [{ type: "number", minimum: 0, exclusiveMaximum: 1 }, "0 or more and less than 1"],
  [{ type: "number" }, undefined],
  [{ type: "array", items: { type: "string", enum: ["a", "b", "c", "d"] }, minItems: 1, maxItems: 3 }, "Choose 1 to 3"],
  [{ type: "array", items: { type: "string", enum: ["a", "b"] }, maxItems: 1 }, "Choose up to 1"],
])("hints at the limits of %j", (schema, hint) => expect(hintFor(one(schema)!)).toBe(hint));
