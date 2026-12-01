import { describe, expect, it } from "vitest";
import { describeCron, describeInterval, describeNext, sameClock, zoneLabel, zoneName } from "@/pages/agent/schedule-text";

describe("schedule text", () => {
  it.each([
    [60, "Every minute"],
    [900, "Every 15 minutes"],
    [3600, "Every hour"],
    [7200, "Every 2 hours"],
    [86400, "Every day"],
    [604800, "Every week"],
    [90, "Every 90 seconds"],
  ])("describes a %s-second interval", (seconds, expected) => {
    expect(describeInterval(seconds)).toBe(expected);
  });

  it.each([
    ["*/15 * * * *", "Every 15 minutes"],
    ["0 * * * *", "Every hour"],
    ["30 */2 * * *", "Every 2 hours at :30"],
    ["0 9 * * *", "Every day at 9:00 AM UTC"],
    ["0 9 * * 1-5", "Weekdays at 9:00 AM UTC"],
    ["0 9 * * 1", "Every Monday at 9:00 AM UTC"],
    ["0 9 * * 1,4", "Mondays and Thursdays at 9:00 AM UTC"],
    ["0 9,17 * * *", "Every day at 9:00 AM and 5:00 PM UTC"],
    ["0 9 1 * *", "Monthly on the 1st at 9:00 AM UTC"],
    ["0 9 * 1 *", undefined],
    ["0 9 1-7 * 1", undefined],
  ])("describes the cron expression %s", (expression, expected) => {
    expect(describeCron(expression)).toBe(expected);
  });

  it("uses UTC when no time zone is set", () => {
    expect(zoneLabel(undefined)).toBe("UTC");
  });

  it.each([
    ["2026-11-27T15:30:00Z", "UTC", "Fri, Nov 27 · 3:30 PM UTC"],
    ["2026-11-28T09:00:00Z", "UTC", "Sat, Nov 28 · 9:00 AM UTC"],
    ["2026-12-07T09:00:00Z", "UTC", "Mon, Dec 7 · 9:00 AM UTC"],
    ["2026-12-07T09:00:00Z", "America/Chicago", "Mon, Dec 7 · 3:00 AM CST"],
    ["2026-12-07T15:00:00Z", "America/New_York", "Mon, Dec 7 · 10:00 AM EST"],
    ["2027-01-04T09:00:00Z", "UTC", "Mon, Jan 4, 2027 · 9:00 AM UTC"],
  ])("always gives the next run at %s its date and zone (%s)", (at, zone, expected) => {
    const now = Date.parse("2026-11-27T12:00:00Z");
    expect(describeNext(Date.parse(at), zone, now)).toBe(expected);
  });

  it("tells zones on the same clock from zones on another", () => {
    const at = Date.parse("2026-12-07T09:00:00Z");
    expect(sameClock("America/Chicago", "America/Chicago", at)).toBe(true);
    // A link to the same zone, so it can never drift: two real cities can, when tz rules change.
    expect(sameClock("America/Chicago", "US/Central", at)).toBe(true);
    expect(sameClock("America/Chicago", "UTC", at)).toBe(false);
  });

  it("names a zone without its city", () => {
    expect(zoneName("UTC")).toBe("UTC");
    expect(zoneName("America/New_York")).toBe("Eastern Time");
  });
});
