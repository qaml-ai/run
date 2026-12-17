import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Bar, BarChart, XAxis } from "recharts";
import { ConfigMarkers } from "@/components/obs/config-markers";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("offers Compare runs for the setup selected in a config marker popover", async () => {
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
  fireEvent.click(marker);
  const compare = await screen.findByRole("button", { name: "Compare runs" });
  expect(screen.getByText("cfg aaaa → cfg bbbb")).toBeTruthy();
  fireEvent.click(compare);
  expect(onCompare).toHaveBeenCalledWith(change);
});
