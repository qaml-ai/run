import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rangeWindow, type HomeState } from "@/lib/home-state";
import { unusualSpend } from "@/pages/home/spend";
import { unusualRuns } from "@/pages/home/usage";
import type { ChartDay, Daily, PeriodTotals, Totals } from "@/pages/home/usage/model";
import { changeCell, daysLabel, formatDurationShort, periodWords, shareWords, spanLabel, spikes, usualWords } from "@/pages/home/usage/words";

const now = +new Date(2026, 11, 14, 15, 5);

function state(range: HomeState["range"], day?: string) {
  return { range, day, window: rangeWindow(range, now, day) } as HomeState;
}

const week = state("7d");
const runBand = { low: 10, high: 20 };
const spendBand = { low: 196.26, high: 270.35 };

function chartDays(metric: "runs" | "spend", values: number[], days = week.window.days): ChartDay[] {
  return days.map((day, i) => ({
    day, inRange: true, isToday: day === week.window.days.at(-1),
    runs: 0, failedRuns: 0, spend: 0, failedSpend: 0, [metric]: values[i],
  }));
}

function dailySpend(values: number[]): Daily {
  return { days: chartDays("spend", values), usual: { spend: spendBand } };
}

function totals(runs: number, spend: number): Totals {
  return { runs, spend, sessions: 0, people: 0, failedRuns: 0, failedSpend: 0, durationMs: null };
}

const then = "in the previous 7 days";
const comparison: PeriodTotals = {
  current: totals(110, 1_520), previous: totals(100, 1_000), source: "warehouse", comparable: true,
};

beforeEach(() => { vi.setSystemTime(now); });
afterEach(() => { vi.useRealTimers(); });

describe("Usage and Spend wording", () => {
  it("reports new, unchanged, and rounded changes in table cells", () => {
    expect(changeCell(20, null)).toEqual({ text: "New", direction: "new" });
    expect(changeCell(20, undefined)).toEqual({ text: "New", direction: "new" });
    expect(changeCell(20, 0)).toEqual({ text: "New", direction: "new" });
    expect(changeCell(0, 0)).toEqual({ text: "Same", direction: "same" });
    expect(changeCell(1_000, 1_000)).toEqual({ text: "Same", direction: "same" });
    expect(changeCell(996, 1_000)).toEqual({ text: "Same", direction: "same" });
    expect(changeCell(1_126, 1_000)).toEqual({ text: "13%", direction: "up" });
    expect(changeCell(974, 1_000)).toEqual({ text: "3%", direction: "down" });
  });

  it("keeps count bounds exact and rounds money bounds inward", () => {
    expect(usualWords({ low: 1_023, high: 4_567 }, "count")).toBe("1,023–4,567");
    expect(usualWords(spendBand, "money")).toBe("$197–$270");
    expect(usualWords({ low: 197, high: 270 }, "money")).toBe("$197–$270");
  });

  it("keeps cents when inward rounding would collapse a money range", () => {
    expect(usualWords({ low: 196.26, high: 196.80 }, "money")).toBe("$196.26–$196.80");
    expect(usualWords({ low: 196.81, high: 197.25 }, "money")).toBe("$196.81–$197.25");
  });

  it.each([
    [6_099, "6.0s"],
    [31_999, "31s"],
    [155_999, "2.5 min"],
    [779_999, "12 min"],
    [null, undefined],
    [undefined, undefined],
  ])("formats a duration of %s ms as %s", (ms, expected) => {
    expect(formatDurationShort(ms)).toBe(expected);
  });

  it("distinguishes tiny shares from zero", () => {
    expect(shareWords(82, 100)).toBe("82%");
    expect(shareWords(1, 1_000)).toBe("<1%");
    expect(shareWords(0, 1_000)).toBe("0%");
    expect(shareWords(1, 0)).toBe("0%");
  });

  it.each([
    ["7d", undefined, "Last 7 days", "in the previous 7 days", "vs previous 7 days"],
    ["30d", undefined, "Last 30 days", "in the previous 30 days", "vs previous 30 days"],
    ["90d", undefined, "Last 90 days", "in the previous 90 days", "vs previous 90 days"],
    ["today", undefined, "Today so far", "yesterday by this time", "vs yesterday by now"],
    ["7d", "2026-12-08", "Tue Dec 8", "on Tue Dec 1", "vs Tue Dec 1"],
    ["7d", "2026-12-14", "Today so far", "on Mon Dec 7 by this time", "vs Mon Dec 7"],
    ["today", "2026-12-14", "Today so far", "on Mon Dec 7 by this time", "vs Mon Dec 7"],
  ] as const)("labels range %s with picked day %s", (range, day, label, then, column) => {
    expect(periodWords(state(range, day))).toEqual({ label, then, column });
  });

  it("labels empty, single-day, and longer chart spans", () => {
    expect(spanLabel([], now)).toBe("");
    expect(spanLabel(["2026-12-08"], now)).toBe("Dec 8");
    expect(spanLabel(state("today").window.days, now)).toBe("Today");
    expect(spanLabel(week.window.days, now)).toBe("Dec 8–14");
    expect(spanLabel(rangeWindow("7d", new Date(2026, 11, 5, 15, 5)).days, now)).toBe("Nov 29–Dec 5");
  });
});

describe("daysLabel", () => {
  it.each([
    ["one day", ["2026-12-12"], "Dec 12"],
    ["consecutive days", ["2026-12-13", "2026-12-14"], "Dec 13–Today"],
    ["a pair two days apart", ["2026-12-12", "2026-12-14"], "Dec 12 and Today"],
    ["a pair three days apart", ["2026-12-11", "2026-12-14"], "Dec 11 and Today"],
    ["three separated days", ["2026-12-10", "2026-12-12", "2026-12-14"], "Dec 10–Today"],
  ])("labels %s", (_case, selected, expected) => {
    const days = week.window.days.map(day => ({ day, inRange: true, isToday: day === "2026-12-14" }));
    expect(daysLabel(days.filter(day => selected.includes(day.day)), days)).toBe(expected);
  });
});

describe("spikes", () => {
  it("includes exactly 1.5 times the middle full day and excludes today and days outside the range", () => {
    const days = chartDays("spend", [149, 100, 175, 90, 150, 100, 10_000]);
    const before = { ...days[0], day: "2026-12-07", inRange: false, spend: 9_000 };

    expect(spikes([before, ...days], day => day.spend)).toEqual([
      { day: days[2], times: 1.8 },
      { day: days[4], times: 1.5 },
    ]);
  });

  it("returns no spikes when the middle full day is zero", () => {
    const days = chartDays("runs", [0, 0, 0, 15, 25, 35, 100]);
    expect(spikes(days, day => day.runs)).toEqual([]);
  });

  it("returns only the three biggest qualifying days in descending order", () => {
    const dates = state("30d").window.days.slice(-9);
    const days = chartDays("runs", [16, 10, 24, 10, 15, 10, 20, 10, 100], dates);

    expect(spikes(days, day => day.runs)).toEqual([
      { day: days[2], times: 2.4 },
      { day: days[6], times: 2 },
      { day: days[0], times: 1.6 },
    ]);
  });
});

describe("unusualRuns", () => {
  it("merges consecutive busy days, separates a quiet day, and picks the busiest day", () => {
    const pick = vi.fn();
    const rows = unusualRuns(chartDays("runs", [24, 32, 3, 15, 15, 15, 3]), runBand, pick);
    expect(rows).toMatchObject([
      { days: ["2026-12-08", "2026-12-09"], action: { label: "Show Dec 9" } },
      { days: ["2026-12-10"], action: { label: "Show Dec 10" } },
    ]);
    rows[0].action.onClick?.();
    expect(pick).toHaveBeenCalledExactlyOnceWith("2026-12-09");
  });

  it("keeps busy days separated by a usual day and can flag today as busy", () => {
    const pick = vi.fn();
    const rows = unusualRuns(chartDays("runs", [24, 15, 15, 15, 15, 15, 32]), runBand, pick);
    expect(rows).toMatchObject([
      { days: ["2026-12-14"], action: { label: "Show today" } },
      { days: ["2026-12-08"] },
    ]);
    rows[0].action.onClick?.();
    expect(pick).toHaveBeenCalledExactlyOnceWith("2026-12-14");
  });

  it("returns no rows when most days are unusually busy and none spike", () => {
    expect(unusualRuns(chartDays("runs", [24, 25, 30, 32, 15, 15, 15]), runBand, vi.fn())).toEqual([]);
  });

  it("shows only spikes when most days are split between above and below the usual run range", () => {
    const pick = vi.fn();
    const days = chartDays("runs", [24, 9, 15, 45, 8, 16, 15]);
    const rows = unusualRuns(days, runBand, pick);

    expect(rows).toMatchObject([
      { days: ["2026-12-11"], text: expect.stringContaining("3×"), action: { label: "Show Dec 11" } },
      { days: ["2026-12-08"], text: expect.stringContaining("1.6×"), action: { label: "Show Dec 8" } },
    ]);
    rows[0].action.onClick?.();
    expect(pick).toHaveBeenCalledExactlyOnceWith("2026-12-11");
  });

  it("returns no rows when a mixed majority outside the usual run range has no spikes", () => {
    const days = chartDays("runs", [21, 9, 15, 22, 8, 16, 15]);
    expect(unusualRuns(days, runBand, vi.fn())).toEqual([]);
  });
});

describe("unusualSpend", () => {
  it("groups high-spend days into one row and explains a 2% change in cost per run", () => {
    const daily = dailySpend([310, 220, 220, 315, 220, 220, 127]);
    const show = vi.fn();
    const rows = unusualSpend(daily, { ...comparison, current: totals(160, 1_632) }, then, show);

    expect(rows).toMatchObject([{ days: ["2026-12-08", "2026-12-11"], action: { label: "See by agent" } }]);
    expect(renderToStaticMarkup(rows[0].text)).toBe(
      "Spend was above your usual $197–$270 on 2 of 7 days: 60% more runs than in the previous 7 days, at about the same cost a run.",
    );
    rows[0].action.onClick?.();
    expect(show).toHaveBeenCalledExactlyOnceWith("agent");
  });

  it("offers the model breakdown when cost per run changed more than run count", () => {
    const daily = dailySpend([320, 220, 220, 220, 220, 220, 100]);
    const show = vi.fn();
    const rows = unusualSpend(daily, comparison, then, show);

    expect(rows).toMatchObject([{ days: ["2026-12-08"], action: { label: "See by model" } }]);
    expect(renderToStaticMarkup(rows[0].text)).toBe(
      "Spend was $320.00, above your usual $197–$270: 10% more runs than in the previous 7 days, and 38% more a run.",
    );
    rows[0].action.onClick?.();
    expect(show).toHaveBeenCalledExactlyOnceWith("model");
  });

  it("gives no reason when the totals aren't comparable", () => {
    const daily = dailySpend([320, 220, 220, 220, 220, 220, 100]);
    const rows = unusualSpend(daily, { ...comparison, comparable: false }, then, vi.fn());

    expect(rows).toMatchObject([{ days: ["2026-12-08"], action: { label: "See by agent" } }]);
    expect(renderToStaticMarkup(rows[0].text)).toBe("Spend was $320.00, above your usual $197–$270.");
  });

  it("returns no rows when most days are above the usual spend range and none spike", () => {
    const daily = dailySpend([310, 320, 330, 340, 220, 220, 220]);
    expect(unusualSpend(daily, undefined, then, vi.fn())).toEqual([]);
  });

  it("offers to pick the spike day when most days are split between above and below the usual spend range", () => {
    const daily = dailySpend([310, 180, 220, 500, 190, 225, 220]);
    const show = vi.fn();
    const pick = vi.fn();
    const rows = unusualSpend(daily, comparison, then, show, undefined, pick);

    expect(rows).toMatchObject([
      { days: ["2026-12-11"], text: expect.stringContaining("2.3×"), action: { label: "Show Dec 11" } },
    ]);
    rows[0].action.onClick?.();
    expect(pick).toHaveBeenCalledExactlyOnceWith("2026-12-11");
    expect(show).not.toHaveBeenCalled();
  });

  it("returns no rows when a mixed majority outside the usual spend range has no spikes", () => {
    const daily = dailySpend([310, 180, 220, 320, 190, 225, 220]);
    expect(unusualSpend(daily, undefined, then, vi.fn())).toEqual([]);
  });
});
