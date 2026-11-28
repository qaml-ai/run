import assert from "node:assert/strict";
import { test } from "node:test";
import { computeNextScheduleDue, validateScheduleTimeZone } from "../worker/src/schedules.ts";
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
