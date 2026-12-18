import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { DrawerHost } from "@/components/obs/drawer-host";
import { waitForDrawerFocus } from "./drawer-fixtures";

afterAll(waitForDrawerFocus);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/console/");
});

it("reads only visible sessions and missing titles as 200 runs in 200 sessions expand", async () => {
  const now = Date.now();
  const runs = Array.from({ length: 200 }, (_, i) => ({
    id: "run_" + i, sessionId: "s" + i, agent: "support", personId: "alice",
    status: "completed", costUsd: 1, durationMs: 200, startedAt: now - i * 1000,
    failedTools: [], toolErrorCount: 0, title: i % 5 === 0 ? null : "Indexed title " + i,
  }));
  const window = { since: now - 86400000, until: now };
  const scope = { filters: {} };
  const details: string[] = [], histories: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = new URL(url, location.origin).pathname.replace("/console/v3/", "");
    if (path === "me") return Response.json({ name: "Test" });
    if (path === "people/alice") return Response.json({ id: "alice", aliases: ["Alice"], firstSeen: now });
    if (path === "runs") return Response.json({ runs, scope });
    if (path === "runs/summary") return Response.json({
      window, scannedWindow: window, scope, counts: { groupsTotal: 200 }, groups: [],
      totals: { runs: 200, costUsd: 200, failed: 0, toolErrors: 0 },
    });
    const [, id, resource] = path.split("/");
    if (resource === "history") {
      histories.push(id);
      return Response.json({ messages: [{ role: "user", runId: "run_" + id.slice(1), content: { text: "History " + id } }] });
    }
    details.push(id);
    return Response.json({ id, agent: "support", status: "idle" });
  }));
  history.replaceState(null, "", "/console/usage?person=alice");
  render(<DrawerHost />);
  for (const n of [25, 50]) {
    if (n > 25) fireEvent.click(screen.getByText("Show 25 more"));
    // Session rows quote their latest message too, so the run is found in the runs table.
    const table = () => within(screen.getByRole("table"));
    await waitFor(() => expect(table().getByText(new RegExp("History s" + (n - 5)))).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText("Idle")).toHaveLength(n));
    expect(table().getByText(new RegExp("Indexed title " + (n - 1)))).toBeTruthy();
    const visible = runs.slice(0, n);
    expect(details.sort()).toEqual(visible.map(run => run.sessionId).sort());
    expect(histories.sort()).toEqual(visible.filter(run => !run.title).map(run => run.sessionId).sort());
  }
});
