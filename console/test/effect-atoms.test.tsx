import { RegistryProvider } from "@effect/atom-react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AdminActivityTrend } from "../web/pages/admin-activity-trend";
import { UsagePage } from "../web/pages/usage";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("interrupts both agent usage reads when the range changes and ignores their late results", async () => {
  history.replaceState(null, "", "/console/usage?days=7");
  const old = Promise.withResolvers<string>();
  const previous: (AbortSignal | null | undefined)[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const totals = { cost: 1, responses: 1, input: 1, output: 1, vmMs: 0, agentMs: 0 };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const params = new URL(path, location.origin).searchParams;
    if (params.get("by") !== "agent") {
      return Response.json({ days: [{ ...totals, day: today, model: "openai/gpt-5", kind: "turn", platformCost: 1 }] });
    }
    const days = Number(params.get("days"));
    let key = "current-agent";
    if (days === 7 || days === 14) {
      previous.push(init.signal);
      key = await old.promise;
    }
    return Response.json({
      days: [],
      agents: [{ ...totals, agentId: `agt_${key}`, agentKey: key, deleted: false, models: [] }],
      otherAgents: null,
      unattributed: { ...totals, cost: 0, responses: 0, input: 0, output: 0 },
      attributedSince: "2025-01-01",
    });
  }));

  render(<UsagePage />, { wrapper: RegistryProvider });
  await waitFor(() => expect(previous).toHaveLength(2));
  expect(previous.every(signal => signal?.aborted === false)).toBe(true);
  fireEvent.click(await screen.findByRole("button", { name: "30 days" }));
  expect(await screen.findByRole("link", { name: "current-agent" })).toBeTruthy();
  expect(previous.every(signal => signal?.aborted)).toBe(true);

  await act(async () => old.resolve("previous-agent"));
  expect(screen.queryByRole("link", { name: "previous-agent" })).toBeNull();
  expect(screen.getByRole("link", { name: "current-agent" })).toBeTruthy();
});

it("replaces an ops trend read on refresh and displays the current failure", async () => {
  const old = Promise.withResolvers<Response>();
  const fetch = vi.fn((_path: string, _init: RequestInit) =>
    Promise.resolve(Response.json({ error: "unavailable" }, { status: 503 }))).mockReturnValueOnce(old.promise);
  vi.stubGlobal("fetch", fetch);
  const { rerender } = render(<AdminActivityTrend refresh={0} />, { wrapper: RegistryProvider });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const [path, init] = fetch.mock.calls[0];
  expect(path).toBe("/api/activity-trend?days=14");
  expect(init).toMatchObject({ method: "GET", cache: "no-store", credentials: "same-origin" });
  expect(screen.getByText("Loading activity trend…")).toBeTruthy();

  rerender(<AdminActivityTrend refresh={1} />);
  expect(await screen.findByText("The activity trend could not be loaded. Use Refresh to try again.")).toBeTruthy();
  expect(init.signal?.aborted).toBe(true);
  await act(async () => old.resolve(Response.json({ generated_at: "2026-12-03T00:00:00Z", daily: [] })));
  expect(screen.queryByText("No daily records are available.")).toBeNull();
});
