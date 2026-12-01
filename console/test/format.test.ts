import { describe, expect, it } from "vitest";
import {
  formatCostShort,
  formatDate,
  formatDateTime,
  formatDay,
  formatDuration,
  formatPricePerMillion,
  formatRelative,
  formatTokens,
  formatUsd,
  formatUsdPrecise,
} from "@/lib/format";

const NOW = new Date(2026, 11, 7, 12).getTime();
const THIS_YEAR = new Date(2026, 10, 30, 22, 16).getTime();
const LAST_YEAR = new Date(2025, 10, 30, 22, 16).getTime();

describe("formatUsd", () => {
  it.each([
    [null, "–"],
    [undefined, "–"],
    [NaN, "–"],
    [0, "$0.00"],
    [-0, "$0.00"],
    [0.009, "<$0.01"],
    [-0.009, "−<$0.01"],
    [0.01, "$0.01"],
    [47.83, "$47.83"],
    [1234.5, "$1,234.50"],
    [-3, "−$3.00"],
    [9.999, "$10.00"],
  ])("formats %s as %s", (value, expected) => {
    expect(formatUsd(value)).toBe(expected);
  });

  it("exports the same formatter as formatCostShort", () => {
    expect(formatCostShort).toBe(formatUsd);
  });
});

describe("formatUsdPrecise", () => {
  it.each([
    [null, "–"],
    [undefined, "–"],
    [NaN, "–"],
    [0, "$0.00"],
    [0.00009, "<$0.0001"],
    [-0.00009, "−<$0.0001"],
    [0.0001, "$0.0001"],
    [0.0004, "$0.0004"],
    [0.00045, "$0.0005"],
    [-0.00045, "−$0.0005"],
    [0.1234, "$0.1234"],
    [0.12, "$0.12"],
    [0.5, "$0.50"],
    [1, "$1.00"],
    [1.2345, "$1.23"],
    [-1234.5, "−$1,234.50"],
  ])("formats %s as %s", (value, expected) => {
    expect(formatUsdPrecise(value)).toBe(expected);
  });
});

describe("formatPricePerMillion", () => {
  it.each([
    [{ input: 0, output: 0 }, ""],
    [{ input: NaN, output: Infinity }, ""],
    [{ input: NaN, output: 15 }, ""],
    [{ input: 3, output: Infinity }, ""],
    [{ input: 3, output: 15 }, "$3 / $15 per 1M"],
    [{ input: 0.15, output: 0.6 }, "$0.15 / $0.60 per 1M"],
    [{ input: 0.5, output: 0.075 }, "$0.50 / $0.075 per 1M"],
    [{ input: 1.25, output: 2.5 }, "$1.25 / $2.50 per 1M"],
    [{ input: 0, output: 1500 }, "$0 / $1,500 per 1M"],
    [{ input: -3, output: -0.075 }, "−$3 / −$0.075 per 1M"],
  ])("formats %o as %s", (cost, expected) => {
    expect(formatPricePerMillion(cost)).toBe(expected);
  });
});

describe("formatTokens", () => {
  it.each([
    [null, "–"],
    [undefined, "–"],
    [NaN, "–"],
    [0, "0"],
    [7, "7"],
    [950, "950"],
    [999, "999"],
    [1_000, "1.0K"],
    [15_000, "15.0K"],
    [56_607, "56.6K"],
    [442_500, "442.5K"],
    [907_500, "907.5K"],
    [1_250_000, "1.3M"],
    [3_000_000, "3.0M"],
    [12_400_000, "12.4M"],
  ])("formats %s as %s", (value, expected) => {
    expect(formatTokens(value)).toBe(expected);
  });
});

describe("date and time formatting", () => {
  it.each([null, undefined, 0, NaN])("formats missing timestamps (%s) as an en dash", (value) => {
    expect(formatRelative(value, NOW)).toBe("–");
    expect(formatDate(value, NOW)).toBe("–");
    expect(formatDateTime(value, NOW)).toBe("–");
  });

  it.each([
    [-60_000, "just now"],
    [59_999, "just now"],
    [60_000, "1m ago"],
    [3_599_999, "59m ago"],
    [3_600_000, "1h ago"],
    [86_399_999, "23h ago"],
    [86_400_000, "1d ago"],
    [604_799_999, "6d ago"],
    [604_800_000, "Nov 30"],
  ])("formats a timestamp %s ms ago as %s", (elapsed, expected) => {
    expect(formatRelative(NOW - elapsed, NOW)).toBe(expected);
  });

  it("uses the date with a year for an older timestamp from another year", () => {
    expect(formatRelative(LAST_YEAR, NOW)).toBe("Nov 30, 2025");
  });

  it("includes the year only when the local years differ", () => {
    expect(formatDate(THIS_YEAR, NOW)).toBe("Nov 30");
    expect(formatDate(LAST_YEAR, NOW)).toBe("Nov 30, 2025");
    expect(formatDateTime(THIS_YEAR, NOW)).toBe("Nov 30, 10:16 PM");
    expect(formatDateTime(LAST_YEAR, NOW)).toBe("Nov 30, 2025, 10:16 PM");
  });

  it("uses the local year across New Year's midnight", () => {
    const yearEnd = new Date(2025, 11, 31, 22, 16).getTime();
    const yearStart = new Date(2026, 0, 1, 2, 16).getTime();
    expect(formatDate(yearEnd, yearStart)).toBe("Dec 31, 2025");
    expect(formatDateTime(yearEnd, yearStart)).toBe("Dec 31, 2025, 10:16 PM");
  });
});

describe("formatDay", () => {
  it("formats UTC midnight as the same calendar day", () => {
    expect(formatDay("2026-11-17")).toBe("Nov 17");
    expect(formatDay("2024-02-29")).toBe("Feb 29");
  });

  it.each(["", "invalid", "2026-11-7", "2026-11-17T00:00:00Z", "2026-02-29", "2026-13-01"])(
    "preserves invalid day %j",
    (day) => expect(formatDay(day)).toBe(day),
  );
});

describe("formatDuration", () => {
  it.each([
    [null, "–"],
    [undefined, "–"],
    [NaN, "–"],
    [-1, "–"],
    [0, "0ms"],
    [125.5, "126ms"],
    [1_000, "1s"],
    [1_200, "1.2s"],
    [2_000, "2s"],
    [60_000, "1m"],
    [120_000, "2m"],
    [125_999, "2m 5s"],
    [3_600_000, "1h"],
    [3_959_999, "1h 5m"],
  ])("formats %s ms as %s", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});
