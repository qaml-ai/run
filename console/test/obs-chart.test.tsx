import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { ChartTooltipLine, LimitLine, ObsChart, Sparkline, TONES } from "@/components/obs/chart";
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
