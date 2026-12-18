import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { midnightSplits } from "@/lib/client/agents";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import type { SqlResult } from "@/lib/client/types";
import { RunsCalendar } from "@/pages/sessions/session/conversation/calendar";
import { now, renderConversation, run, session } from "./finish-sessions-fixtures";

vi.mock("@/lib/client/api", () => import("./finish-sessions-api"));

const midnight = +new Date(2026, 11, 13);
const busyDay = "Sun, Dec 13 · 2 runs · 1 failed";
const grid = () => screen.findByRole("group", { name: "Runs a day in this session" });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  history.replaceState(null, "", "/console/sessions/s1?range=30d");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  history.replaceState(null, "", "/");
});

// The SQL response groups each UTC date into parts separated by local midnights.
// A six-month window can have two different offsets across daylight saving time.
function withActivity(since = session.createdAt) {
  const iso = new Date(midnight).toISOString();
  const part = midnightSplits(since, now).filter(time => time <= iso.slice(11, 16)).length;
  const rows = [{ utc_day: iso.slice(0, 10), part, runs: 2, failed: 1 }];
  vi.mocked(api.sql).mockResolvedValue({
    rows, coverage: { dataStartAt: null, truncated: false }, truncated: false, cut: false,
  } as SqlResult<typeof rows[number]>);
}

it("reserves 112px while loading and caps the conversation calendar below xl", async () => {
  withActivity();
  renderConversation([run("first", midnight)]);
  const card = screen.getByRole("region", { name: "Runs a day" });
  expect(card.classList.contains("max-xl:max-w-[300px]")).toBe(true);
  const skeleton = card.querySelector('[data-slot="skeleton"]')!;
  expect(skeleton.classList.contains("h-[112px]")).toBe(true);
  await grid();
  expect(skeleton.isConnected).toBe(false);
});

it("shows the session's first day, legend and activity and only picks days with runs", async () => {
  withActivity();
  const pick = vi.fn();
  render(<RunsCalendar sessionId={session.id} createdAt={session.createdAt} onPickDay={pick} />);
  const days = within(await grid());
  expect(screen.getByRole("heading", { name: "Runs a day" })).toBeTruthy();
  expect(screen.getByText("Since Dec 8")).toBeTruthy();
  expect(screen.getByText("Ran")).toBeTruthy();
  expect(screen.getByText("A run failed")).toBeTruthy();
  expect(vi.mocked(api.sql).mock.calls[0][0]).toContain("'s1'");
  const empty = days.getByRole("button", { name: "Sat, Dec 12 · no runs" });
  expect(empty.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(empty);
  expect(pick).not.toHaveBeenCalled();
  fireEvent.click(days.getByRole("button", { name: busyDay }));
  expect(pick).toHaveBeenCalledExactlyOnceWith("2026-12-13");
  const outlined = days.getAllByRole("button").filter(day => day.classList.contains("outline-foreground"));
  expect(outlined).toEqual([days.getByRole("button", { name: "Today · no runs" })]);
});

it("clips an old session to 26 weeks including the current week", async () => {
  const start = +new Date(2026, 5, 21);
  withActivity(start);
  render(<RunsCalendar sessionId={session.id} createdAt={+new Date(2025, 0, 1)} onPickDay={vi.fn()} />);
  const days = within(await grid());
  expect(screen.getByText("Last 6 months")).toBeTruthy();
  expect(days.getAllByRole("button")[0].getAttribute("aria-label")).toBe("Sun, Jun 21 · no runs");
  expect(days.getByRole("button", { name: busyDay })).toBeTruthy();
});

it("removes the whole card when the activity read returns zero runs", async () => {
  const { container } = render(<RunsCalendar sessionId={session.id} createdAt={session.createdAt} onPickDay={vi.fn()} />);
  await waitFor(() => expect(container.childElementCount).toBe(0));
  expect(api.sql).toHaveBeenCalledOnce();
});

it("explains unavailable analytics without drawing empty days", async () => {
  vi.mocked(api.sql).mockRejectedValue(new ApiError(503, "Unavailable", "analytics_backend_unavailable"));
  render(<RunsCalendar sessionId={session.id} createdAt={session.createdAt} onPickDay={vi.fn()} />);
  expect(await screen.findByText("Runs a day can't load right now.")).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Runs a day in this session" })).toBeNull();
});

it("pushes the earliest run on the local day and scrolls to the same anchor on a second click", async () => {
  withActivity();
  renderConversation([
    run("later", midnight + 60_000, { status: "failed" }),
    run("first", midnight),
    run("yesterday", midnight - 1),
  ]);
  const day = within(await grid()).getByRole("button", { name: busyDay });
  const push = vi.spyOn(history, "pushState");
  fireEvent.click(day);
  expect(location.pathname + location.search + location.hash).toBe("/console/sessions/s1?range=30d#first");
  expect(push).toHaveBeenCalledOnce();
  const scroll = vi.spyOn(document.getElementById("first")!, "scrollIntoView");
  fireEvent.click(day);
  expect(push).toHaveBeenCalledOnce();
  expect(scroll).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
});
