import { expect, it } from "vitest";
import { rangeWindow } from "@/lib/home-state";
import {
  formatAgo, formatChange, formatClock, formatCount, formatDayLabel, formatDayRange, formatElapsed,
  formatHourSpan, formatPercent, formatRunCost, formatSpend,
} from "@/lib/time-words";

const dec = (d: number, h = 0, m = 0) => +new Date(2026, 11, d, h, m);
const now = dec(14, 15, 5);

it("uses local day boundaries for the range and comparison", () => {
  expect(rangeWindow("today", now)).toEqual({
    days: ["2026-12-14"], label: "Today", dates: "Dec 14",
    since: dec(14), until: now, prevSince: dec(13), prevUntil: dec(13, 15, 5),
  });
  expect(rangeWindow("7d", now)).toMatchObject({
    dates: "Dec 8–14", label: "Last 7 days", since: dec(8), until: now, prevSince: dec(1), prevUntil: dec(7, 15, 5),
  });
  expect(rangeWindow("30d", now)).toMatchObject({
    dates: "Nov 15–Dec 14", label: "Last 30 days", since: dec(-15), until: now, prevSince: dec(-45), prevUntil: dec(-16, 15, 5),
  });
  for (const invalid of ["2026-12-07", "2026-12-15", "2026-12-9", "invalid"]) {
    expect(rangeWindow("7d", now, invalid)).toEqual(rangeWindow("7d", now));
  }
  expect(rangeWindow("7d", now, "2026-12-12")).toMatchObject({
    since: dec(12), until: dec(13), prevSince: dec(5), prevUntil: dec(6), dates: "Dec 8–14",
  });
  expect(rangeWindow("today", now, "2026-12-14")).toMatchObject({
    since: dec(14), until: now, prevSince: dec(7), prevUntil: dec(7, 15, 5),
  });
});

it.each([7, 30, 90] as const)("compares %s days through local noon on both final days", days => {
  const { since, until, prevSince, prevUntil } = rangeWindow(`${days}d`, dec(17, 12));
  expect([since, until]).toEqual([dec(18 - days), dec(17, 12)]);
  expect([prevSince, prevUntil]).toEqual([dec(18 - 2 * days), dec(17 - days, 12)]);
});

it.each([[2, 8], [10, 1]])("walks local midnights across DST in month %s", (month, day) => {
  const date = (offset: number) => +new Date(2026, month, day + offset);
  const long = rangeWindow("90d", date(44));
  expect(long.days).toHaveLength(90);
  expect(long.days.map(day => +new Date(day + "T00:00:00"))).toEqual(Array.from({ length: 90 }, (_, i) => date(i - 45)));
  expect(long).toMatchObject({ since: date(-45), until: date(44), prevSince: date(-135), prevUntil: date(-46) });
  const window = rangeWindow("7d", date(3), month === 2 ? "2026-03-08" : "2026-11-01");
  expect(window.days).toHaveLength(7);
  expect(new Set(window.days).size).toBe(7);
  expect(window).toMatchObject({ since: date(0), until: date(1), prevSince: date(-7), prevUntil: date(-6) });
});

it("formats local clocks, dates and buckets without repeating AM or PM", () => {
  expect(formatClock(now)).toBe("3:05 PM");
  expect(formatHourSpan(dec(12, 10), dec(12, 11))).toBe("10–11 AM");
  expect(formatHourSpan(dec(12, 11), dec(12, 12))).toBe("11 AM–12 PM");
  expect(formatHourSpan(dec(12, 12), dec(12, 13))).toBe("12–1 PM");
  expect(formatHourSpan(dec(12, 10, 15), dec(12, 10, 30))).toBe("10:15–10:30 AM");
  expect(formatDayLabel("2026-12-14", now)).toBe("Today");
  expect(formatDayLabel(new Date(dec(12)), now)).toBe("Dec 12");
  expect(formatDayLabel("2025-12-12", now)).toBe("Dec 12, 2025");
  expect(formatDayRange("2026-12-28", "2027-01-03")).toBe("Dec 28, 2026–Jan 3, 2027");
});

it("uses short elapsed words up to a week, then a date", () => {
  expect(formatAgo(now - 9999, now)).toBe("just now");
  for (const [s, expected] of [[10, "10 sec"], [45, "45 sec"], [420, "7 min"], [10800, "3 hr"], [86400, "1 day"], [172800, "2 days"]] as const) {
    expect(formatElapsed(s * 1000)).toBe(expected);
    expect(formatAgo(now - s * 1000, now)).toBe(expected + " ago");
  }
  expect(formatAgo(dec(3), now)).toBe("Dec 3");
  expect(formatAgo(new Date(2025, 11, 3), now)).toBe("Dec 3, 2025");
});

it("keeps price precision, grouping and comparisons consistent", () => {
  expect(formatSpend(1846.2)).toBe("$1,846.20");
  expect(formatRunCost(0.0812)).toBe("$0.0812");
  expect(formatCount(9412)).toBe("9,412");
  expect(formatPercent(0.024, 1)).toBe("2.4%");
  const then = "in the previous 7 days";
  expect(formatChange(9412, 8479, { kind: "count", then })).toBe("up from 8,479 in the previous 7 days");
  expect(formatChange(.85, .89, { kind: "percent", then })).toBe("down from 89% in the previous 7 days");
  expect(formatChange(2, 1, { kind: "money", then })).toBe("up from $1.00 in the previous 7 days");
  expect(formatChange(1, 1, { kind: "count", then })).toBe("same as in the previous 7 days");
});
