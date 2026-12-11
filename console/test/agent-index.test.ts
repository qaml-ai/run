import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  HEAD_LIMIT, WALK_LIMIT, WALK_REFRESH_MS, reloadAgentIndex, resetAgentIndex,
  setAgentIndexAccount, useAgentIndex, useAgentSearch,
} from "@/lib/agent-index";
import type { AgentSummary } from "@/lib/api";

const headPath = "/console/v2/agents";
const pagePath = headPath + "?limit=200&order=recent";
const failures24h = { agents: 2, runs: 4 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const unavailable = () => json({ error: { code: "unavailable" } }, 503);

function agent(n: number): AgentSummary {
  const id = `agt_${String(n).padStart(4, "0")}`;
  return { id, key: id, updatedAt: 10_000 - n, createdAt: 1, model: "model", branch: "main", definition: null, repoId: null };
}
const batch = (offset = 0, length = HEAD_LIMIT) => Array.from({ length }, (_, i) => agent(offset + i));
const head = () => json({ agents: batch(), failures24h });

function stubFetch(respond: (path: string) => Response | Promise<Response>) {
  const fetch = vi.fn(respond);
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

// Some fetches deliberately finish after their AbortSignal fires.
function pending() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}
const settle = () => act(async () => {});
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  resetAgentIndex();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("gets a small account in one head read and sorts ties by descending id", async () => {
  const tied = { ...agent(2), updatedAt: agent(0).updatedAt };
  const fetch = stubFetch(() => json({ agents: [agent(1), agent(0), tied] }));
  const { result } = renderHook(() => useAgentIndex());
  expect(result.current.agents).toBeUndefined();
  await settle();
  expect(result.current).toMatchObject({ agents: [tied, agent(0), agent(1)], complete: true, walking: false, total: 3 });
  expect(result.current.failures24h).toBeUndefined();
  await advance(WALK_REFRESH_MS);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([headPath]);
});

it("publishes walk progress, follows opaque cursors, and keeps the head's copy of each agent", async () => {
  const last = pending();
  const cursor = "+/abc?= &";
  const recent = batch().map(a => ({ ...a, failedRuns24h: 2 }));
  const fetch = stubFetch(path => {
    if (path === headPath) return json({ agents: recent, failures24h });
    if (path === pagePath) return json({ agents: batch(1), total: 205, nextCursor: cursor });
    return last.promise;
  });
  const { result } = renderHook(() => useAgentIndex());
  await settle();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([headPath, pagePath, pagePath + "&cursor=" + encodeURIComponent(cursor)]);
  expect(result.current).toMatchObject({ complete: false, walking: true, failures24h, total: 205 });
  expect(result.current.agents).toEqual([...recent, agent(200)]);
  await act(async () => { last.resolve(json({ agents: batch(199, 3), total: 204 })); });
  expect(result.current).toMatchObject({ complete: true, walking: false, total: 202, failures24h });
  expect(result.current.agents).toEqual([...recent, agent(200), agent(201)]);
});

it("stops after ten pages and keeps the last server total", async () => {
  let loaded = 0;
  const fetch = stubFetch(path => {
    if (path === headPath) return head();
    const agents = batch(loaded);
    loaded += agents.length;
    return json({ agents, total: WALK_LIMIT + loaded, nextCursor: String(loaded) });
  });
  const { result } = renderHook(() => useAgentIndex());
  await settle();
  expect(fetch).toHaveBeenCalledTimes(11);
  expect(result.current).toMatchObject({ complete: false, walking: false, total: 2 * WALK_LIMIT });
  expect(result.current.agents).toEqual(batch(0, WALK_LIMIT));
});

it("shares the fastest poll, keeps it across rerenders, and stops when the subscribers leave", async () => {
  const fetch = stubFetch(() => json({ agents: [] }));
  const slow = renderHook(() => useAgentIndex({ pollMs: 30_000 }));
  await settle();
  const fast = renderHook(() => useAgentIndex({ pollMs: 10_000 }));
  expect(fetch).toHaveBeenCalledTimes(1);
  await advance(3_000);
  fast.rerender();
  await advance(6_999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  await advance(20_000);
  expect(fetch).toHaveBeenCalledTimes(4);
  fast.unmount();
  await advance(29_999);
  expect(fetch).toHaveBeenCalledTimes(4);
  await advance(1);
  expect(fetch).toHaveBeenCalledTimes(5);
  slow.unmount();
  await advance(60_000);
  expect(fetch).toHaveBeenCalledTimes(5);
});

it("reads immediately for a faster subscriber on stale data and coalesces concurrent reads", async () => {
  const next = pending();
  const fetch = stubFetch(() => json({ agents: [] }));
  renderHook(() => useAgentIndex());
  await settle();
  await advance(2_000);
  fetch.mockImplementationOnce(() => next.promise);
  const fast = renderHook(({ enabled }) => useAgentIndex({ pollMs: 5_000, enabled }), { initialProps: { enabled: false } });
  expect(fetch).toHaveBeenCalledTimes(1);
  fast.rerender({ enabled: true });
  const reload = reloadAgentIndex();
  await advance(10_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => { next.resolve(json({ agents: [agent(1)] })); await reload; });
  // The reload asked while that read was on its way gets one more read, from after it asked.
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fast.result.current.agents).toEqual([]);
});

it("reload forces a fresh walk and its completed pages drop deleted agents", async () => {
  const refresh = pending();
  const fetch = stubFetch(path => path === headPath ? head() : json({ agents: [agent(201)], total: 201 }));
  const { result } = renderHook(() => useAgentIndex({ pollMs: 5_000 }));
  await settle();
  expect(result.current.agents?.at(-1)).toEqual(agent(201));
  await advance(5_000);
  expect(fetch).toHaveBeenCalledTimes(3);
  fetch.mockImplementation(path => path === headPath ? head() : refresh.promise);
  await act(reloadAgentIndex);
  // A refresh runs quietly: what's shown stays, complete, until the new walk ends.
  expect(result.current.walking).toBe(false);
  expect(result.current.complete).toBe(true);
  expect(result.current.agents?.at(-1)).toEqual(agent(201));
  await act(async () => { refresh.resolve(json({ agents: [...batch(1, 199), agent(202)], total: 201 })); });
  expect(result.current.agents).toEqual([...batch(), agent(202)]);
  expect(result.current.complete).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(5);
});

it("refreshes a finished walk on the first head poll past its refresh interval", async () => {
  const fetch = stubFetch(path => path === headPath ? head() : json({ agents: batch(), total: HEAD_LIMIT }));
  renderHook(() => useAgentIndex({ pollMs: WALK_REFRESH_MS / 2 }));
  await settle();
  await advance(WALK_REFRESH_MS);
  expect(fetch.mock.calls.filter(([path]) => path === pagePath)).toHaveLength(1);
  await advance(WALK_REFRESH_MS / 2);
  expect(fetch.mock.calls.filter(([path]) => path === pagePath)).toHaveLength(2);
});

it("updates a previously walked agent from the next head and keeps the displaced agent's paged copy", async () => {
  const fetch = stubFetch(path => {
    if (path === headPath) return json({ agents: batch().map(a => ({ ...a, failedRuns24h: 0 })) });
    if (path === pagePath) return json({ agents: batch(), total: 201, nextCursor: "last" });
    return json({ agents: [agent(200)], total: 201 });
  });
  const { result } = renderHook(() => useAgentIndex({ pollMs: 10_000 }));
  await settle();
  const promoted = { ...agent(200), updatedAt: 20_000, failedRuns24h: 1 };
  const nextHead = [promoted, ...batch(0, 199)];
  fetch.mockImplementationOnce(() => json({ agents: nextHead, failures24h: { agents: 1, runs: 1 } }));
  await advance(10_000);
  expect(result.current.agents).toEqual([...nextHead, agent(199)]);
  expect(result.current).toMatchObject({ total: 201, complete: true, failures24h: { agents: 1, runs: 1 } });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("keeps the loaded part on a failed page and retries after a pause, not on every poll", async () => {
  const fetch = stubFetch(path => {
    if (path === headPath) return head();
    if (path === pagePath) return json({ agents: batch(1), total: 206, nextCursor: "more" });
    return unavailable();
  });
  const { result } = renderHook(() => useAgentIndex({ pollMs: 10_000 }));
  await settle();
  expect(result.current).toMatchObject({ complete: false, walking: false, total: 206, error: { status: 503, code: "unavailable" } });
  expect(result.current.agents).toEqual(batch(0, 201));
  fetch.mockImplementation(path => path === headPath ? head() : json({ agents: batch(), total: 200 }));
  await advance(10_000);
  // The next poll reads the head only; the walk's error stays until a walk works.
  expect(fetch.mock.calls.at(-1)?.[0]).toBe(headPath);
  expect(result.current).toMatchObject({ complete: false, error: { status: 503 } });
  await advance(30_000);
  expect(result.current).toMatchObject({ complete: true, total: 200, error: undefined });
});

it("keeps a head error across walk progress, then drops old pages on a successful short head", async () => {
  const page = pending();
  const fetch = stubFetch(path => path === headPath ? head() : page.promise);
  const { result } = renderHook(() => useAgentIndex({ pollMs: 10_000 }));
  await settle();
  fetch.mockImplementationOnce(unavailable);
  await advance(10_000);
  expect(result.current).toMatchObject({ agents: batch(), walking: true, error: { status: 503 } });
  await act(async () => { page.resolve(json({ agents: [agent(200)], total: 201 })); });
  expect(result.current).toMatchObject({ total: 201, error: { status: 503 }, complete: true });
  fetch.mockImplementation(() => json({ agents: [] }));
  await advance(10_000);
  expect(result.current).toMatchObject({ agents: [], total: 0, complete: true, error: undefined });
});

it("discards an in-flight walk when a short head arrives", async () => {
  const page = pending();
  const fetch = stubFetch(path => path === headPath ? head() : page.promise);
  const { result } = renderHook(() => useAgentIndex());
  await settle();
  fetch.mockImplementationOnce(() => json({ agents: [agent(0)] }));
  await act(reloadAgentIndex);
  await act(async () => { page.resolve(json({ agents: batch(200), total: 400, nextCursor: "more" })); });
  expect(result.current).toMatchObject({ agents: [agent(0)], total: 1, walking: false, complete: true });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("clears on account changes and ignores the previous account's late head and page", async () => {
  setAgentIndexAccount("first");
  const oldHead = pending(), oldPage = pending(), newHead = pending();
  const fetch = stubFetch(path => path === headPath ? head() : oldPage.promise);
  const { result } = renderHook(() => useAgentIndex());
  await settle();
  act(() => setAgentIndexAccount("first"));
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockImplementationOnce(() => oldHead.promise).mockImplementationOnce(() => newHead.promise);
  const reload = reloadAgentIndex();
  act(() => setAgentIndexAccount("second"));
  expect(result.current.agents).toBeUndefined();
  expect(result.current.total).toBeUndefined();
  expect(result.current.failures24h).toBeUndefined();
  await act(async () => { newHead.resolve(json({ agents: [agent(9)] })); });
  await act(async () => {
    oldPage.resolve(json({ agents: batch(), total: 400, nextCursor: "more" }));
    oldHead.resolve(head());
    await reload;
  });
  expect(result.current).toMatchObject({ agents: [agent(9)], total: 1, complete: true });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("debounces and encodes searches, ignores stale responses, and clears on empty or disabled input", async () => {
  const stale = pending();
  const fetch = stubFetch(() => stale.promise);
  const { result, rerender } = renderHook(({ prefix, enabled }) => useAgentSearch(prefix, enabled), {
    initialProps: { prefix: "f", enabled: true },
  });
  await advance(249);
  rerender({ prefix: " fl ", enabled: true });
  await advance(249);
  expect(fetch).not.toHaveBeenCalled();
  await advance(1);
  expect(fetch.mock.calls[0][0]).toBe(pagePath + "&prefix=fl");
  fetch.mockImplementationOnce(() => json({ agents: [agent(2)], total: 99, nextCursor: "more" }));
  rerender({ prefix: " a /&+ ", enabled: true });
  expect(result.current).toEqual({ loading: true });
  await advance(250);
  expect(fetch.mock.calls[1][0]).toBe(pagePath + "&prefix=a%20%2F%26%2B");
  await act(async () => { stale.resolve(json({ agents: [agent(1)], total: 1 })); });
  expect(result.current).toEqual({ loading: false, agents: [agent(2)], total: 99 });
  rerender({ prefix: "next", enabled: true });
  expect(result.current).toEqual({ loading: true });
  rerender({ prefix: "next", enabled: false });
  expect(result.current).toEqual({ loading: false });
  await advance(1_000);
  rerender({ prefix: "  ", enabled: true });
  expect(result.current).toEqual({ loading: false });
  await advance(WALK_REFRESH_MS);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("discards an old account's search even when the prefix stays the same", async () => {
  setAgentIndexAccount("first");
  const previous = pending();
  const fetch = stubFetch(() => previous.promise);
  const { result } = renderHook(() => useAgentSearch("fleet", true));
  await advance(250);
  act(() => setAgentIndexAccount("second"));
  await act(async () => { previous.resolve(json({ agents: [agent(1)], total: 1 })); });
  expect(result.current).toEqual({ loading: true });
  fetch.mockImplementationOnce(() => json({ agents: [], total: 0 }));
  await advance(250);
  expect(result.current).toEqual({ agents: [], total: 0, loading: false });
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([pagePath + "&prefix=fleet", pagePath + "&prefix=fleet"]);
});

it("reset clears mounted results and stops both polling and a pending debounce", async () => {
  const fetch = stubFetch(() => json({ agents: [agent(0)] }));
  const listing = renderHook(() => useAgentIndex({ pollMs: 10_000 }));
  const search = renderHook(() => useAgentSearch("fleet", true));
  await settle();
  expect(listing.result.current.total).toBe(1);
  act(resetAgentIndex);
  expect(listing.result.current.agents).toBeUndefined();
  expect(search.result.current).toEqual({ loading: false });
  await advance(30_000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("drops a deleted agent at the next head read, without waiting for the next walk", async () => {
  // 300 agents: the head holds 0-199, the walk 0-299. Then agent 5 (in the head's range) and agent 250 (past it) go.
  let deleted = new Set<number>();
  const alive = () => batch(0, 300).filter(row => !deleted.has(Number(row.id.slice(4))));
  const fetch = stubFetch(path => {
    const rows = alive();
    if (path === headPath) return json({ agents: rows.slice(0, HEAD_LIMIT), failures24h });
    const from = path.includes("cursor=") ? 200 : 0;
    return json({ agents: rows.slice(from, from + 200), total: rows.length, ...(from === 0 ? { nextCursor: "next" } : {}) });
  });
  const { result } = renderHook(() => useAgentIndex({ pollMs: 10_000 }));
  await settle();
  expect(result.current).toMatchObject({ complete: true, total: 300 });
  deleted = new Set([5, 250]);
  await advance(10_000);
  expect(fetch.mock.calls.at(-1)?.[0]).toBe(headPath);
  const ids = result.current.agents?.map(row => row.id);
  // The one the head should have held is gone at once; one past the head waits for the next walk.
  expect(ids).not.toContain("agt_0005");
  expect(ids).toContain("agt_0250");
  expect(result.current.agents).toHaveLength(299);
});

it("treats a head without an agents array as an error, and keeps polling", async () => {
  const fetch = stubFetch(() => json({}));
  const { result } = renderHook(() => useAgentIndex({ pollMs: 10_000 }));
  await settle();
  expect(result.current.agents).toBeUndefined();
  expect(result.current.error).toBeDefined();
  fetch.mockImplementation(() => json({ agents: [agent(1)] }));
  await advance(10_000);
  expect(result.current).toMatchObject({ agents: [agent(1)], complete: true, error: undefined });
});

it("reads nothing while the tab is hidden, and catches up when it's shown", async () => {
  const fetch = stubFetch(() => json({ agents: [agent(1)] }));
  renderHook(() => useAgentIndex({ pollMs: 10_000 }));
  await settle();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await advance(30_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(fetch).toHaveBeenCalledTimes(2);
  hidden.mockRestore();
});

it("skips redundant notifications on unchanged head polls and still clears head errors on recovery", async () => {
  const stable = [agent(0), agent(1)];
  const fetch = stubFetch(() => json({ agents: stable }));
  let renders = 0;
  const { result } = renderHook(() => {
    renders++;
    return useAgentIndex({ pollMs: 10_000 });
  });
  await settle();
  const settledRenders = renders;
  const firstAgentsRef = result.current.agents;

  await advance(30_000);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(renders).toBe(settledRenders);
  expect(result.current.agents).toBe(firstAgentsRef);

  fetch.mockImplementationOnce(() => json({ agents: [agent(2), ...stable] }));
  await advance(10_000);
  expect(renders).toBe(settledRenders + 1);
  expect(result.current.agents?.map(row => row.id)).toEqual(["agt_0000", "agt_0001", "agt_0002"]);

  fetch.mockImplementationOnce(unavailable);
  await advance(10_000);
  expect(result.current.error).toBeDefined();

  fetch.mockImplementationOnce(() => json({ agents: [agent(2), ...stable] }));
  await advance(10_000);
  expect(result.current.error).toBeUndefined();
});
