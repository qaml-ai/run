import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useApi } from "../web/lib/api";
import { useOnboarding, usePoll } from "../web/lib/onboarding";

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
const agents = "/console/v2/agents";
const usage = "/console/v2/usage?days=90";
const all = [tokens, agents, usage];
const turn = { kind: "turn", responses: 1 };

it("stops polling completed sources when key finishes first", async () => {
  const now = Date.now();
  const agent = { key: "helper", createdAt: now, updatedAt: now + 1 };
  const responses: Record<string, unknown> = {
    [tokens]: { tokens: [] }, [agents]: { agents: [] }, [usage]: { days: [] },
  };
  const fetch = vi.fn(async (path: string) => Response.json(responses[path]));
  vi.stubGlobal("fetch", fetch);
  const { result } = renderHook(() => useOnboarding(interval));
  const requests = () => fetch.mock.calls.map(([path]) => path);
  expect(requests()).toEqual(all);
  fetch.mockClear();

  responses[tokens] = { tokens: [{ id: "key" }] };
  responses[agents] = { agents: [{ ...agent, key: "playground" }] };
  responses[usage] = { days: [turn] };
  await tick();
  expect(requests()).toEqual(all);
  expect(result.current.code.map(step => step.done)).toEqual([true, true, false]);
  fetch.mockClear();

  responses[agents] = { agents: [agent] };
  await tick();
  expect(requests()).toEqual([agents, usage]);
  expect(result.current.complete).toBe(true);
  fetch.mockClear();
  await tick(2);
  expect(requests()).toEqual([]);
  await act(() => result.current.reload());
  expect(requests()).toEqual(all);
});

it("completes setup and stops polling all sources when code runs without an API key (MCP)", async () => {
  const now = Date.now();
  const agent = { key: "helper", createdAt: now, updatedAt: now + 1 };
  const responses: Record<string, unknown> = {
    [tokens]: { tokens: [] }, [agents]: { agents: [] }, [usage]: { days: [] },
  };
  const fetch = vi.fn(async (path: string) => Response.json(responses[path]));
  vi.stubGlobal("fetch", fetch);
  const { result } = renderHook(() => useOnboarding(interval));
  const requests = () => fetch.mock.calls.map(([path]) => path);
  expect(requests()).toEqual(all);
  fetch.mockClear();

  responses[agents] = { agents: [agent] };
  responses[usage] = { days: [turn] };
  await tick();
  expect(requests()).toEqual(all);
  expect(result.current.code.map(step => step.done)).toEqual([true, true, true]);
  expect(result.current.complete).toBe(true);
  fetch.mockClear();
  await tick(2);
  expect(requests()).toEqual([]);
  await act(() => result.current.reload());
  expect(requests()).toEqual(all);
});

it("retries a setup source that has never loaded, even after the other steps finish", async () => {
  let retry = false;
  const fetch = vi.fn(async (path: string) => {
    if (path === tokens) return retry ? Response.json({ tokens: [] }) : new Response(null, { status: 503 });
    if (path === agents) return Response.json({ agents: [{ key: "helper", running: true, createdAt: Date.now() }] });
    return Response.json({ days: [turn] });
  });
  vi.stubGlobal("fetch", fetch);
  const { result } = renderHook(() => useOnboarding(interval));
  await act(async () => {});
  expect(result.current.failed).toBe(true);
  fetch.mockClear();
  retry = true;
  await tick();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([tokens]);
  expect(result.current.loaded).toBe(true);
  expect(result.current.failed).toBe(false);
});
