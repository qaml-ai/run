import { describe, expect, it } from "vitest";
import { isValidTimeZone, nextCronRun, parseCron } from "@/pages/agent/cron";

// Load the worker scheduler at runtime so console typechecking does not pull in Cloudflare types.
const workerSchedulesPath = new URL("../../v2/worker/src/schedules.ts", import.meta.url).pathname;
const { computeNextScheduleDue, validateCronExpression, validateScheduleTimeZone } = await import(workerSchedulesPath) as {
  computeNextScheduleDue: (intervalSeconds: null, expr: string, fromMs: number, timeZone?: string) => number;
  validateCronExpression: (expr: string) => string;
  validateScheduleTimeZone: (timeZone: string) => string;
};

describe("parseCron", () => {
  it("sorts and deduplicates lists, ranges and steps and marks wildcard list items", () => {
    const expr = "  45,1-6/2,5,55/2,45\t18,6-10/2,6 */10,2 12,2-6/2,4 */3,7,1,6  ";
    expect(parseCron(expr)).toEqual({
      minutes: [1, 3, 5, 45, 55, 57, 59],
      hours: [6, 8, 10, 18],
      days: [1, 2, 11, 21, 31],
      months: [2, 4, 6, 12],
      weekdays: [0, 1, 3, 6],
      dayWildcard: true,
      weekdayWildcard: true,
    });
  });

  it("keeps explicit ranges restricted even when they include every value", () => {
    expect(parseCron("0 0 1-31 * 0-7")).toMatchObject({
      weekdays: [0, 1, 2, 3, 4, 5, 6],
      dayWildcard: false,
      weekdayWildcard: false,
    });
  });

  it.each([
    "", "0 9 * *", "60 * * * *", "* * 31 2 *", "a b c d e",
    "*/0 * * * *", "0 10-5 * * *", "0 1,,2 * * *", "0 1/2/3 * * *", "0 9 * * MON-FRI",
  ])("rejects invalid expressions (%j)", (expr) => {
    expect(() => validateCronExpression(expr)).toThrow();
    expect(parseCron(expr)).toBeNull();
    expect(nextCronRun(expr, Date.UTC(2026, 0, 1))).toBeNull();
  });
});

describe("isValidTimeZone", () => {
  it.each(["UTC", "America/Chicago", "Asia/Kathmandu"])("accepts %s as the worker does", (timeZone) => {
    expect(validateScheduleTimeZone(timeZone)).toBe(timeZone);
    expect(isValidTimeZone(timeZone)).toBe(true);
  });

  it.each(["Invalid/Zone", "", "   ", " America/Chicago "])("rejects invalid zones (%j)", (timeZone) => {
    expect(() => validateScheduleTimeZone(timeZone)).toThrow();
    expect(isValidTimeZone(timeZone)).toBe(false);
    expect(nextCronRun("0 9 * * *", Date.UTC(2026, 0, 1), timeZone)).toBeNull();
  });
});

describe("nextCronRun", () => {
  it("finds 09:00 UTC today or tomorrow", () => {
    expect(nextCronRun("0 9 * * *", Date.UTC(2026, 0, 9, 8, 59))).toBe(Date.UTC(2026, 0, 9, 9));
    expect(nextCronRun("0 9 * * *", Date.UTC(2026, 0, 9, 9))).toBe(Date.UTC(2026, 0, 10, 9));
  });

  it("jumps from Friday morning to Monday for a weekday schedule", () => {
    expect(nextCronRun("0 9 * * 1-5", Date.UTC(2026, 0, 9, 10))).toBe(Date.UTC(2026, 0, 12, 9));
  });

  it("finds the next quarter hour strictly after the current minute", () => {
    expect(nextCronRun("*/15 * * * *", Date.UTC(2026, 0, 1, 12, 14, 59))).toBe(Date.UTC(2026, 0, 1, 12, 15));
    expect(nextCronRun("*/15 * * * *", Date.UTC(2026, 0, 1, 12, 15))).toBe(Date.UTC(2026, 0, 1, 12, 30));
    expect(nextCronRun("*/15 * * * *", Date.UTC(2026, 0, 1, 12, 15, 59))).toBe(Date.UTC(2026, 0, 1, 12, 30));
  });

  it("runs at 15:00 UTC for a Monday 09:00 schedule in Chicago in winter", () => {
    expect(nextCronRun("0 9 * * 1", Date.UTC(2026, 0, 12, 14, 59), "America/Chicago"))
      .toBe(Date.UTC(2026, 0, 12, 15));
  });

  it("skips spring-forward 02:30 in New York", () => {
    expect(nextCronRun("30 2 * * *", Date.UTC(2026, 2, 8, 6, 59), "America/New_York"))
      .toBe(Date.UTC(2026, 2, 9, 6, 30));
  });

  it("finds both occurrences of fall-back 01:30 in New York", () => {
    const firstRun = Date.UTC(2026, 10, 1, 5, 30);
    expect(nextCronRun("30 1 * * *", Date.UTC(2026, 10, 1, 5, 29), "America/New_York")).toBe(firstRun);
    expect(nextCronRun("30 1 * * *", firstRun, "America/New_York")).toBe(Date.UTC(2026, 10, 1, 6, 30));
  });

  it("treats Sunday 7 and 0 alike", () => {
    const from = Date.UTC(2026, 0, 3);
    expect(nextCronRun("0 0 * * 7", from)).toBe(Date.UTC(2026, 0, 4));
    expect(nextCronRun("0 0 * * 7", from)).toBe(nextCronRun("0 0 * * 0", from));
  });

  it("matches the 13th or a Friday when both day fields are restricted", () => {
    expect(nextCronRun("0 0 13 * 5", Date.UTC(2026, 0, 8))).toBe(Date.UTC(2026, 0, 9));
    expect(nextCronRun("0 0 13 * 5", Date.UTC(2026, 0, 12))).toBe(Date.UTC(2026, 0, 13));
    expect(nextCronRun("0 0 31 2 1", Date.UTC(2026, 1, 1))).toBe(Date.UTC(2026, 1, 2));
  });

  it("requires both day fields to match when either one uses a wildcard step", () => {
    expect(nextCronRun("0 0 */2 * 1", Date.UTC(2026, 0, 5))).toBe(Date.UTC(2026, 0, 19));
    expect(nextCronRun("0 0 15 * */2", Date.UTC(2026, 2, 15))).toBe(Date.UTC(2026, 7, 15));
  });

  it("finds a leap day eight years out across a century boundary", () => {
    expect(nextCronRun("0 0 29 2 *", Date.UTC(2096, 1, 29))).toBe(Date.UTC(2104, 1, 29));
  });

  it.each([undefined, "America/Chicago"])("returns null when the search is exhausted (%s)", (timeZone) => {
    const expr = "0 0 29 2 */7";
    const from = Date.UTC(2032, 1, 29, 12);
    expect(parseCron(expr)).not.toBeNull();
    expect(() => computeNextScheduleDue(null, expr, from, timeZone)).toThrow();
    expect(nextCronRun(expr, from, timeZone)).toBeNull();
  });
});

describe("worker parity", () => {
  const fromTimes = [
    Date.UTC(2026, 0, 9, 10, 15, 30),
    Date.UTC(2026, 2, 8, 6, 59),
    Date.UTC(2026, 6, 1, 0, 0, 59),
    Date.UTC(2026, 10, 1, 5, 30),
    Date.UTC(2096, 1, 29, 12),
  ];
  const zones = [undefined, "UTC", "America/Chicago", "America/New_York", "Asia/Kathmandu"];

  it.each([
    "0 9 * * *",
    "0 9 * * 1-5",
    "*/15 * * * *",
    "30 2 * * *",
    "30 1 1 11 *",
    "0 0 * * 5-7",
    "0 0 13 * 5",
    "0 0 31 2 1",
    "0 0 */2 * 1",
    "0 0 15 * */2",
    "0 0 29 2 *",
    "0 0 31 * *",
    "0 0 1 */2 *",
    "45,1-6/2,5,55/2 18,6-10/2 */10,2 12,2-6/2 */3,7,1",
  ])("matches the worker for %j", (expr) => {
    for (const from of fromTimes) {
      for (const zone of zones) {
        expect(nextCronRun(expr, from, zone), `${new Date(from).toISOString()} in ${zone ?? "default UTC"}`)
          .toBe(computeNextScheduleDue(null, expr, from, zone));
      }
    }
  });
});
