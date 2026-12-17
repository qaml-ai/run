import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Bar, BarChart, CartesianGrid, Tooltip, XAxis, YAxis } from "recharts";
import {
  activePoint, ChartTooltipLine, LimitLine, lineProps, niceTicks, ObsChart, Sparkline, TONES, TOOLTIP_BAND, tooltipProps,
} from "@/components/obs/chart";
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
  expect(Array.from(view.container.querySelectorAll("span.whitespace-nowrap"), part => part.textContent))
    .toEqual(["Dec 12, 10–11 AM", "10 running", "44 queued"]);
  expect(view.container.querySelector(".whitespace-nowrap")?.parentElement?.closest(".whitespace-nowrap")).toBeNull();
  view.rerender(<ChartTooltipLine active={false} payload={payload} format={format} />);
  expect(view.container.textContent).toBe("");
  view.rerender(<ChartTooltipLine active payload={payload} format={() => ""} />);
  expect(view.container.childElementCount).toBe(0);
  view.rerender(<ChartTooltipLine active payload={payload} format={() => []} />);
  expect(view.container.childElementCount).toBe(0);
});

it("keeps the muted hint with the first tooltip line and mutes each extra line separately", () => {
  const row = { running: 10, queued: 4 };
  const format = (r: typeof row) => [`${r.running} running`, `${r.queued} queued`, "usually 2–6"];
  const hint = (r: typeof row) => r.queued ? "Open queue" : undefined;
  const view = render(<ChartTooltipLine active payload={[{ payload: row }]} format={format} hint={hint} />);
  const first = screen.getByText("10 running").closest("div")!;
  expect(first.textContent).toBe("10 running · Open queue");
  expect(first.classList).not.toContain("text-muted-foreground");
  expect(screen.getByText("Open queue").closest(".text-muted-foreground")?.textContent).toBe(" · Open queue");
  expect(Array.from(first.querySelectorAll("span.whitespace-nowrap"), part => part.textContent)).toEqual(["10 running", "Open queue"]);
  const lines = Array.from(first.parentElement!.children);
  expect(lines.slice(1).map(line => line.textContent)).toEqual(["4 queued", "usually 2–6"]);
  for (const line of lines.slice(1)) {
    expect(line.classList).toContain("text-muted-foreground");
    expect(line.querySelector("span.whitespace-nowrap")?.textContent).toBe(line.textContent);
  }
  view.rerender(<ChartTooltipLine active payload={[{ payload: { ...row, queued: 0 } }]} format={format} hint={hint} />);
  expect(screen.getByText("10 running").closest("div")?.textContent).toBe("10 running");
});

it("centres the active line point's ink square on a larger card square", () => {
  expect(lineProps.activeDot).toBe(activePoint);
  const { container } = render(<svg>{lineProps.activeDot({ cx: 20, cy: 50 })}</svg>);
  const squares = Array.from(container.querySelectorAll("rect"), rect =>
    ["x", "y", "width", "height", "fill"].map(attr => rect.getAttribute(attr)));
  expect(squares).toEqual([
    ["14", "44", "12", "12", "var(--card)"],
    ["16", "46", "8", "8", TONES.ink],
  ]);
  expect(activePoint({ cx: 20 })).toBeNull();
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
  expect(screen.getByText("40 queued").getAttribute("x")).toBe(screen.getByText("Limit 10").getAttribute("x"));
});

it("renders all four gallery charts, the live bar and label, midnight dividers and accessible sparklines", async () => {
  sizeChart();
  const { container } = render(<GalleryCharts />);
  const now = await screen.findByText("4 now");
  const square = now.closest("text")?.previousElementSibling;
  expect(square?.matches('rect[width="8"][height="8"]')).toBe(true);
  expect(square?.getAttribute("fill")).toBe(TONES.live);
  const charts = container.querySelectorAll('[data-slot="chart"]');
  expect(charts).toHaveLength(4);
  const dividers = charts[0].querySelectorAll('.recharts-reference-line-line[stroke="var(--border)"]');
  const axis = charts[0].querySelector(".recharts-xAxis .recharts-cartesian-axis-line")!;
  const left = Number(axis.getAttribute("x1"));
  const width = Number(axis.getAttribute("x2")) - left;
  expect(dividers).toHaveLength(6);
  dividers.forEach((line, i) => {
    expect(line.getAttribute("stroke-width")).toBe("1");
    expect(line.getAttribute("x1")).toBe(line.getAttribute("x2"));
    expect(Number(line.getAttribute("x1"))).toBeCloseTo(left + width * (i + 1) * 24 / 160);
  });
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
  vi.spyOn(SVGElement.prototype, "getBoundingClientRect").mockImplementation(function (this: SVGElement) {
    return new DOMRect(0, 0, (this.textContent?.length ?? 0) * 7, 12);
  });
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
  for (const chart of [goals, runs]) {
    const [first, last] = chart.querySelectorAll(".recharts-xAxis-tick-labels text");
    const axis = chart.querySelector(".recharts-xAxis .recharts-cartesian-axis-line")!;
    expect(first.getAttribute("text-anchor")).toBe("start");
    expect(first.getAttribute("x")).toBe(axis.getAttribute("x1"));
    expect(last.getAttribute("text-anchor")).toBe("end");
    expect(last.getAttribute("x")).toBe(axis.getAttribute("x2"));
  }
  const right = (chart: Element) => Number(chart.querySelector(".recharts-xAxis .recharts-cartesian-axis-line")?.getAttribute("x2"));
  expect(right(runs) - right(slots)).toBe(("40 queued".length - "1,500".length) * 7);
  expect(screen.getByText("Runs", { selector: "span.inline-flex" })).toBeTruthy();
  expect(screen.getByText("Failed")).toBeTruthy();
});

it("pairs Worth a look with failed runs and their own usual range on hover and focus", async () => {
  sizeChart();
  const { container } = render(<GalleryCharts />);
  await screen.findByText("4 now");
  const [, , runs, failures] = container.querySelectorAll('[data-slot="chart"]');
  const bars = () => Array.from(failures.querySelectorAll(".recharts-bar-rectangle path"));
  const faded = () => bars().filter(bar => bar.getAttribute("opacity") === "0.35");
  const band = () => failures.querySelector(".recharts-reference-area path");
  expect(failures.querySelector('[aria-label="Failed runs a day"]')).toBeTruthy();
  expect(bars()).toHaveLength(7);
  expect(failures.querySelector("style")?.textContent).toContain("--color-failed: var(--foreground)");
  expect(faded()).toHaveLength(0);
  expect(band()).toBeNull();
  const refunds = screen.getByRole("link", { name: /Open issue/ });
  expect(refunds.textContent).toContain("usually 16–24");
  const code = screen.getByText("create_refund", { selector: "code" });
  expect(code.parentElement?.classList).toContain("[&_code]:font-mono");
  expect(code.parentElement?.classList).toContain("[&_code]:text-xs");
  expect(screen.getByText("claude-sonnet-4-5", { selector: "code" })).toBeTruthy();
  fireEvent.mouseEnter(refunds);
  await waitFor(() => expect(band()).toBeTruthy());
  expect(band()?.getAttribute("fill")).toBe("var(--foreground)");
  expect(band()?.getAttribute("fill-opacity")).toBe("0.065");
  expect(band()?.getAttribute("stroke")).toBe("none");
  expect(band()?.getAttribute("y1")).toBe("16");
  expect(band()?.getAttribute("y2")).toBe("24");
  expect(band()?.getAttribute("clip-path")).toMatch(/^url\(#/);
  expect(faded()).toEqual(bars().slice(0, 3));
  expect(runs.querySelector(".recharts-reference-area")).toBeNull();
  expect(runs.querySelector('[opacity="0.35"]')).toBeNull();
  expect(faded()[0].classList.contains("motion-safe:duration-[120ms]")).toBe(true);
  fireEvent.mouseLeave(refunds);
  expect(faded()).toHaveLength(0);
  expect(band()).toBeNull();
  fireEvent.focus(refunds);
  expect(faded()).toEqual(bars().slice(0, 3));
  fireEvent.blur(refunds);
  fireEvent.focus(screen.getByRole("link", { name: /See by model/ }));
  expect(faded()).toHaveLength(0);
  expect(band()).toBeNull();
});

it("steps up a pale bar and centres the tooltip above it within both edges for pointer and keyboard", async () => {
  sizeChart(600);
  const tipWidth = 240;
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-tooltip-above") ? tipWidth : 0;
  });
  const data = [{ day: "Dec 8", runs: 12 }, { day: "Dec 9", runs: 14, barScale: .5 }, { day: "Dec 10", runs: 8 }];
  const { container } = render(
    <ObsChart config={{ runs: { color: TONES.muted } }} height={220} ariaLabel="Runs">
      <BarChart data={data} margin={{ top: 16, right: 0, bottom: 0, left: 0 }}>
        <XAxis dataKey="day" />
        <YAxis hide domain={[0, 14]} />
        <Tooltip position={{ x: 17, y: 90 }} offset={40} content={<ChartTooltipLine<typeof data[number]> format={row => row.day} />} />
        <Bar dataKey="runs" fill={TONES.muted} />
      </BarChart>
    </ObsChart>,
  );
  const svg = await screen.findByRole("application", { name: "Runs" });
  const classes = container.querySelector('[data-slot="chart"]')!.classList;
  for (const style of ["outline-2", "outline-ring", "outline-offset-2"]) {
    expect(classes).toContain(`[&_.recharts-surface:focus-visible]:${style}`);
  }
  expect(svg.getAttribute("tabindex")).toBe("0");
  const wrapper = svg.closest(".recharts-wrapper")!;
  const tooltip = container.querySelector<HTMLElement>(".recharts-tooltip-wrapper")!;
  vi.spyOn(tooltip, "offsetWidth", "get").mockReturnValue(tipWidth);
  vi.spyOn(tooltip, "offsetHeight", "get").mockReturnValue(26);
  const bars = () => Array.from(svg.querySelectorAll(".recharts-bar-rectangle path"));
  const opacity = () => bars().map(bar => bar.getAttribute("opacity"));
  await waitFor(() => expect(bars()).toHaveLength(3));
  const plotY = Number(svg.querySelector("clipPath rect")!.getAttribute("y"));
  expect(plotY).toBe(30);
  expect(Number(bars()[1].getAttribute("width"))).toBe(Number(bars()[0].getAttribute("width")) / 2);
  const check = (i: number, left: number) => waitFor(() => {
    expect(tooltip.textContent).toBe(data[i].day);
    expect(opacity()).toEqual(data.map((_, index) => index === i ? "1" : "0.35"));
    expect(bars().map(bar => bar.getAttribute("fill"))).toEqual(data.map((_, index) => index === i ? TONES.mid : TONES.muted));
    const bar = bars()[i];
    const centre = Number(bar.getAttribute("x")) + Number(bar.getAttribute("width")) / 2;
    expect(centre).toBe(100 + i * 200);
    expect(tooltip.style.transform).toBe(`translate(${centre}px, ${plotY - 4}px)`);
    const content = tooltip.querySelector<HTMLElement>("[data-tooltip-above]")!;
    expect(content.style.maxWidth).toBe("600px");
    expect(content.querySelector("span.whitespace-nowrap")?.textContent).toBe(data[i].day);
    expect(content.style.transform).toBe(`translate(${left - centre}px, -100%)`);
  });

  fireEvent.mouseMove(wrapper, { clientX: 80, clientY: 140 });
  await check(0, 0);
  fireEvent.mouseMove(wrapper, { clientX: 160, clientY: 40 });
  await check(0, 0);
  fireEvent.mouseLeave(wrapper);
  await waitFor(() => expect(opacity()).toEqual(["1", "1", "1"]));
  expect(bars().map(bar => bar.getAttribute("fill"))).toEqual(data.map(() => TONES.muted));
  fireEvent.focus(svg);
  await check(0, 0);
  fireEvent.keyDown(svg, { key: "ArrowRight" });
  await check(1, 300 - tipWidth / 2);
  fireEvent.keyDown(svg, { key: "ArrowRight" });
  await check(2, 600 - tipWidth);
  fireEvent.keyDown(svg, { key: "ArrowLeft" });
  await check(1, 300 - tipWidth / 2);
  fireEvent.blur(svg);
  await waitFor(() => expect(opacity()).toEqual(["1", "1", "1"]));
});

it.each([5, 60])("lifts a tooltip above its plot and preserves larger margins (top %i)", async top => {
  sizeChart();
  const lift = 13;
  render(
    <ObsChart config={{}} height={220} ariaLabel="Lifted" lift={lift}>
      <BarChart data={[{ day: "Monday", runs: 5 }]} margin={{ top }}>
        <XAxis dataKey="day" />
        <Tooltip content={<ChartTooltipLine<{ day: string }> format={row => row.day} />} />
        <Bar dataKey="runs" />
      </BarChart>
    </ObsChart>,
  );
  const svg = await screen.findByRole("application", { name: "Lifted" });
  const plotY = Number(svg.querySelector("clipPath rect")!.getAttribute("y"));
  expect(plotY).toBe(Math.max(top, TOOLTIP_BAND + lift));
  const wrapper = svg.closest(".recharts-wrapper")!.querySelector<HTMLElement>(".recharts-tooltip-wrapper")!;
  vi.spyOn(wrapper, "offsetWidth", "get").mockReturnValue(120);
  vi.spyOn(wrapper, "offsetHeight", "get").mockReturnValue(26);
  fireEvent.focus(svg);
  await screen.findByText("Monday", { selector: "[data-tooltip-above] span" });
  expect(wrapper.style.transform).toContain(`, ${plotY - 4 - lift}px)`);
});

it.each(["strengthen", "fade"] as const)("uses each series' active colour only on the active stack in %s mode", async hover => {
  sizeChart(600);
  const data = [{ day: "one", a: 3, b: 1, c: 2 }, { day: "two", a: 2, b: 3, c: 1 }];
  const config = {
    a: { color: TONES.muted, activeColor: TONES.live },
    b: { color: TONES.mid, activeColor: TONES.strong },
    c: { color: TONES.ink },
  };
  render(
    <ObsChart config={config} height={220} ariaLabel="Stacks" hover={hover}>
      <BarChart data={data}>
        <XAxis dataKey="day" />
        <Tooltip />
        <Bar dataKey="a" stackId="all" fill={TONES.muted} />
        <Bar dataKey="b" stackId="all" fill={TONES.mid} />
        <Bar dataKey="c" stackId="all" fill={TONES.ink} />
      </BarChart>
    </ObsChart>,
  );
  const svg = await screen.findByRole("application", { name: "Stacks" });
  const wrapper = svg.closest(".recharts-wrapper")!;
  const check = (active?: number) => waitFor(() => {
    const bars = Array.from(svg.querySelectorAll(".recharts-bar-rectangle path"));
    expect(bars.map(bar => bar.getAttribute("fill"))).toEqual([
      active === 0 ? TONES.live : TONES.muted, active === 1 ? TONES.live : TONES.muted,
      active === 0 ? TONES.strong : TONES.mid, active === 1 ? TONES.strong : TONES.mid,
      TONES.ink, TONES.ink,
    ]);
    for (const [i, bar] of bars.entries()) {
      const faded = hover === "fade" && active != null && i % 2 !== active;
      expect(bar.getAttribute("opacity") ?? "1").toBe(faded ? "0.35" : "1");
    }
  });
  await check();
  fireEvent.mouseMove(wrapper, { clientX: 450, clientY: 90 });
  await check(1);
  fireEvent.mouseLeave(wrapper);
  await check();
  fireEvent.focus(svg);
  await check(0);
  fireEvent.keyDown(svg, { key: "ArrowRight" });
  await check(1);
});

it("restores all bars over a gap with no numeric value for any series", async () => {
  sizeChart(600);
  const data = [{ day: "one", runs: 3 }, { day: "gap", unrelated: 7 }, { day: "two", queued: 1 }];
  const { container } = render(
    <ObsChart config={{}} height={220} ariaLabel="History">
      <BarChart data={data}>
        <XAxis dataKey="day" />
        <Tooltip filterNull={false} content={<ChartTooltipLine<typeof data[number]> format={row => row.day} />} />
        <Bar dataKey="runs" stackId="all" />
        <Bar dataKey="queued" stackId="all" />
      </BarChart>
    </ObsChart>,
  );
  const wrapper = container.querySelector(".recharts-wrapper")!;
  const faded = () => container.querySelectorAll('.recharts-bar-rectangle path[opacity="0.35"]');
  fireEvent.mouseMove(wrapper, { clientX: 500, clientY: 90 });
  await waitFor(() => expect(container.querySelector("[data-tooltip-above]")?.textContent).toBe("two"));
  await waitFor(() => expect(faded().length).toBeGreaterThan(0));
  fireEvent.mouseMove(wrapper, { clientX: 300, clientY: 90 });
  await waitFor(() => expect(container.querySelector("[data-tooltip-above]")?.textContent).toBe("gap"));
  expect(faded()).toHaveLength(0);
});

it("fades other stacks on hover and arrow keys, preserving both colours and grouping counts", async () => {
  sizeChart();
  const { container } = render(<GalleryCharts />);
  await screen.findByText("4 now");
  const runs = container.querySelectorAll('[data-slot="chart"]')[2];
  const svg = runs.querySelector(".recharts-surface")!;
  const wrapper = runs.querySelector(".recharts-wrapper")!;
  const bars = () => Array.from(runs.querySelectorAll(".recharts-bar-rectangle path"));
  const unfaded = () => bars().filter(bar => bar.getAttribute("opacity") === "1");
  const tooltip = (text: string) => waitFor(() => expect(runs.querySelector("[data-tooltip-above]")?.textContent).toBe(text));
  expect(bars()).toHaveLength(14);
  fireEvent.mouseMove(wrapper, { clientX: 490, clientY: 88 });
  await tooltip("Dec 13 · 1,171 runs · 41 failed");
  expect(unfaded()).toEqual([bars()[5], bars()[12]]);
  expect(unfaded().map(bar => bar.getAttribute("fill"))).toEqual(["var(--color-runs)", "var(--color-failed)"]);
  expect(runs.querySelectorAll('path[opacity="0.35"]')).toHaveLength(12);
  fireEvent.mouseLeave(wrapper);
  await waitFor(() => expect(unfaded()).toHaveLength(14));
  fireEvent.focus(svg);
  await tooltip("Dec 8 · 1,095 runs · 15 failed");
  expect(unfaded()).toEqual([bars()[0], bars()[7]]);
  fireEvent.keyDown(svg, { key: "ArrowRight" });
  await tooltip("Dec 9 · 1,103 runs · 13 failed");
  expect(unfaded()).toEqual([bars()[1], bars()[8]]);
  fireEvent.blur(svg);
  await waitFor(() => expect(unfaded()).toHaveLength(14));
});
