import { expect, it, vi } from "vitest";
import { api, selectApi } from "@/lib/client/api";
import { getIssue } from "@/lib/client/issues";

it("exports the selected issue read and keeps the v2 fallback local", async () => {
  expect(getIssue).toBe(api.getIssue);
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  try {
    const fallback = selectApi(false);
    expect(fallback.columns).toEqual({ agent: "definition_slug", sessionId: "agent_id", activeMs: "agent_ms" });
    const error = { status: 0, message: "Issue state needs the v3 API" };
    await expect(fallback.api.getIssue("iss_1")).rejects.toMatchObject(error);
    expect(fetcher).not.toHaveBeenCalled();
    expect(selectApi(true).columns).toEqual({ agent: "agent", sessionId: "session_id", activeMs: "session_ms" });
  } finally {
    selectApi();
    vi.unstubAllGlobals();
  }
});

it("caps shared reads at four, drops canceled work and lets writes through immediately", async () => {
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "PATCH") return Response.json({ state: "resolved" });
    await release.promise;
    return Response.json({ agents: [] });
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    const client = selectApi(true).api;
    const first = Array.from({ length: 4 }, () => client.listAgents());
    const canceled = client.listAgents(undefined, controller.signal);
    const last = client.listAgents();
    expect(fetcher).toHaveBeenCalledTimes(4);
    controller.abort();
    await expect(client.setIssueState("test", "resolved")).resolves.toMatchObject({ state: "resolved" });
    expect(fetcher).toHaveBeenCalledTimes(5);
    release.resolve();
    await expect(canceled).rejects.toMatchObject({ name: "AbortError" });
    await Promise.all([...first, last]);
    expect(fetcher).toHaveBeenCalledTimes(6);
  } finally {
    release.resolve();
    selectApi();
    vi.unstubAllGlobals();
  }
});
