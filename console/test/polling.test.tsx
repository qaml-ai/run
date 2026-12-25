import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useApi } from "../web/lib/api";
import { saveProgress, setupRuns } from "../web/lib/setup-runs";
import { setSetupAccount, useOnboarding, usePoll } from "../web/lib/onboarding";

const interval = 3_000;
const tick = (times = 1) => act(() => vi.advanceTimersByTimeAsync(times * interval));
const visibilityChanged = () => act(() => { document.dispatchEvent(new Event("visibilitychange")); });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("loads and manually reloads while hidden, and catches up once for skipped API polls", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const { result, unmount } = renderHook(() => useApi("/v2/billing", interval));
  expect(fetch).toHaveBeenCalledTimes(1);
  await tick(3);
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(() => result.current.reload());
  expect(fetch).toHaveBeenCalledTimes(2);

  visibility.mockReturnValue("visible");
  visibilityChanged();
  visibilityChanged();
  expect(fetch).toHaveBeenCalledTimes(3);
  await tick();
  expect(fetch).toHaveBeenCalledTimes(4);

  visibility.mockReturnValue("hidden");
  await tick();
  unmount();
  visibility.mockReturnValue("visible");
  visibilityChanged();
  await tick();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("starts the interval over after a catch-up, so the next poll is a full interval later", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", fetch);
  renderHook(() => useApi("/v2/billing", interval));
  expect(fetch).toHaveBeenCalledTimes(1);
  // Hidden through one tick, then visible just before the next one would fire.
  await act(() => vi.advanceTimersByTimeAsync(interval * 2 - 100));
  visibility.mockReturnValue("visible");
  visibilityChanged();
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(interval));
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("only catches up usePoll after a missed tick, using the latest enabled callback", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const first = vi.fn(), next = vi.fn();
  const { rerender } = renderHook(({ callback, enabled }) => usePoll(callback, interval, enabled), {
    initialProps: { callback: first, enabled: true },
  });
  visibility.mockReturnValue("visible");
  visibilityChanged();
  expect(first).not.toHaveBeenCalled();

  visibility.mockReturnValue("hidden");
  await tick(2);
  rerender({ callback: next, enabled: true });
  visibility.mockReturnValue("visible");
  visibilityChanged();
  visibilityChanged();
  expect(first).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  await tick();
  expect(next).toHaveBeenCalledTimes(2);

  visibility.mockReturnValue("hidden");
  await tick();
  rerender({ callback: next, enabled: false });
  visibility.mockReturnValue("visible");
  visibilityChanged();
  expect(next).toHaveBeenCalledTimes(2);
});

const tokens = "/console/v2/tokens";

it("polls missing inputs only, stops when a key arrives and still reloads both on demand", async () => {
  setSetupAccount("poll_key");
  let key = false;
  const fetch = vi.fn(async (path: string) => {
    expect(path).toBe(tokens);
    return Response.json({ tokens: key ? [{ id: "key" }] : [] });
  });
  vi.stubGlobal("fetch", fetch);
  const index = { agents: [], reload: vi.fn(async () => {}) };
  const { result } = renderHook(() => useOnboarding(index, interval));
  await act(async () => {});
  key = true;
  await tick();
  expect(result.current.complete).toBe(false);
  await tick(2);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(index.reload).not.toHaveBeenCalled();
  await act(() => result.current.reload());
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(index.reload).toHaveBeenCalledOnce();
});

it("stops polling without a key after a successful attributed MCP run", async () => {
  setSetupAccount("poll_mcp");
  const fetch = vi.fn(async () => Response.json({ tokens: [] }));
  vi.stubGlobal("fetch", fetch);
  const index = { agents: [], reload: vi.fn(async () => {}) };
  const { result } = renderHook(() => useOnboarding(index, interval));
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  act(() => saveProgress({ ...setupRuns(), success: { session: "agt_1", run: "run_1", first: true, origin: "claude" } }));
  expect(result.current.complete).toBe(true);
  await tick(2);
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(() => result.current.reload());
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(index.reload).toHaveBeenCalledOnce();
});

it("retries tokens after an error without polling the already loaded index", async () => {
  setSetupAccount("poll_retry");
  const fetch = vi.fn(async () => Response.json({ tokens: [] })).mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const index = { agents: [], reload: vi.fn(async () => {}) };
  const { result } = renderHook(() => useOnboarding(index, interval));
  await act(async () => {});
  expect(result.current.failed).toBe(true);
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(index.reload).not.toHaveBeenCalled();
  expect(result.current.loaded).toBe(true);
  expect(result.current.failed).toBe(false);
});
