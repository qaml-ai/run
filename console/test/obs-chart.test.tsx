import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { ChartTooltipLine, LimitLine, niceTicks, ObsChart, Sparkline, TONES, tooltipProps } from "@/components/obs/chart";
import { GalleryCharts } from "@/pages/dev-gallery-charts";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function sizeChart(width = 640) {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(220);
  const match = window.matchMedia;
  vi.spyOn(window, "matchMedia").mockImplementation(query => ({ ...match(query), matches: query.includes("reduced-motion") }));
}

it("shows the limit label and complete bars immediately with reduced motion", async () => {
  sizeChart();
  const start = vi.fn();
  const { container } = render(
    <ObsChart height={220} ariaLabel="Slots in use" config={{ running: { color: TONES.muted } }}>
      <BarChart data={[{ running: 20 }]}>
        <CartesianGrid /><XAxis /><YAxis />
        <Bar dataKey="running" fill="var(--color-running)" onAnimationStart={start} />
        <LimitLine y={10} label="Limit 10" />
      </BarChart>
    </ObsChart>,
  );
  expect(await screen.findByText("Limit 10")).toBeTruthy();
  expect(container.querySelector(".recharts-cartesian-grid-vertical")).toBeNull();
  expect(container.querySelector(".recharts-reference-line-line")?.getAttribute("stroke-dasharray")).toBe("4 3");
  expect(container.querySelector('[aria-label="Slots in use"]')).toBeTruthy();
  await waitFor(() => expect(container.querySelector(".recharts-bar-rectangle path")).toBeTruthy());
  expect(start).not.toHaveBeenCalled();
});

it("uses the original row for a single tooltip line and hides inactive content", () => {
  const row = { running: 10, queued: 44 };
  const format = (r: typeof row) => `Dec 12, 10–11 AM · ${r.running} running · ${r.queued} queued`;
  const payload = [{ payload: row }, { payload: row }];
  const view = render(<ChartTooltipLine active payload={payload} format={format} />);
  expect(view.container.textContent).toBe("Dec 12, 10–11 AM · 10 running · 44 queued");
  view.rerender(<ChartTooltipLine active={false} payload={payload} format={format} />);
  expect(view.container.textContent).toBe("");
});

it.each([320, 920])("keeps Slots ticks and reference labels on one line at %i px", async width => {
  sizeChart(width);
  // jsdom normally measures every word as zero. At 9px per character "40 queued" exceeded the old 72px axis.
  vi.spyOn(HTMLSpanElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLSpanElement) {
    return new DOMRect(0, 0, (this.textContent?.length ?? 0) * 9, 12);
  });
  const { container } = render(<GalleryCharts />);
  await screen.findByText("4 now");
  const lines = Array.from(container.querySelectorAll('[data-slot="chart"] svg text tspan'), el => el.textContent);
  expect(lines).toEqual(expect.arrayContaining(["40 queued", "20 queued", "Limit 10", "4 now"]));
});

it("renders all three gallery charts, the live bar and accessible sparklines", async () => {
  sizeChart();
  const { container } = render(<GalleryCharts />);
  expect(await screen.findByText("4 now")).toBeTruthy();
  expect(container.querySelectorAll('[data-slot="chart"]')).toHaveLength(3);
  const live = container.querySelectorAll('path[fill="var(--color-live)"]');
  expect(live).toHaveLength(1);
  expect(live[0].getAttribute("d")).toBeTruthy();
  const view = render(<Sparkline tone="ink" values={[0, 3, 1]} summary="3 runs" />);
  expect(view.container.querySelector('[aria-hidden="true"]')?.children).toHaveLength(3);
  expect(screen.getByText("3 runs").className).toBe("sr-only");
});

it("uses round ticks and leaves the tooltip cursor off by default", () => {
  expect(niceTicks(1050)).toEqual([0, 500, 1000, 1500]);
  expect(niceTicks(1350)).toEqual([0, 500, 1000, 1500]);
  expect(niceTicks(12)).toEqual([0, 5, 10, 15]);
  expect(tooltipProps.cursor).toBe(false);
});

it("grids only labelled ticks and uses square points and endpoint labels on the small cards", async () => {
  sizeChart();
  const { container } = render(<GalleryCharts />);
  await screen.findByText("4 now");
  const [slots, goals, runs] = container.querySelectorAll('[data-slot="chart"]');
  const labels = (chart: Element) => Array.from(
    chart.querySelectorAll(".recharts-cartesian-axis-tick-value"), node => node.textContent,
  );
  const grid = (chart: Element) => chart.querySelectorAll(".recharts-cartesian-grid-horizontal line");
  expect(labels(slots).slice(-2)).toEqual(["20 queued", "40 queued"]);
  expect(grid(slots)).toHaveLength(2);
  expect(labels(goals)).toEqual(["Dec 8", "Today", "75%", "100%"]);
  expect(grid(goals)).toHaveLength(2);
  for (const line of grid(goals)) expect(line.getAttribute("stroke-dasharray")).toBe("4 3");
  expect(goals.querySelectorAll('rect[width="6"][height="6"]')).toHaveLength(7);
  expect(labels(runs)).toEqual(["Dec 8", "Today", "0", "500", "1,000", "1,500"]);
  expect(grid(runs)).toHaveLength(4);
  expect(screen.getByText("Runs", { selector: "span.inline-flex" })).toBeTruthy();
  expect(screen.getByText("Failed")).toBeTruthy();
});

it("highlights dates in both parts of the daily stack, with a clipped band, on hover and focus", async () => {
  sizeChart();
  const { container } = render(<GalleryCharts />);
  await screen.findByText("4 now");
  const runs = container.querySelectorAll('[data-slot="chart"]')[2];
  const bars = () => Array.from(runs.querySelectorAll(".recharts-bar-rectangle path"));
  const faded = () => bars().filter(bar => bar.getAttribute("opacity") === "0.35");
  const band = () => runs.querySelector(".recharts-reference-area path");
  expect(bars()).toHaveLength(14);
  expect(faded()).toHaveLength(0);
  expect(band()).toBeNull();
  const refunds = screen.getByRole("link", { name: /Open issue/ });
  fireEvent.mouseEnter(refunds);
  await waitFor(() => expect(band()).toBeTruthy());
  expect(band()?.getAttribute("fill")).toBe("var(--muted)");
  expect(band()?.getAttribute("stroke")).toBe("none");
  expect(band()?.getAttribute("clip-path")).toMatch(/^url\(#/);
  expect(faded()).toEqual([0, 1, 2, 7, 8, 9].map(i => bars()[i]));
  expect(faded()[0].classList.contains("motion-safe:duration-[120ms]")).toBe(true);
  fireEvent.mouseLeave(refunds);
  expect(faded()).toHaveLength(0);
  expect(band()).toBeNull();
  const spend = screen.getByRole("link", { name: /See by model/ });
  fireEvent.focus(spend);
  expect(faded()).toEqual([bars()[5], bars()[12]]);
  fireEvent.blur(spend);
  expect(faded()).toHaveLength(0);
  expect(band()).toBeNull();
});
