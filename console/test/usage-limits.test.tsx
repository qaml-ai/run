import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { formatDuration } from "../web/lib/format";
import { UsagePage } from "../web/pages/usage";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function show(events: number) {
  history.replaceState(null, "", "/console/usage?days=7");
  const totals = { events, refused: events, expired: 0, queued: 0, avgWaitMs: null, p90WaitMs: null };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(
    path === "/console/v2/admission-events/summary?days=7&groupBy=kind"
      ? { totals: { ...totals, p90WaitMs: 2400 }, groups: events ? [{ key: "agent_busy", ...totals }] : [] }
      : { days: [] },
  )));
  render(<UsagePage />);
}

it("keeps the no-limit state compact", async () => {
  show(0);
  expect(await screen.findByText("No concurrency, rate, queue, or browser limits hit in this window.")).toBeTruthy();
  expect(screen.queryByText("Refused")).toBeNull();
});

it("shows refusals before the first spend", async () => {
  show(3);
  const row = await screen.findByRole("row", { name: /agent busy/ });
  expect(within(row).getByText("3")).toBeTruthy();
  for (const label of ["Refused", "Queued", "Expired", "p90 wait"]) expect(screen.getByText(label, { selector: "dt" })).toBeTruthy();
  expect(screen.getByText(formatDuration(2400))).toBeTruthy();
});
