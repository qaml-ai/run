import assert from "node:assert/strict";
import { test } from "node:test";
import { computeNextScheduleDue, validateCronExpression, validateScheduleTimeZone } from "../worker/src/schedules.ts";
import { ApiError } from "../worker/src/types.ts";

function next(cron: string, from: string, timeZone?: string): string {
  return new Date(computeNextScheduleDue(null, cron, Date.parse(from), timeZone)).toISOString();
}

test("cron remains UTC by default; intervals retain elapsed-time semantics", () => {
  assert.equal(next("0 8 * * *", "2026-01-12T07:59:00Z"), "2026-01-12T08:00:00.000Z");
  const from = Date.parse("2026-03-08T07:59:30Z");
  assert.equal(computeNextScheduleDue(120, null, from, "America/Chicago"), from + 120_000);
});

test("Chicago weekday schedules use CST in January and November and CDT in July", () => {
  for (const [from, due] of [
    ["2026-01-12T13:59:00Z", "2026-01-12T14:00:00.000Z"],
    ["2026-11-02T13:59:00Z", "2026-11-02T14:00:00.000Z"],
    ["2026-07-06T12:59:00Z", "2026-07-06T13:00:00.000Z"],
    // Friday after the scheduled minute skips the weekend, including offset changes.
    ["2026-03-06T14:00:00Z", "2026-03-09T13:00:00.000Z"],
    ["2026-10-30T13:00:00Z", "2026-11-02T14:00:00.000Z"],
  ]) {
    assert.equal(next("0 8 * * 1-5", from!, "America/Chicago"), due);
  }
});

test("daily Chicago schedules stay at 08:00 through both DST transitions", () => {
  assert.equal(next("0 8 * * *", "2026-03-07T14:00:00Z", "America/Chicago"), "2026-03-08T13:00:00.000Z");
  assert.equal(next("0 8 * * *", "2026-10-31T13:00:00Z", "America/Chicago"), "2026-11-01T14:00:00.000Z");
});

test("weekly Chicago schedules search a local week across both DST transitions", () => {
  assert.equal(next("0 8 * * 1", "2026-10-26T13:00:00Z", "America/Chicago"), "2026-11-02T14:00:00.000Z");
  assert.equal(next("0 8 * * 1", "2026-03-02T14:00:00Z", "America/Chicago"), "2026-03-09T13:00:00.000Z");
  assert.equal(next("0 8 * * 1", "2026-10-26T08:00:00Z"), "2026-11-02T08:00:00.000Z");
});

test("cron uses local minute, day, month and weekday at timezone date boundaries", () => {
  assert.equal(next("0 0 1 7 3", "2026-07-01T00:00:00Z", "America/Chicago"), "2026-07-01T05:00:00.000Z");
  assert.equal(next("0 8 * * *", "2026-07-06T02:14:00Z", "Asia/Kathmandu"), "2026-07-06T02:15:00.000Z");
});

test("DST skipped times do not fire; repeated local times are distinct instants", () => {
  assert.equal(next("30 2 * * *", "2026-03-08T07:59:00Z", "America/Chicago"), "2026-03-09T07:30:00.000Z");
  assert.equal(next("30 1 * * *", "2026-11-01T06:29:00Z", "America/Chicago"), "2026-11-01T06:30:00.000Z");
  assert.equal(next("30 1 * * *", "2026-11-01T06:30:00Z", "America/Chicago"), "2026-11-01T07:30:00.000Z");
});

test("invalid timezone values are rejected with HTTP 400", () => {
  for (const value of ["Not/A_Timezone", "", "   ", 1, null]) {
    assert.throws(() => validateScheduleTimeZone(value), (error: unknown) =>
      error instanceof ApiError && error.status === 400 && error.code === "invalid_request");
  }
  assert.equal(validateScheduleTimeZone(undefined), undefined);
  assert.equal(validateScheduleTimeZone("America/Chicago"), "America/Chicago");
  assert.throws(() => computeNextScheduleDue(null, "0 8 * * *", Date.now(), "Invalid/Zone"), ApiError);
});

test("monthly, yearly, and leap-day cron expressions search beyond 7 days", () => {
  // Monthly on the 1st at 00:00 UTC
  assert.equal(next("0 0 1 * *", "2026-01-01T00:00:00Z"), "2026-02-01T00:00:00.000Z");
  assert.equal(next("0 0 1 * *", "2026-01-15T12:30:00Z"), "2026-02-01T00:00:00.000Z");
  // Monthly on the 31st skips shorter months (Feb -> Mar)
  assert.equal(next("0 0 31 * *", "2026-02-01T00:00:00Z"), "2026-03-31T00:00:00.000Z");
  // Monthly in an IANA timezone across DST
  assert.equal(next("0 9 1 * *", "2026-03-01T15:00:00Z", "America/Chicago"), "2026-04-01T14:00:00.000Z");
  // Leap day across 4 years (UTC and timezone)
  assert.equal(next("0 0 29 2 *", "2024-02-29T00:00:00Z"), "2028-02-29T00:00:00.000Z");
  assert.equal(next("0 0 29 2 *", "2026-03-01T00:00:00Z", "America/Chicago"), "2028-02-29T06:00:00.000Z");
  // Leap day across non-leap century boundary (2096 -> 2104)
  assert.equal(next("0 0 29 2 *", "2096-02-29T00:00:00Z"), "2104-02-29T00:00:00.000Z");
});

test("cron fields support range steps, min-anchored */n, Sunday 7->0, and DOM/DOW OR semantics", () => {
  // Range with step: 1-10/2 -> 1, 3, 5, 7, 9
  assert.equal(next("1-10/2 0 * * *", "2026-01-01T00:00:00Z"), "2026-01-01T00:01:00.000Z");
  assert.equal(next("1-10/2 0 * * *", "2026-01-01T00:01:00Z"), "2026-01-01T00:03:00.000Z");
  assert.equal(next("1-10/2 0 * * *", "2026-01-01T00:09:00Z"), "2026-01-02T00:01:00.000Z");

  // */2 on day-of-month is anchored at 1 (1, 3, 5, ...), not 0 (2, 4, 6, ...)
  assert.equal(next("0 0 */2 * *", "2026-01-01T00:00:00Z"), "2026-01-03T00:00:00.000Z");
  // */2 on month is anchored at 1 (1, 3, 5, 7, 9, 11), not 0
  assert.equal(next("0 0 1 */2 *", "2026-01-01T00:00:00Z"), "2026-03-01T00:00:00.000Z");

  // Sunday 7 maps to 0 (2026-01-04 is Sunday)
  assert.equal(next("0 9 * * 7", "2026-01-03T09:00:00Z"), "2026-01-04T09:00:00.000Z");
  assert.equal(next("0 9 * * 5-7", "2026-01-03T09:00:00Z"), "2026-01-04T09:00:00.000Z");

  // Standard cron ORs day-of-month and day-of-week when both are restricted.
  // 2026-01-05 is Monday (matches dow=1); 2026-01-15 is Thursday (matches dom=15).
  assert.equal(next("0 0 15 * 1", "2026-01-04T00:00:00Z"), "2026-01-05T00:00:00.000Z");
  assert.equal(next("0 0 15 * 1", "2026-01-12T00:00:00Z"), "2026-01-15T00:00:00.000Z");
  // Feb 31 OR Mondays in Feb -> matches first Monday in Feb 2026 (Feb 2)
  assert.equal(next("0 0 31 2 1", "2026-02-01T00:00:00Z"), "2026-02-02T00:00:00.000Z");

  // Wildcard steps (*/1, */n) keep DOM_STAR/DOW_STAR AND semantics instead of triggering OR matching.
  // 2026-01-05 is Monday; next Monday is 2026-01-12 (NOT 2026-01-06).
  assert.equal(next("0 0 */1 * 1", "2026-01-05T00:00:00Z"), "2026-01-12T00:00:00.000Z");
  // */2 (odd DOM) AND Monday: Jan 5 is Mon(5), Jan 12 is Mon(12, even -> skipped), Jan 19 is Mon(19, odd).
  assert.equal(next("0 0 */2 * 1", "2026-01-05T00:00:00Z"), "2026-01-19T00:00:00.000Z");
  // Specific DOM AND wildcard-step DOW (*/2 = Sun/Tue/Thu/Sat): 2026-01-15 is Thu (dow=4 -> matches),
  // 2026-02-15 is Sun (dow=0 -> matches), 2026-03-15 is Sun (dow=0 -> matches),
  // 2026-04-15 is Wed (dow=3 -> skipped), 2026-05-15 is Fri (dow=5 -> skipped), 2026-06-15 is Mon (dow=1 -> skipped),
  // 2026-07-15 is Wed (skipped), 2026-08-15 is Sat (dow=6 -> matches).
  assert.equal(next("0 0 15 * */2", "2026-03-15T00:00:00Z"), "2026-08-15T00:00:00.000Z");
});

test("annual schedules on DST transition days preserve skipped/repeated semantics", () => {
  // 2026-11-01 01:30 occurs twice in America/Chicago (06:30Z CDT and 07:30Z CST).
  assert.equal(next("30 1 1 11 *", "2026-11-01T06:30:00Z", "America/Chicago"), "2026-11-01T07:30:00.000Z");
  // 2026-03-08 02:30 is skipped in America/Chicago; next occurrence is 2027-03-08 02:30 CST (08:30Z).
  assert.equal(next("30 2 8 3 *", "2026-03-08T07:00:00Z", "America/Chicago"), "2027-03-08T08:30:00.000Z");
});

test("invalid and impossible cron expressions are rejected with HTTP 400", () => {
  const invalidExprs = [
    "",
    "   ",
    "@daily",
    "* * * *",
    "* * * * * *",
    "*/0 * * * *",
    "1-10/0 * * * *",
    "0 9 * * MON-FRI",
    "60 * * * *",
    "0 24 * * *",
    "0 0 0 * *",
    "0 0 32 * *",
    "0 0 * 0 *",
    "0 0 * 13 *",
    "0 0 * * 8",
    "0 10-5 * * *",
    "0 1,,2 * * *",
    "0 1/2/3 * * *",
    "0 0 31 2 *",
    "0 0 30 2 *",
    "0 0 31 4 *",
  ];
  for (const expr of invalidExprs) {
    assert.throws(
      () => validateCronExpression(expr),
      (error: unknown) => error instanceof ApiError && error.status === 400 && error.code === "invalid_request",
      `expected 400 invalid_request for ${JSON.stringify(expr)}`,
    );
    assert.throws(
      () => computeNextScheduleDue(null, expr, Date.parse("2026-01-01T00:00:00Z")),
      (error: unknown) => error instanceof ApiError && error.status === 400 && error.code === "invalid_request",
      `expected computeNextScheduleDue to reject ${JSON.stringify(expr)}`,
    );
  }
});
