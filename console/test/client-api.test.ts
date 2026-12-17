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
