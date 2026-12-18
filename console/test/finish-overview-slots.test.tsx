import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TONES, TOOLTIP_BAND } from "@/components/obs/chart";
import { parseRunsFilter } from "@/components/obs/drawers/runs-filter";
import { rangeWindow, type HomeState } from "@/lib/home-state";
import { HandedOff } from "@/pages/home/overview/sessions";
import { SlotsChart, useSlots } from "@/pages/home/overview/slots";
import {
  BUCKET_MS, busiestHour, limitSpan, slotHeadline, slotRows, slotScale, slotSpan, slotTicks, slotTooltip, tickLabel,
  type SlotBucket,
} from "@/pages/home/overview/slots-model";

const { issueList, openDrawer } = vi.hoisted(() => ({ issueList: vi.fn(), openDrawer: vi.fn() }));
vi.mock("@/lib/client/issues", () => ({ useIssueList: issueList }));
vi.mock("@/lib/drawers", () => ({ openDrawer }));

const minute = 60_000;
const quarter = 15 * minute;
const hour = 60 * minute;
const day = 24 * hour;
const dec = (date: number, h = 0, m = 0) => +new Date(2026, 11, date, h, m);
const now = dec(14, 15, 5);
const nov15 = +new Date(2026, 10, 15);
const live = { running: 4, queued: 0 };
const agent = "support-agent";
const week = { span: "week", phrase: "in the last 7 days", limit: 10, now } as const;
const today = { span: "day", phrase: "today", limit: 10, now } as const;

function bucket(start: number, running: number, overrides: Partial<SlotBucket> = {}): SlotBucket {
  return { start, end: start + hour, peakAt: start, running, queued: 0, limit: 10, atLimitMs: 0, ...overrides };
}

function full(start: number, length = hour, atLimitMs = length) {
  return bucket(start, 10, { end: start + length, atLimitMs });
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  issueList.mockReturnValue({ data: { issues: [{ source: "errors", key: "other" }], oneOffs: [] } });
  openDrawer.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the local day's 96 quarters, replacing the current quarter and leaving future slots ahead", () => {
  expect([1, 7, 30].map(slotSpan)).toEqual(["day", "week", "month"]);
  expect(BUCKET_MS).toEqual({ day: quarter, week: hour, month: day });
  const buckets = [
    bucket(dec(14, 14, 45), 3, { end: dec(14, 15) }),
    bucket(dec(14, 15), 9, { end: now }),
  ];
  const rows = slotRows({ span: "day", since: dec(14), until: now, buckets, live });
  expect(rows).toHaveLength(96);
  expect(rows[0]).toMatchObject({ kind: "unrecorded", start: dec(14), end: dec(14, 0, 15) });
  expect(rows[59]).toMatchObject({ kind: "past", running: 3 });
  expect(rows[60]).toEqual({ i: 60, at: dec(14, 15), start: now, end: now, kind: "now", nowRunning: 4, nowQueued: 0, top: 4 });
  expect(rows.slice(61).every(row => row.kind === "ahead" && row.running === undefined)).toBe(true);
  expect(rows[95].end).toBe(dec(15));
});

it("puts a clipped bucket in its grid cell and distinguishes gaps from recorded zeroes", () => {
  const since = dec(8);
  const buckets = [bucket(dec(8, 0, 35), 2, { end: dec(8, 1) }), bucket(dec(8, 2), 0)];
  const rows = slotRows({ span: "week", since, until: dec(8, 3), buckets });
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({ kind: "past", at: since, start: dec(8, 0, 35), end: dec(8, 1), running: 2 });
  expect(rows[1]).toEqual({ i: 1, at: dec(8, 1), kind: "unrecorded", start: dec(8, 1), end: dec(8, 2), top: 0 });
  expect(rows[2]).toMatchObject({ kind: "past", running: 0, queued: 0 });
  expect(rows.some(row => row.soFar)).toBe(false);
});

it.each([
  ["week", dec(8), dec(14, 15), 160, undefined],
  ["month", nov15, dec(14), 30, .5],
] as const)("marks the last %s bucket so far and appends a separate now bar", (span, since, start, count, barScale) => {
  const size = BUCKET_MS[span];
  const buckets = [bucket(start - size, 2, { end: start }), bucket(start, 7, { end: now })];
  const rows = slotRows({ span, since, until: now, buckets, live: { running: 10, queued: 3 } });
  expect(rows).toHaveLength(count + 1);
  expect(rows[count - 2].soFar).toBeUndefined();
  expect(rows[count - 1]).toMatchObject({ kind: "past", soFar: true, running: 7, start, end: now });
  expect(rows[count]).toMatchObject({ kind: "now", at: now, start: now, end: now, nowRunning: 10, nowQueued: 3, top: 13 });
  expect(rows[count].barScale).toBe(barScale);
  if (span === "month") expect(slotTooltip(rows[count - 1], span, 10)).toBe("Today so far · at its busiest, 7 running");
});

it("aligns agent shares on the team grid, caps each share at running and keeps the team's queue", () => {
  const buckets = [bucket(dec(8), 3), bucket(dec(8, 1), 10, { queued: 6 }), bucket(dec(8, 2), 5)];
  const mine = [bucket(dec(8, 0, 5), 4, { end: dec(8, 1) }), bucket(dec(8, 1), 2)];
  const rows = slotRows({ span: "week", since: dec(8), until: dec(8, 3), buckets, mine, live: { ...live, mine: 5 } });
  expect(rows.slice(0, 3).map(row => row.mine)).toEqual([3, 2, 0]);
  expect(rows[1]).toMatchObject({ running: 10, queued: 6, top: 16 });
  expect(rows[3]).toMatchObject({ nowRunning: 4, nowMine: 4, top: 4 });
  expect(slotTooltip(rows[1], "week", 10, agent)).toBe("Dec 8, 1–2 AM · at its busiest, 10 running (2 support-agent) · 6 queued");
  expect(slotTooltip(rows[3], "week", 10, agent)).toBe("Now, 3:00 AM · 4 running (4 support-agent)");
});

it("leaves headroom above the limit and shows the full queue even on a single very busy day", () => {
  const grid = { span: "day", since: dec(14), until: now } as const;
  const rows = slotRows({ ...grid, buckets: [bucket(dec(14, 9), 6, { end: dec(14, 9, 15) })], live });
  expect(slotScale(rows, 10, "day").max).toBeCloseTo(10 * 1.16);
  const busy = slotRows({ ...grid, buckets: [{ ...full(dec(14, 10), quarter), queued: 90 }], live });
  const scale = slotScale(busy, 10, "day");
  expect(scale.max).toBeGreaterThan(100);
  expect(scale.cut).toBe(false);
  expect(busy.some(row => row.cut)).toBe(false);
});

it.each([
  [5, 15], [10, 20],
])("cuts peaks above both 1.5 times the limit and twice the median day peak of %i", (median, threshold) => {
  const buckets = [3, median, median, threshold, 70].map((peak, i) =>
    bucket(dec(8 + i, 10), Math.min(10, peak), { queued: Math.max(0, peak - 10) }));
  // Quiet hours on one day must not lower the median of daily peaks.
  for (let h = 0; h < 10; h++) buckets.push(bucket(dec(8, h), 1));
  const rows = slotRows({ span: "week", since: dec(8), until: dec(13), buckets });
  const scale = slotScale(rows, 10, "week");
  expect(scale.cut).toBe(true);
  expect(scale.max).toBeGreaterThan(threshold);
  expect(scale.max).toBeLessThan(70);
  expect(rows.filter(row => row.cut).map(row => row.top)).toEqual([70]);
});

it("labels the limit, counts only the excess as queued and uses a round lower tick without a queue", () => {
  expect(slotTicks(10, 11.6)).toEqual([5, 10]);
  expect(slotTicks(10, 54).map(value => tickLabel(value, 10))).toEqual(["Limit 10", "20 queued", "40 queued"]);
  expect(tickLabel(5, 10)).toBe("5");
  expect(slotTicks(null, 15).map(value => tickLabel(value, null))).toEqual(["5", "10", "15"]);
  expect(slotTicks(null, 1)).toEqual([1]);
});

it.each([
  { limit: 1, queued: 0 }, { limit: 2, queued: 0 }, { limit: 3, queued: 0 },
  { limit: 5, queued: 0 }, { limit: 1, queued: 1 },
])("uses whole session counts with a limit of $limit and $queued queued", ({ limit, queued }) => {
  const rows = slotRows({
    span: "week", since: dec(8), until: dec(8, 1), buckets: [bucket(dec(8), limit, { limit, queued })],
  });
  const { ticks } = slotScale(rows, limit, "week");
  expect(ticks).toContain(limit);
  expect(ticks.filter(value => !Number.isInteger(value)).map(value => tickLabel(value, limit))).toEqual([]);
});

it.each([
  [30_000, "under a minute"], [45 * minute, "45 min"], [hour, "1 hr"],
  [2 * hour + 14 * minute, "2 hr 15 min"], [12 * hour + 10 * minute, "12 hr"],
] as const)("formats %i ms at the limit as %s", (duration, text) => {
  expect(limitSpan(duration)).toBe(text);
});

it("formats past, unrecorded, now and ahead rows and distinguishes the limit at the time", () => {
  const rows = slotRows({ span: "day", since: dec(14), until: now, live, buckets: [
    bucket(dec(14, 10), 8, { end: dec(14, 10, 15), queued: 3, limit: 8 }),
  ] });
  expect(slotTooltip(rows[40], "day", 10)).toBe("Today, 10:00–10:15 AM · at its busiest, 8 running · 3 queued · limit 8 then");
  expect(slotTooltip(rows[40], "day", 8)).toBe("Today, 10:00–10:15 AM · at its busiest, 8 running · 3 queued");
  expect(slotTooltip(rows[41], "day", 10)).toBe("Today, 10:15–10:30 AM · not recorded");
  expect(slotTooltip(rows[60], "day", 10)).toBe("Now, 3:05 PM · 4 running");
  expect(slotTooltip(rows[61], "day", 10)).toBe("");
});

it("sums time at the limit by local hour, breaking ties in favour of the earlier hour", () => {
  const hours = [full(dec(8, 11)), full(dec(9, 10), hour, 40 * minute), full(dec(10, 10), hour, 20 * minute)];
  expect(busiestHour(hours)).toBe(10);
  expect(busiestHour([...hours, full(dec(11, 11), hour, minute)])).toBe(11);
  expect(busiestHour([bucket(dec(10), 9)])).toBeUndefined();
});

it("names the most frequent hour for the week and only names one for the month with hourly data", () => {
  const hourly = Array.from({ length: 6 }, (_, i) => [full(dec(8 + i, 10)), full(dec(8 + i, i))]).flat();
  expect(slotHeadline({ ...week, buckets: hourly })).toBe("At your limit for 12 hr in the last 7 days, most often 10–11 AM.");
  const month = { ...week, span: "month", phrase: "in the last 30 days",
    buckets: Array.from({ length: 6 }, (_, i) => full(dec(8 + i), day, 2 * hour)) } as const;
  expect(slotHeadline(month)).toBe("At your limit for 12 hr in the last 30 days.");
  expect(slotHeadline({ ...month, hourly })).toBe("At your limit for 12 hr in the last 30 days, most often 10–11 AM.");
});

it("joins adjacent quarters and singles out the longest stretch when there are several", () => {
  const buckets = [full(dec(14, 10), quarter), full(dec(14, 10, 15), quarter)];
  expect(slotHeadline({ ...today, buckets })).toBe("At your limit for 30 min today, 10:00–10:30 AM.");
  expect(slotHeadline({ ...today, buckets: [...buckets, full(dec(14, 13), quarter)] }))
    .toBe("At your limit for 45 min today, longest 10:00–10:30 AM.");
});

it("dates an ongoing stretch from the occupied part of its first quarter", () => {
  const buckets = [full(dec(14, 14, 30), quarter, 10 * minute), full(dec(14, 14, 45), quarter), full(dec(14, 15), 5 * minute)];
  expect(slotHeadline({ ...today, buckets, live: { running: 10, queued: 2 } })).toBe("At your limit since 2:35 PM (30 min).");
});

it("reports the busiest past or live moment, idle sessions and unlimited capacity", () => {
  const buckets = [bucket(dec(12, 10), 6, { peakAt: dec(12, 10, 22) }), bucket(dec(13, 11), 2)];
  expect(slotHeadline({ ...week, buckets, live })).toBe("Never at your limit in the last 7 days. Busiest: 6 of 10, Dec 12 at 10:22 AM.");
  expect(slotHeadline({ ...today, buckets: [bucket(dec(14, 11), 2)], live }))
    .toBe("Never at your limit today. Busiest so far: 4 of 10, right now.");
  expect(slotHeadline({ ...week, buckets: [bucket(dec(8), 0)] })).toBe("No sessions were busy in the last 7 days.");
  expect(slotHeadline({ ...week, buckets, limit: null })).toBe("No limit on sessions at the same time. Busiest: 6, Dec 12 at 10:22 AM.");
});

it("uses the agent's own historical or live peak and the team's time at the limit", () => {
  const query = { ...week, agent, buckets: [full(dec(8, 10)), full(dec(9, 10))], mine: [bucket(dec(8, 10), 3)] };
  expect(slotHeadline({ ...query, live: { ...live, mine: 2 } })).toBe(
    "support-agent used up to 3 of your 10 slots in the last 7 days. All agents together were at your limit for 2 hr.");
  expect(slotHeadline({ ...query, live: { running: 9, queued: 0, mine: 5 } })).toBe(
    "support-agent used up to 5 of your 10 slots in the last 7 days. All agents together were at your limit for 2 hr.");
});

function state(range: HomeState["range"] = "7d", agent?: string, day?: string) {
  return { range, agent, day, window: rangeWindow(range, now, day) } as HomeState;
}

function Chart({ state, ...props }: Omit<React.ComponentProps<typeof SlotsChart>, "slots">) {
  const slots = useSlots(state);
  return <SlotsChart state={state} slots={slots} {...props} />;
}

function history(buckets: SlotBucket[], availableSince = dec(8), untilExclusive = now, cause: "concurrency" | "rate_limit" = "concurrency") {
  return Response.json({
    buckets: buckets.map(row => ({
      ...row, queuedByCause: { concurrency: 0, rate_limit: 0, [cause]: row.queued }, transitions: 1, limitScope: "tenant",
    })),
    coverage: { source: "slot_history", sampled: false, availableSince, untilExclusive, truncated: false },
    nextCursor: null,
  });
}

function mockHistory(reply: (params: URLSearchParams) => Response | Promise<Response>) {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1032);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(252);
  const match = window.matchMedia;
  vi.spyOn(window, "matchMedia").mockImplementation(query => ({ ...match(query), matches: query.includes("reduced-motion") }));
  const requests: URLSearchParams[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const { pathname, searchParams } = new URL(url, location.origin);
    if (pathname !== "/console/v3/slots/history") throw new Error("Unexpected path " + pathname);
    requests.push(searchParams);
    return reply(searchParams);
  });
  return requests;
}

it.each(["concurrency", "rate_limit"] as const)("checks the team's %s queue for the footer under an agent filter", async cause => {
  mockHistory(params => params.has("agent") ? history([bucket(dec(8), 2)]) : history([
    bucket(dec(8), 5), bucket(dec(8, 1), 10, { queued: 3 }),
  ], dec(8), now, cause));
  const { result } = renderHook(() => useSlots(state("7d", agent)));
  expect(result.current.queuedInRange).toBeUndefined();
  await waitFor(() => {
    expect(result.current.history.data).toBeDefined();
    expect(result.current.own.data).toBeDefined();
  });
  expect(result.current).toMatchObject({ span: "week", isLive: true, queuedInRange: cause === "concurrency" });
});

it("reserves space for the headline and chart while slot history is loading", () => {
  mockHistory(() => new Promise<Response>(() => {}));
  const { container } = render(<Chart state={state()} live={live} />);
  const title = screen.getByRole("heading", { name: "Slots in use" });
  expect(title.classList).toContain("text-[14px]/5");
  expect(title.classList).toContain("font-medium");
  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2);
  expect(screen.queryByRole("application")).toBeNull();
  expect(screen.queryByText("Try again")).toBeNull();
});

it("retries the same inclusive history window after a 503 and leaves the key out without a queue", async () => {
  let failed = true;
  const requests = mockHistory(() => failed ? new Response(null, { status: 503 }) : history([bucket(dec(8), 5)]));
  render(<Chart state={state()} live={live} />);
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(retry.parentElement?.textContent).toContain("Slot history can't load right now.");
  expect(requests).toHaveLength(1);
  failed = false;
  fireEvent.click(retry);
  await screen.findByText("4 now");
  const query = { since: String(dec(8)), until: String(now - 1), bucketMs: String(hour), groupBy: "tenant" };
  expect(requests.map(q => Object.fromEntries(q))).toEqual([query, query]);
  expect(screen.queryByText("Try again")).toBeNull();
  expect(screen.queryByText("Running")).toBeNull();
  expect(screen.queryByText("Queued")).toBeNull();
});

it.each([
  [dec(8), "No slot history was recorded in the last 7 days."],
  [dec(12), "Slot history starts Dec 12."],
] as const)("explains empty history with coverage from %i", async (availableSince, message) => {
  mockHistory(() => history([], availableSince));
  render(<Chart state={state()} live={live} />);
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.queryByRole("application")).toBeNull();
});

function segment(chart: Element, name: string) {
  return chart.querySelector<SVGPathElement>(`.recharts-bar-rectangle path[fill="var(--color-${name})"]`)!;
}

function hover(chart: Element, bar: SVGPathElement) {
  const x = Number(bar.getAttribute("x")) + Number(bar.getAttribute("width")) / 2;
  const point = { clientX: x, clientY: 100 };
  fireEvent.mouseMove(chart.closest(".recharts-wrapper")!, point);
  return point;
}

const pointer = (chart: Element) => chart.closest('[class~="[&_.recharts-surface]:cursor-pointer"]');

function expectTooltip(chart: Element, text: string) {
  const wrapper = chart.closest(".recharts-wrapper")!;
  return waitFor(() => expect(wrapper.querySelector("[data-tooltip-above]")?.textContent).toBe(text));
}

it("marks uncovered time, labels now, and shows the queue key and the hovered hour's figures", async () => {
  const start = dec(14, 14);
  mockHistory(() => history([
    bucket(start, 8, { limit: 8, queued: 3, atLimitMs: 30 * minute }),
    bucket(dec(14, 15), 4, { end: now }),
  ], start));
  render(<Chart state={state()} live={live} limit={10} />);
  await screen.findByText("4 now");
  const chart = screen.getByRole("application");
  expect(chart.closest<HTMLElement>('[data-slot="chart"]')?.style.height).toBe("252px");
  expect(Number(chart.querySelector("clipPath rect")!.getAttribute("y"))).toBe(TOOLTIP_BAND);
  expect(screen.getByText("Running")).toBeTruthy();
  expect(screen.getByText("Queued")).toBeTruthy();
  expect(screen.getByText("Not recorded")).toBeTruthy();
  expect(chart.querySelector('.recharts-reference-area path[fill-opacity="0.035"]')).toBeTruthy();
  const point = hover(chart, segment(chart, "queued"));
  await expectTooltip(chart, "Today, 2–3 PM · at its busiest, 8 running · 3 queued · limit 8 then");
  const cursor = chart.querySelector(".recharts-tooltip-cursor")!;
  expect(cursor.getAttribute("fill")).toBe(TONES.ink);
  expect(cursor.getAttribute("fill-opacity")).toBe("0.04");
  const centre = Number(cursor.getAttribute("x")) + Number(cursor.getAttribute("width")) / 2;
  expect(centre).toBeCloseTo(point.clientX, 0);
  expect(pointer(chart)).toBeNull();
  fireEvent.click(segment(chart, "queued"), point);
  fireEvent.keyDown(chart, { key: "Enter" });
  expect(openDrawer).not.toHaveBeenCalled();
  hover(chart, segment(chart, "nowRest"));
  await expectTooltip(chart, "Now, 3:05 PM · 4 running");
  // Home and End jump to the first and last bar.
  fireEvent.mouseLeave(chart.closest(".recharts-wrapper")!);
  fireEvent.focus(chart);
  fireEvent.keyDown(chart, { key: "Home" });
  const wrapper = chart.closest(".recharts-wrapper")!;
  await waitFor(() => expect(wrapper.querySelector("[data-tooltip-above]")?.textContent).toMatch(/^(?!Now)/));
  fireEvent.keyDown(chart, { key: "End" });
  await expectTooltip(chart, "Now, 3:05 PM · 4 running");
});

it("opens the queue issue by clicking a queued bar, including now, and leaves other bars alone", async () => {
  const queue = { source: "queue", key: "team-queue" };
  issueList.mockReturnValue({ data: { issues: [{ source: "errors", key: "other" }, queue], oneOffs: [] } });
  mockHistory(() => history([bucket(dec(8), 5), { ...full(dec(8, 1)), queued: 3 }]));
  render(<Chart state={state()} live={{ running: 10, queued: 2 }} />);
  const chart = await screen.findByRole("application");
  const point = hover(chart, segment(chart, "rest"));
  await expectTooltip(chart, "Dec 8, 12–1 AM · at its busiest, 5 running");
  expect(pointer(chart)).toBeNull();
  expect(screen.queryByText(/Opens the queue issue/)).toBeNull();
  fireEvent.click(chart, point);
  expect(openDrawer).not.toHaveBeenCalled();

  for (const [key, text] of [
    ["queued", "Dec 8, 1–2 AM · at its busiest, 10 running · 3 queued"],
    ["nowQueued", "Now, 3:05 PM · 10 running · 2 queued"],
  ]) {
    const position = hover(chart, segment(chart, key));
    await expectTooltip(chart, text + " · Opens the queue issue");
    await waitFor(() => expect(pointer(chart)).toBeTruthy());
    fireEvent.click(segment(chart, key), position);
    await waitFor(() => expect(openDrawer).toHaveBeenCalledWith("issue", queue.key));
    expect(openDrawer).toHaveBeenCalledTimes(1);
    openDrawer.mockClear();
  }
});

it("keeps the past and live bar nodes when a parent supplies equal live values again", async () => {
  const requests = mockHistory(params => history(params.has("agent")
    ? [bucket(dec(8), 2)] : [{ ...full(dec(8)), queued: 3 }]));
  const values = { running: 10, queued: 2, mine: 4 };
  const home = state("7d", agent);
  const view = render(<Chart state={home} live={values} />);
  await screen.findByText("4 now");
  const paths = () => view.container.querySelectorAll(".recharts-bar-rectangle path");
  const before = paths();
  expect(before).toHaveLength(6);
  view.rerender(<Chart state={home} live={{ ...values }} />);
  const after = paths();
  expect(after).toHaveLength(before.length);
  expect(requests).toHaveLength(2);
  const replaced = Array.from(before).filter((path, i) => after[i] !== path);
  expect.soft(replaced.map(path => path.getAttribute("fill"))).toEqual([]);

  view.rerender(<Chart state={home} live={{ ...values, mine: 5 }} />);
  await screen.findByText("5 now");
  const chart = screen.getByRole("application");
  hover(chart, segment(chart, "nowMine"));
  await expectTooltip(chart, "Now, 3:05 PM · 10 running (5 support-agent) · 2 queued");
});

it("opens a one-off queue issue with Enter only while the queued category is focused", async () => {
  const queue = { source: "queue", key: "one-off-queue" };
  issueList.mockReturnValue({ data: { issues: [], oneOffs: [queue] } });
  mockHistory(() => history([bucket(dec(8), 5), { ...full(dec(8, 1)), queued: 3 }]));
  render(<Chart state={state()} live={live} />);
  const chart = await screen.findByRole("application");
  fireEvent.focus(chart);
  await expectTooltip(chart, "Dec 8, 12–1 AM · at its busiest, 5 running");
  fireEvent.keyDown(chart, { key: "Enter" });
  expect(openDrawer).not.toHaveBeenCalled();
  fireEvent.keyDown(chart, { key: "ArrowRight" });
  await screen.findByText(/Opens the queue issue/);
  fireEvent.keyDown(chart, { key: "Enter" });
  expect(openDrawer).toHaveBeenCalledWith("issue", queue.key);
  fireEvent.keyDown(chart, { key: "ArrowLeft" });
  await expectTooltip(chart, "Dec 8, 12–1 AM · at its busiest, 5 running");
  expect(screen.queryByText(/Opens the queue issue/)).toBeNull();
  fireEvent.keyDown(chart, { key: "Enter" });
  expect(openDrawer).toHaveBeenCalledTimes(1);
});

it("reads team and agent history separately and stacks the agent's share within both team bars", async () => {
  const requests = mockHistory(params => history(params.has("agent")
    ? [bucket(dec(8), 2)] : [{ ...full(dec(8)), queued: 3 }]));
  render(<Chart state={state("7d", agent)} live={{ running: 10, queued: 2, mine: 4 }} limit={10} />);
  await screen.findByText("4 now");
  const team = { since: String(dec(8)), until: String(now - 1), bucketMs: String(hour), groupBy: "tenant" };
  expect(requests.map(q => Object.fromEntries(q))).toEqual([team, { ...team, groupBy: "agent", agent }]);
  expect(screen.getByText("support-agent used up to 4 of your 10 slots in the last 7 days. All agents together were at your limit for 1 hr.")).toBeTruthy();
  expect(TONES.mid).toBe("var(--chart-2)");
  expect(screen.getByText(agent).querySelector<HTMLElement>("[aria-hidden=true]")?.style.background).toBe(TONES.mid);
  expect(screen.getByText("Other agents")).toBeTruthy();
  expect(screen.getByText("Queued")).toBeTruthy();
  const chart = screen.getByRole("application");
  const height = (key: string) => Number(segment(chart, key).getAttribute("height"));
  const unit = height("mine") / 2;
  expect(unit).toBeGreaterThan(0);
  expect(height("rest")).toBeCloseTo(8 * unit);
  expect(height("queued")).toBeCloseTo(3 * unit);
  expect(height("nowMine")).toBeCloseTo(4 * unit);
  expect(height("nowRest")).toBeCloseTo(6 * unit);
  expect(height("nowQueued")).toBeCloseTo(2 * unit);
  hover(chart, segment(chart, "mine"));
  await expectTooltip(chart, "Dec 8, 12–1 AM · at its busiest, 10 running (2 support-agent) · 3 queued");
  const fills = Array.from(chart.querySelectorAll(".recharts-bar-rectangle path"), bar => bar.getAttribute("fill"));
  expect(fills).toEqual([
    TONES.strong, TONES.mid, "var(--color-queued)", "var(--color-nowMine)", "var(--color-nowRest)", "var(--color-nowQueued)",
  ]);
  expect(chart.querySelector('.recharts-bar-rectangle path[opacity="0.35"]')).toBeNull();
  hover(chart, segment(chart, "nowRest"));
  await expectTooltip(chart, "Now, 3:05 PM · 10 running (4 support-agent) · 2 queued");
});

it("fetches a picked past day in quarters without adding the live bar", async () => {
  const requests = mockHistory(() => history([full(dec(12), quarter)], dec(12), dec(13)));
  render(<Chart state={state("7d", undefined, "2026-12-12")} live={live} />);
  await screen.findByRole("application");
  expect(requests.map(q => Object.fromEntries(q))).toEqual([
    { since: String(dec(12)), until: String(dec(13) - 1), bucketMs: String(quarter), groupBy: "tenant" },
  ]);
  expect(screen.queryByText("4 now")).toBeNull();
});

it("leaves a 16px row for a cut queue label below the lifted tooltip", async () => {
  mockHistory(() => history([
    bucket(dec(10, 10), 4), bucket(dec(11, 10), 5), bucket(dec(12, 10), 10, { queued: 44 }),
  ]));
  render(<Chart state={state()} live={live} />);
  const chart = await screen.findByRole("application");
  const plotY = Number(chart.querySelector("clipPath rect")!.getAttribute("y"));
  expect(plotY).toBe(TOOLTIP_BAND + 16);
  const label = await screen.findByText("44");
  expect(Number(label.closest("text")?.getAttribute("y"))).toBe(plotY - 3);
  const tooltip = chart.closest(".recharts-wrapper")!.querySelector<HTMLElement>(".recharts-tooltip-wrapper")!;
  vi.spyOn(tooltip, "offsetWidth", "get").mockReturnValue(320);
  vi.spyOn(tooltip, "offsetHeight", "get").mockReturnValue(26);
  hover(chart, segment(chart, "queued"));
  await expectTooltip(chart, "Dec 12, 10–11 AM · at its busiest, 10 running · 44 queued");
  expect(tooltip.style.transform).toContain(`, ${plotY - 4 - 16}px)`);
});

it("leaves 18% on either side of month bars and makes the live bar half as wide", async () => {
  mockHistory(() => history([bucket(nov15, 6, { end: nov15 + day })], nov15));
  render(<Chart state={state("30d")} live={live} />);
  const chart = await screen.findByRole("application");
  const plot = chart.querySelector("clipPath rect")!;
  const band = Number(plot.getAttribute("width")) / 31;
  const past = segment(chart, "rest");
  expect(Number(past.getAttribute("x")) - Number(plot.getAttribute("x"))).toBeCloseTo(band * .18);
  const width = Math.round(band * (1 - 2 * .18));
  expect(Number(past.getAttribute("width"))).toBe(width);
  expect(Number(segment(chart, "nowRest").getAttribute("width"))).toBe(width / 2);
});

it("reads the month's hours in adjacent pages for the most frequent hour at the limit", async () => {
  const since = nov15;
  const requests = mockHistory(params => {
    const start = Number(params.get("since"));
    const end = Number(params.get("until")) + 1;
    const buckets = Number(params.get("bucketMs")) === day
      ? [full(since, day, hour)] : start === since ? [full(since + 10 * hour)] : [];
    return history(buckets, since, end);
  });
  render(<Chart state={state("30d")} live={live} />);
  await screen.findByText("At your limit for 1 hr in the last 30 days, most often 10–11 AM.");
  expect(requests.map(q => ["since", "until", "bucketMs"].map(key => Number(q.get(key))))).toEqual([
    [since, now - 1, day],
    [since, since + 10 * day - 1, hour],
    [since + 10 * day, since + 20 * day - 1, hour],
    [since + 20 * day, now - 1, hour],
  ]);
});

it("counts only handed-off runs, in a non-day summary per period, and opens those runs", async () => {
  const requests: URLSearchParams[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const { pathname, searchParams } = new URL(url, location.origin);
    if (pathname !== "/console/v3/runs/summary") throw new Error("Unexpected path " + pathname);
    requests.push(searchParams);
    const runs = searchParams.get("handedOff") !== "true" ? 9_412 : Number(searchParams.get("since")) === dec(8) ? 61 : 48;
    const window = { since: Number(searchParams.get("since")), until: Number(searchParams.get("until")) };
    return Response.json({
      window, scannedWindow: window, scope: { filters: { handedOff: true } }, groupBy: "model", truncated: false,
      groups: [], counts: { matchedRuns: runs, distinctPeople: 1 }, totals: { key: "all", runs, distinctPeople: 1, toolCalls: 0 },
      coverage: { source: "runs_index", truncated: false, sampled: false },
    });
  });
  const picked = state("7d", agent);
  render(<HandedOff state={picked} />);
  await screen.findByText("61");
  expect(screen.getByText("up from 48 in the previous 7 days")).toBeTruthy();
  const { since, until, prevSince, prevUntil } = picked.window;
  expect(requests.map(q => Object.fromEntries(q))).toEqual([
    { since: String(since), until: String(until - 1), agent, handedOff: "true", groupBy: "model", limit: "1" },
    { since: String(prevSince), until: String(prevUntil - 1), agent, handedOff: "true", groupBy: "model", limit: "1" },
  ]);
  fireEvent.click(screen.getByRole("button", { name: /Handed off/ }));
  expect(openDrawer).toHaveBeenCalledWith("runs", expect.anything());
  expect(parseRunsFilter(openDrawer.mock.calls[0][1])).toEqual({ handedOff: true, since, until, agent });
});
