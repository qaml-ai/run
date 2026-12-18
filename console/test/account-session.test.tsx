import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAgentIndex } from "@/lib/agent-index";
import { selectApi } from "@/lib/client/api";
import { knownRun, listRuns } from "@/lib/client/runs";
import { nudgeAccount } from "@/lib/mcp-nudge";
import { switchTeam } from "@/lib/team";
import { App } from "@/main";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));
vi.mock("@/pages/agents", () => ({ AgentsPage: () => null }));

const me = { tenantId: "team-a", accountId: "alice", tenant: "team-a", name: "Alice" };
const other = { ...me, tenantId: "team-b", tenant: "team-b" };
const reload = vi.fn();
const mePath = "/console/v2/me";
const billing = "/console/v2/billing";
const head = "/console/v3/sessions?limit=200&order=recent";
const pending = () => Promise.withResolvers<Response>();

class Channel {
  static tab: Channel;
  postMessage = vi.fn();
  close = vi.fn();
  onmessage?: (event: MessageEvent) => void;
  constructor(readonly name: string) { Channel.tab = this; }
  receive(data: string) { this.onmessage?.(new MessageEvent("message", { data })); }
}

beforeEach(() => {
  selectApi(true);
  vi.useFakeTimers();
  history.replaceState(null, "", "/console/agents");
  localStorage.setItem("camelrun:setup:team-a", "skipped");
  // This is about the shell's sign-in and polling around the old console's pages, which it mocks.
  localStorage.setItem(`camelrun.preview:${nudgeAccount(me)}`, "off");
  vi.stubGlobal("location", Object.assign(new URL(location.href), { reload }));
  vi.stubGlobal("BroadcastChannel", Channel);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  history.replaceState(null, "", "/console/");
  reload.mockReset();
});

async function start(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url === mePath + "/v1-migration") return Response.json({ notice: null });
    return respond(url, init);
  });
  vi.stubGlobal("fetch", fetch);
  render(<App />);
  await act(async () => {});
  return fetch;
}

it("drops the previous console's unscoped sent-run ids on sign-in", async () => {
  localStorage.setItem("camelrun.sent-runs:shared", '["unowned"]');
  await start(path => {
    if (path === mePath) return Response.json(me);
    if (path === billing) return Response.json({ balanceUsd: 12 });
    return Response.json({ sessions: [] });
  });
  expect(localStorage.getItem("camelrun.sent-runs:shared")).toBeNull();
});

it("announces a switch only after success and leaves the originating tab to navigate home", async () => {
  let ok = false;
  await start(path => {
    if (path === mePath) return Response.json(me);
    if (path === billing) return Response.json({ balanceUsd: 12 });
    if (path === "/console/auth/teams/switch") return Response.json({ team: { id: "team-b" } }, { status: ok ? 200 : 403 });
    return Response.json({ sessions: [] });
  });
  const channel = Channel.tab;
  channel.postMessage.mockClear();
  await expect(switchTeam("team-b")).rejects.toMatchObject({ status: 403 });
  expect(channel.postMessage).not.toHaveBeenCalled();
  ok = true;
  await act(async () => { await switchTeam("team-b"); });
  expect(channel.postMessage).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(reload).not.toHaveBeenCalled();
});

it("aborts the old team's billing and 200-session walk, forgets cached runs and reloads exactly once", async () => {
  const bill = pending(), page = pending();
  const sessions = Array.from({ length: 200 }, (_, i) => ({ id: "a" + i, key: "a" + i, updatedAt: i }));
  const fetch = await start(path => {
    if (path === mePath) return Response.json(me);
    if (path === head) return Response.json({ sessions, total: 201, nextCursor: "older" });
    if (path === billing) return bill.promise;
    if (path.startsWith(head + "&cursor=")) return page.promise;
    if (path.includes("/runs?")) return Response.json({
      scope: { filters: {} }, runs: [{ id: "old", runId: "old", sessionId: "a1", agentId: "a1" }],
    });
    throw new Error(path);
  });
  const { result } = renderHook(() => useAgentIndex());
  expect(result.current.agents).toHaveLength(200);
  await listRuns({ since: 0, until: 100 });
  expect(knownRun("old")?.sessionId).toBe("a1");
  const reads = fetch.mock.calls.filter(([url]) => url === billing || url.startsWith(head + "&cursor="));
  expect(reads).toHaveLength(2);
  const channel = Channel.tab;
  act(() => {
    channel.receive("switch");
    channel.receive("switch");
  });
  expect(reads.every(([, init]) => init.signal?.aborted)).toBe(true);
  expect(knownRun("old")).toBeUndefined();
  expect(result.current.agents).toBeUndefined();
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(reload).toHaveBeenCalledTimes(1);
  await act(async () => {
    page.resolve(Response.json({ sessions: [{ id: "b1" }], total: 1 }));
    bill.resolve(Response.json({ balanceUsd: 123 }));
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(screen.queryByText("$123.00")).toBeNull();
  expect(result.current.agents).toBeUndefined();
  expect(fetch.mock.calls.filter(([path]) => path === billing)).toHaveLength(1);
});

it.each([
  ["the same team", me, false],
  ["another team", other, true],
  ["another account in the same team", { ...me, accountId: "bob" }, true],
  ["signed out", null, true],
] as const)("checks identity before resuming both polls after a missed event (%s)", async (_, current, changed) => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const check = pending();
  let initial = true;
  const fetch = await start(path => {
    if (path === mePath) return initial ? Response.json(me) : check.promise;
    if (path === billing) return Response.json({ balanceUsd: initial ? 12 : 90 });
    return Response.json({ sessions: [] });
  });
  initial = false;
  fetch.mockClear();
  expect(within(screen.getByRole("complementary")).getByText("$12.00")).toBeTruthy();
  visibility.mockReturnValue("hidden");
  hidden.mockReturnValue(true);
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(fetch).not.toHaveBeenCalled();
  visibility.mockReturnValue("visible");
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([mePath]);
  await act(async () => { check.resolve(current ? Response.json(current) : new Response(null, { status: 401 })); });
  if (changed) {
    expect(reload).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([mePath]);
    expect(screen.queryByText("$90.00")).toBeNull();
  } else {
    expect(reload).not.toHaveBeenCalled();
    expect(fetch.mock.calls.map(([path]) => path).sort()).toEqual([billing, mePath, head]);
    expect(within(screen.getByRole("complementary")).getByText("$90.00")).toBeTruthy();
  }
});

it("checks again if the tab was hidden and shown during an earlier identity check", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const earlier = pending();
  let attempts = 0;
  const fetch = await start(path => {
    if (path === mePath) {
      attempts++;
      if (attempts === 2) return earlier.promise;
      return Response.json(attempts === 1 ? me : other);
    }
    return Response.json({ sessions: [], balanceUsd: 12 });
  });
  fetch.mockClear();
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  visibility.mockReturnValue("hidden");
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  visibility.mockReturnValue("visible");
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await act(async () => { earlier.resolve(Response.json(me)); });
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([mePath, mePath]);
  expect(reload).toHaveBeenCalledOnce();
});

it("doesn't let a temporary identity failure release a poll under another team's cookie", async () => {
  let attempts = 0;
  const fetch = await start(path => {
    if (path === mePath) {
      attempts++;
      if (attempts === 2) return new Response(null, { status: 503 });
      return Response.json(attempts === 1 ? me : other);
    }
    return Response.json({ sessions: [], balanceUsd: 12 });
  });
  fetch.mockClear();
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(reload).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([mePath, mePath]);
  expect(reload).toHaveBeenCalledOnce();
});

it("receives another tab's storage signal without BroadcastChannel", async () => {
  vi.stubGlobal("BroadcastChannel", undefined);
  await start(path => Response.json(path === mePath ? me : { sessions: [], balanceUsd: 12 }));
  act(() => { dispatchEvent(new StorageEvent("storage", { key: "camelrun:session", newValue: "changed" })); });
  expect(reload).toHaveBeenCalledOnce();
});
