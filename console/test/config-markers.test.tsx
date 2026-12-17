import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Bar, BarChart, XAxis } from "recharts";
import { ConfigMarkers } from "@/components/obs/config-markers";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("compares runs from the config marker's diamond", async () => {
  const change = { day: "2026-12-14", at: +new Date(2026, 11, 14, 9), agent: "support", fromHash: "aaaa1234", toHash: "bbbb5678" };
  const onCompare = vi.fn();
  render(
    <BarChart width={640} height={220} data={[{ day: change.day, runs: 20 }]}>
      <XAxis dataKey="day" />
      <Bar dataKey="runs" isAnimationActive={false} />
      <ConfigMarkers changes={[change]} days={[change.day]} onCompare={onCompare} />
    </BarChart>,
  );
  const marker = await screen.findByRole("button", { name: /support changed on/ });
  const diamond = marker.querySelector<HTMLElement>(".rotate-45")!;
  expect([diamond.style.width, diamond.style.height]).toEqual(["7px", "7px"]);
  // Hovering opens a tooltip listing each change with Compare runs (see the gallery); the diamond compares the first.
  expect(marker.getAttribute("aria-label")).toMatch(/Compare runs$/);
  fireEvent.click(marker);
  expect(onCompare).toHaveBeenCalledWith(change);
});
