import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "@/main";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
  document.documentElement.removeAttribute("data-preview");
});

it.each(["admin", "member"])("uses the shell's billing read and role for v3 credit recovery as %s", async role => {
  localStorage.setItem("camelrun:setup:shop", "skipped");
  history.replaceState(null, "", "/console/sessions/s1");
  vi.stubGlobal("scrollTo", vi.fn());
  const expectedModel = "google/gemini-3.5-pro";
  const starter = "azure/gpt-6-luna";
  let model = expectedModel;
  let billingReads = 0;
  const writes: unknown[] = [];
  const path = "/console/v3/sessions/s1";
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url, location.origin);
    switch (pathname) {
      case "/console/v2/me": return Response.json({ tenantId: "shop", accountId: "maya", name: "Maya", team: { role } });
      case "/console/v2/me/v1-migration": return Response.json({ notice: null });
      case "/console/v2/billing":
        billingReads++;
        return Response.json({ balanceUsd: 0, starterCreditUsd: 0.1, starterCreditModel: starter, usage: [] });
      case "/console/v3/sessions": return Response.json({ sessions: [], nextCursor: null });
      case "/console/v3/runs": return Response.json({ scope: { filters: {} }, runs: [], count: 0 });
      case "/console/v3/runs/summary": return Response.json({ scope: { filters: {} }, totals: { runs: 0, costUsd: 0 } });
      case "/console/v3/issues": return Response.json({ issues: [] });
      case path: return Response.json({ id: "s1", key: "Support", model, status: "idle", createdAt: Date.now() - 1000 });
      case path + "/runs":
      case path + "/inputs": return Response.json({ runs: [] });
      case path + "/schedules": return Response.json({ schedules: [] });
      case path + "/history": return Response.json({ messages: [] });
      case path + "/events": return searchParams.has("follow") ? new Response(new ReadableStream()) : Response.json({ nextAfter: 0 });
      case path + "/model":
        writes.push([init.method, pathname, JSON.parse(String(init.body))]);
        model = starter;
        return Response.json({ model, changed: true });
      case path + "/messages":
        writes.push([init.method, pathname, JSON.parse(String(init.body))]);
        if (model !== starter) return Response.json({ error: { code: "insufficient_credits", message: "Out of credit" } }, { status: 402 });
        return Response.json({ id: "r1", sessionId: "s1", startedAt: Date.now(), inputs: [], toolCalls: [], usage: {} }, { status: 202 });
      default: return Response.json({ error: "Not found" }, { status: 404 });
    }
  }));

  render(<App />);
  const box = await screen.findByPlaceholderText<HTMLTextAreaElement>(/^Ask why/, {}, { timeout: 5000 });
  await screen.findByText("Your starter credit is running low");
  const prompt = "Check my ticket";
  fireEvent.change(box, { target: { value: prompt } });
  fireEvent.submit(box.closest("form")!);
  const retry = await screen.findByRole("button", { name: "Switch & retry" });
  expect(screen.queryByText("Your starter credit is running low")).toBeNull();
  expect(screen.queryAllByRole("link", { name: "Add credit" })).toHaveLength(role === "admin" ? 1 : 0);
  expect(billingReads).toBe(1);
  expect(box.value).toBe(prompt);
  fireEvent.click(retry);
  await waitFor(() => expect(box.value).toBe(""));
  expect(writes).toEqual([
    ["POST", path + "/messages", { prompt, wait: false }],
    ["PATCH", path + "/model", { model: starter, expectedModel }],
    ["POST", path + "/messages", { prompt, wait: false }],
  ]);
  expect(billingReads).toBe(2);
  expect(await screen.findByText("Your starter credit is running low")).toBeTruthy();
});
