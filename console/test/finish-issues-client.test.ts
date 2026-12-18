import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api as consoleApi } from "@/lib/api";
import type { IssueGroup, IssueGroups, IssuesQuery } from "@/lib/client/types";
import type { IssueStateRow } from "@/lib/issue-model";

const api = vi.hoisted(() => ({
  listIssueGroups: vi.fn(), listIssues: vi.fn(), setIssueState: vi.fn(), getIssue: vi.fn(),
  isAnalyticsUnavailable: () => false,
}));
vi.mock("@/lib/client/api", () => ({ api }));
vi.mock("@/lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/api")>(), api: vi.fn(),
}));

const now = +new Date(2026, 11, 14, 12);
const days = ["2026-12-13", "2026-12-14"];
const bounds = { since: +new Date(2026, 11, 13), until: now };
const tool: IssueGroup = {
  source: "errors", key: "tool:timeout:lookup", layer: "tool", category: "timeout", toolName: "lookup",
  summary: "", errors: 3, runs: 3, people: 2, failedRuns: 3, finishedRuns: 0,
  daily: [0, 0, 0, 0, 0, 1, 2], firstSeen: bounds.since, lastSeen: now - 60_000,
};
const model = { ...tool, key: "model:timeout", layer: "model", toolName: "" };
const groups = (...groups: IssueGroup[]): IssueGroups => ({ groups, truncated: false, freshnessLagMs: 0 });
const open: IssueStateRow = { id: "iss_1", state: "open", actor: "system", at: bounds.since, version: 1 };
const resolved: IssueStateRow = { ...open, state: "resolved", actor: "me", at: now + 10, version: 2 };
const ignored: IssueStateRow = { ...resolved, id: "iss_2", state: "ignored", actor: "ken" };
const page = (row: IssueStateRow, group = tool, truncated = false) => ({ issues: [{ ...group, ...row }], truncated });

let client: typeof import("@/lib/client/issues");
beforeEach(async () => {
  vi.resetModules();
  client = await import("@/lib/client/issues");
  vi.spyOn(Date, "now").mockReturnValue(now);
  api.listIssueGroups.mockResolvedValue(groups(tool));
  api.listIssues.mockResolvedValue(page(open));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.doUnmock("@/lib/client/version");
});

it("reads team states alongside the agent's groups and stops at the first complete page", async () => {
  const pending = Promise.withResolvers<IssueGroups>();
  api.listIssueGroups.mockReturnValueOnce(pending.promise);
  // The team page includes a second issue outside this agent's groups. It still advances the offset.
  const other = { ...tool, ...open, id: "iss_3", key: "tool:timeout:search", toolName: "search" };
  api.listIssues.mockResolvedValueOnce({ issues: [{ ...tool, ...resolved }, other], truncated: true })
    .mockResolvedValueOnce(page(ignored, model));
  const { result } = renderHook(() => client.useIssueList({ days, agent: "support" }));
  expect(api.listIssues).toHaveBeenCalledWith({ ...bounds, limit: 200, offset: 0 });
  await act(async () => pending.resolve(groups(tool, model)));
  expect(api.listIssues.mock.calls).toEqual([
    [{ ...bounds, limit: 200, offset: 0 }],
    [{ ...bounds, limit: 200, offset: 2 }],
  ]);
  expect(result.current.data?.issues).toMatchObject([
    { key: tool.key, bucket: "resolved", change: resolved },
    { key: model.key, bucket: "ignored", change: ignored },
  ]);
});

it("caps state reads at five pages even if the fifth is truncated", async () => {
  api.listIssues.mockImplementation(async ({ offset = 0 }: IssuesQuery) => page(resolved, tool, offset < 6));
  const { result } = renderHook(() => client.useIssueList({ days }));
  await waitFor(() => expect(result.current.data?.issues[0].bucket).toBe("resolved"));
  expect(api.listIssues).toHaveBeenCalledTimes(5);
});

it("fetches the queue state separately when 1,000 error groups outrank it", async () => {
  const queue: IssueGroup = { ...tool, key: "admission:queued", layer: "admission", category: "queued", toolName: "", source: "queue" };
  api.listIssueGroups.mockResolvedValue(groups(tool, queue));
  api.listIssues.mockImplementation(async ({ offset = 0, category }: IssuesQuery) => category === "queued"
    ? page(ignored, queue)
    : { issues: Array.from({ length: 200 }, (_, i) => ({ ...tool, ...open, key: "tool:" + (offset + i) })), truncated: true });
  const { result } = renderHook(() => client.useIssueList({ days, agent: "support" }));
  await waitFor(() => expect(result.current.data?.issues.find(issue => issue.source === "queue"))
    .toMatchObject({ bucket: "ignored", change: ignored }));
  expect(api.listIssues).toHaveBeenCalledTimes(6);
  expect(api.listIssues).toHaveBeenLastCalledWith({ ...bounds, layer: "admission", category: "queued" });
});

it("keeps the groups open and discards partial states if a later page fails", async () => {
  api.listIssues.mockResolvedValueOnce(page(resolved, tool, true)).mockRejectedValueOnce(new Error("offline"));
  const { result } = renderHook(() => client.useIssueList({ days }));
  await waitFor(() => expect(result.current.data?.stateless).toBe("failed"));
  expect(result.current.error).toBeUndefined();
  expect(result.current.data?.issues).toMatchObject([{ key: tool.key, bucket: "open", change: undefined }]);
});

it("skips the state read before v3", async () => {
  vi.doMock("@/lib/client/version", () => ({ USE_V3: false }));
  vi.resetModules();
  const { useIssueList } = await import("@/lib/client/issues");
  const { result } = renderHook(() => useIssueList({ days }));
  await waitFor(() => expect(result.current.data?.stateless).toBe("unsupported"));
  expect(result.current.data?.issues).toMatchObject([{ key: tool.key, bucket: "open" }]);
  expect(api.listIssues).not.toHaveBeenCalled();
});

// Flush the optimistic update but leave the request in flight.
function change(row: IssueStateRow, next: "resolved" | "open" | "ignored") {
  let done!: ReturnType<typeof client.changeIssueState>;
  act(() => { done = client.changeIssueState(row, next); });
  return done;
}

it("publishes a pending resolution to both ranges immediately, then replaces it with the answer", async () => {
  const patch = Promise.withResolvers<IssueStateRow>();
  api.setIssueState.mockReturnValueOnce(patch.promise);
  const today = renderHook(() => client.useIssueList({ days: days.slice(-1) }));
  const both = renderHook(() => client.useIssueList({ days }));
  const views = () => [today, both].map(hook => hook.result.current.data?.issues[0]);
  await waitFor(() => expect(views().map(issue => issue?.change)).toEqual([open, open]));
  expect(api.listIssueGroups).toHaveBeenCalledTimes(2);

  const done = change(open, "resolved");
  const pending = { id: open.id, state: "resolved", actor: "", at: now, version: 1.5 };
  expect(client.latestChange(open.id)).toEqual(pending);
  for (const issue of views()) expect(issue).toMatchObject({ bucket: "resolved", change: pending });
  await act(async () => {
    patch.resolve(resolved);
    await expect(done).resolves.toEqual(resolved);
  });
  expect(client.latestChange(open.id)).toEqual(resolved);
  for (const issue of views()) expect(issue).toMatchObject({ bucket: "resolved", change: resolved });
});

it("rejects a failed reopen and restores the previous successful change over the older list", async () => {
  const error = new Error("reopen failed");
  api.setIssueState.mockResolvedValueOnce(resolved).mockRejectedValueOnce(error);
  const { result } = renderHook(() => client.useIssueList({ days }));
  await waitFor(() => expect(result.current.data?.issues[0].change).toEqual(open));
  await act(async () => { await client.changeIssueState(open, "resolved"); });
  const done = change(resolved, "open");
  expect(result.current.data?.issues[0].bucket).toBe("open");
  await act(async () => { await expect(done).rejects.toBe(error); });
  expect(client.latestChange(open.id)).toEqual(resolved);
  expect(result.current.data?.issues[0]).toMatchObject({ bucket: "resolved", change: resolved });
});

it("stages a resolution in the list and count, then writes it just once on commit", async () => {
  api.setIssueState.mockResolvedValueOnce(resolved);
  const list = renderHook(() => client.useIssueList({ days }));
  const count = renderHook(() => client.useIssueCount({ days, ...bounds }));
  await waitFor(() => expect(count.result.current.data).toBe(1));

  const staged = await act(async () => client.stageIssueState(open, "resolved"));
  expect(list.result.current.data?.issues[0]).toMatchObject({
    bucket: "resolved", change: { id: open.id, state: "resolved", actor: "", at: now, version: 1.5 },
  });
  expect(count.result.current.data).toBe(0);
  expect(api.setIssueState).not.toHaveBeenCalled();
  expect(consoleApi).not.toHaveBeenCalled();

  await act(async () => {
    staged.commit();
    staged.commit();
    expect(staged.undo()).toBe(false);
    await expect(staged.settled).resolves.toEqual(resolved);
  });
  expect(api.setIssueState).toHaveBeenCalledExactlyOnceWith(open.id, "resolved");
  expect(list.result.current.data?.issues[0].change).toEqual(resolved);
});

it("undo restores the exact regression and a later commit sends nothing", async () => {
  const regressed: IssueStateRow = { ...open, state: "regressed", at: now - 60_000, version: 3 };
  api.listIssues.mockResolvedValue(page(regressed));
  const { result } = renderHook(() => client.useIssueList({ days }));
  await waitFor(() => expect(result.current.data?.issues[0].change).toEqual(regressed));
  const staged = await act(async () => client.stageIssueState(regressed, "ignored"));
  expect(result.current.data?.issues[0].bucket).toBe("ignored");
  await act(async () => {
    expect(staged.undo()).toBe(true);
    expect(staged.undo()).toBe(false);
    staged.commit();
    await expect(staged.settled).resolves.toBeUndefined();
  });
  expect(result.current.data?.issues[0]).toMatchObject({ bucket: "open", status: "Regressed", change: regressed });
  expect(api.setIssueState).not.toHaveBeenCalled();
  expect(consoleApi).not.toHaveBeenCalled();
});

it.each(["commit", "pagehide"])("rejects a failed write on %s and restores the issue", async send => {
  const error = new Error("offline");
  const patch = send === "commit" ? api.setIssueState : vi.mocked(consoleApi);
  patch.mockRejectedValueOnce(error);
  const { result } = renderHook(() => client.useIssueList({ days }));
  await waitFor(() => expect(result.current.data?.issues[0].change).toEqual(open));
  const staged = await act(async () => client.stageIssueState(open, "resolved"));
  expect(result.current.data?.issues[0].bucket).toBe("resolved");
  await act(async () => {
    if (send === "commit") staged.commit();
    else window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    await expect(staged.settled).rejects.toBe(error);
  });
  expect(patch).toHaveBeenCalledOnce();
  expect(client.latestChange(open.id)).toBeUndefined();
  expect(result.current.data?.issues[0]).toMatchObject({ bucket: "open", change: open });
});

it("sends only unsent changes on pagehide, once each with keepalive", async () => {
  const reopened = { ...ignored, state: "open", version: 3 };
  vi.mocked(consoleApi).mockResolvedValueOnce(resolved).mockResolvedValueOnce(reopened);
  const first = client.stageIssueState(open, "resolved");
  const second = client.stageIssueState(ignored, "open");
  const undone = client.stageIssueState({ ...open, id: "iss_3" }, "ignored");
  undone.undo();
  const sent = client.stageIssueState({ ...open, id: "iss_4" }, "resolved");
  api.setIssueState.mockResolvedValueOnce({ ...resolved, id: "iss_4" });
  sent.commit();
  await sent.settled;
  expect(consoleApi).not.toHaveBeenCalled();
  window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  window.dispatchEvent(new Event("pagehide"));
  first.commit();
  expect(second.undo()).toBe(false);
  await expect(undone.settled).resolves.toBeUndefined();
  expect(vi.mocked(consoleApi).mock.calls).toEqual([
    ["/v3/issues/iss_1", { method: "PATCH", body: { state: "resolved" }, keepalive: true }],
    ["/v3/issues/iss_2", { method: "PATCH", body: { state: "open" }, keepalive: true }],
  ]);
  expect(api.setIssueState).toHaveBeenCalledExactlyOnceWith("iss_4", "resolved");
  // A page in the back/forward cache can resume and receive the keepalive answers.
  await expect(first.settled).resolves.toEqual(resolved);
  await expect(second.settled).resolves.toEqual(reopened);
  expect(client.latestChange(open.id)).toEqual(resolved);
});

it.each(["succeeds", "fails"])("queues a reopen and settles the overtaken resolution as undefined when it %s", async outcome => {
  const first = Promise.withResolvers<IssueStateRow>();
  const second = Promise.withResolvers<IssueStateRow>();
  api.setIssueState.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const { result } = renderHook(() => client.useIssueList({ days }));
  await waitFor(() => expect(result.current.data?.issues[0].change).toEqual(open));

  const resolve = change(open, "resolved");
  await waitFor(() => expect(api.setIssueState).toHaveBeenCalledWith(open.id, "resolved"));
  // A staged commit joins the same queue as an immediate write.
  const reopen = await act(async () => client.stageIssueState(client.latestChange(open.id)!, "open"));
  await act(async () => reopen.commit());
  expect(api.setIssueState).toHaveBeenCalledTimes(1);
  expect(result.current.data?.issues[0].bucket).toBe("open");
  await act(async () => {
    if (outcome === "succeeds") first.resolve(resolved);
    else first.reject(new Error("resolve failed"));
    await expect(resolve).resolves.toBeUndefined();
  });
  expect(api.setIssueState.mock.calls).toEqual([[open.id, "resolved"], [open.id, "open"]]);
  expect(result.current.data?.issues[0]).toMatchObject({ bucket: "open", change: { actor: "", version: 2 } });
  const reopened = { ...open, actor: "me", at: now + 20, version: 3 };
  await act(async () => {
    second.resolve(reopened);
    await expect(reopen.settled).resolves.toEqual(reopened);
  });
  expect(result.current.data?.issues[0]).toMatchObject({ bucket: "open", change: reopened });
});

it("counts regressions as open and drops resolved and ignored issues from the tab count", async () => {
  const other: IssueStateRow = { ...open, id: ignored.id, state: "regressed", version: 3 };
  api.listIssueGroups.mockResolvedValue(groups(tool, model));
  api.listIssues.mockResolvedValue({ issues: [{ ...tool, ...open }, { ...model, ...other }], truncated: false });
  api.setIssueState.mockResolvedValueOnce(resolved).mockResolvedValueOnce({ ...ignored, version: 4 });
  const { result } = renderHook(() => client.useIssueCount({ days, ...bounds }));
  await waitFor(() => expect(result.current.data).toBe(2));
  await act(async () => { await client.changeIssueState(open, "resolved"); });
  expect(result.current.data).toBe(1);
  await act(async () => { await client.changeIssueState(other, "ignored"); });
  expect(result.current.data).toBe(0);
});

it("keeps a resolution over a stale read but lets a teammate's newer version win", async () => {
  const teammate = { ...ignored, id: open.id, version: 3 };
  api.setIssueState.mockResolvedValueOnce(resolved);
  const { result } = renderHook(() => client.useIssueList({ days }));
  await waitFor(() => expect(result.current.data?.issues[0].change).toEqual(open));
  await act(async () => { await client.changeIssueState(open, "resolved"); });
  await act(async () => result.current.reload());
  expect(result.current.data?.issues[0]).toMatchObject({ bucket: "resolved", change: resolved });
  api.listIssues.mockResolvedValueOnce(page(teammate));
  await act(async () => result.current.reload());
  expect(result.current.data?.issues[0]).toMatchObject({ bucket: "ignored", change: teammate });
});

it("looks up the team once and names only known actors and pending changes", async () => {
  vi.mocked(consoleApi).mockResolvedValue({ members: [
    { accountId: "me", name: "Sam", you: true }, { accountId: "ken", name: "Ken Ito", you: false },
  ] });
  const first = renderHook(() => client.useActorNames());
  const second = renderHook(() => client.useActorNames());
  await waitFor(() => expect(second.result.current("ken")).toBe("Ken Ito"));
  expect(["me", "", "ken", "system", "gone"].map(first.result.current)).toEqual(["you", "you", "Ken Ito", undefined, undefined]);
  expect(consoleApi).toHaveBeenCalledExactlyOnceWith("/v2/team");
});

it("waits for an id before reading an issue", async () => {
  api.getIssue.mockResolvedValue(open);
  const { result, rerender } = renderHook((id?: string) => client.useIssue(id));
  expect(result.current.loading).toBe(false);
  expect(api.getIssue).not.toHaveBeenCalled();
  rerender(open.id);
  await waitFor(() => expect(result.current.data).toEqual(open));
  expect(api.getIssue).toHaveBeenCalledExactlyOnceWith(open.id, expect.any(AbortSignal));
});
