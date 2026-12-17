import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { navigate } from "../web/lib/router";
import { reloadOnChunkError } from "../web/lib/utils";
import { App } from "../web/main";
import { Dialog, DialogContent, DialogTitle } from "../web/components/ui/dialog";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

const me = { tenantId: "tnt_test", name: "Maya", tenant: "test" };

function mockSession(respond: (path: string) => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/console/v2/me") return Response.json(me);
    if (path === "/console/v2/me/v1-migration") return Response.json({ notice: null });
    return respond(path);
  }));
}

beforeEach(() => {
  localStorage.setItem("camelrun:setup:tnt_test", "skipped");
  localStorage.setItem("camelrun.preview:tnt_test", "off");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, "", "/console/");
});

it("shows the initial credit error, then keeps the last good figure through a failed poll", async () => {
  vi.useFakeTimers();
  const billing = vi.fn()
    .mockImplementationOnce(() => new Response(null, { status: 503 }))
    .mockImplementationOnce(() => Response.json({ balanceUsd: 17.45 }))
    .mockImplementation(() => new Response(null, { status: 503 }));
  mockSession(path => {
    if (path === "/console/v2/billing") return billing();
    throw new Error(`Unexpected request: ${path}`);
  });
  history.replaceState(null, "", "/console/unknown");
  render(<App />);
  await act(async () => {});
  expect(screen.getByText("Something went wrong")).toBeTruthy();

  const sidebar = within(screen.getByRole("complementary"));
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(screen.queryByText("Something went wrong")).toBeNull();
  expect(sidebar.getByText("$17.45")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(billing).toHaveBeenCalledTimes(3);
  expect(screen.queryByText("Something went wrong")).toBeNull();
  expect(sidebar.getByText("$17.45")).toBeTruthy();
});

it("titles the active detail page once its name loads and clears it on navigation", async () => {
  const agent = Promise.withResolvers<Response>();
  const repo = Promise.withResolvers<Response>();
  mockSession(path => {
    switch (path) {
      case "/console/v2/agents/agt_1": return agent.promise;
      case "/console/v2/repos/repo_1": return repo.promise;
      case "/console/v2/agents": return Response.json({ agents: [] });
      case "/console/v2/repos": return Response.json({ repos: [] });
      case "/console/v2/repos/repo_1/history?limit=50": return Response.json({ commits: [] });
      case "/console/v2/billing": return Response.json({ balanceUsd: 5 });
      default: throw new Error(`Unexpected request: ${path}`);
    }
  });
  history.replaceState(null, "", "/console/agents/agt_1/files");
  render(<App />);
  await waitFor(() => expect(document.title).toBe("Agents · camelRun"));
  await act(async () => agent.resolve(Response.json({ id: "agt_1", key: "support", model: "test", repoId: null })));
  await waitFor(() => expect(document.title).toBe("Files · support · Agents · camelRun"));
  act(() => navigate("repos/repo_1/history"));
  expect(document.title).toBe("Repositories · camelRun");
  await act(async () => repo.resolve(Response.json({ repoId: "repo_1", name: "Support files", defaultRef: "refs/heads/main" })));
  await waitFor(() => expect(document.title).toBe("History · Support files · Repositories · camelRun"));
  act(() => navigate("repos"));
  expect(document.title).toBe("Repositories · camelRun");
});

it("reloads once on a chunk preload error, then lets the error boundary catch a repeat", () => {
  sessionStorage.clear();
  const target = new EventTarget();
  const reload = vi.fn();
  const stop = reloadOnChunkError({ target, reload });
  try {
    const first = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(first);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(first.defaultPrevented).toBe(true);

    const second = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(second);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(second.defaultPrevented).toBe(false);
  } finally {
    stop();
    sessionStorage.clear();
  }
});

it("keeps an updating poll neutral for two minutes, then waits for a manual retry", async () => {
  vi.useFakeTimers();
  let ready = false;
  const billing = vi.fn(() => ready ? Response.json({ balanceUsd: 17.45 }) : Response.json({
    error: { code: "updating", retryAfterSeconds: 10, message: "camelRun is updating. Retry in a few seconds." },
  }, { status: 503 }));
  mockSession(path => path === "/console/v2/billing" ? billing() : Response.json({ agents: [] }));
  history.replaceState(null, "", "/console/unknown");
  render(<App />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText("Updating, back in a minute").getAttribute("role")).toBe("status");
  expect(screen.queryByText("Something went wrong")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(119_999));
  expect(billing).toHaveBeenCalledTimes(12);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByText(/Still updating/).getAttribute("role")).toBe("status");
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(billing).toHaveBeenCalledTimes(12);
  ready = true;
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });
  expect(billing).toHaveBeenCalledTimes(13);
  expect(within(screen.getByRole("complementary")).getByText("$17.45")).toBeTruthy();
  expect(screen.queryByText(/updating/i)).toBeNull();
});

it("keeps Retry inside an open dialog and available after the dialog closes", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "updating" } }, { status: 503 })));
  render(<App />);
  const dialog = render(<Dialog open><DialogContent><DialogTitle>Saving</DialogTitle></DialogContent></Dialog>);
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Retry" })).toBeTruthy();
  dialog.unmount();
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
});
