import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/main";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { ObsDrawer } from "@/components/obs/drawer";
import { StatusDot } from "@/components/obs/status-dot";
import { DrawerHost } from "@/components/obs/drawer-host";
import { openDrawer } from "@/lib/drawers";
import { useHomeState } from "@/lib/home-state";
import { consumePreview, isPreview, setPreview, usePreview } from "@/lib/preview";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

const responses: Record<string, unknown> = {
  me: { name: "Maya", tenantId: "test", tenant: "test" },
  "me/v1-migration": { notice: null },
  billing: { balanceUsd: 12 },
  agents: { agents: [], failures24h: { agents: 0, runs: 0 } },
  definitions: { definitions: [{ slug: "support-agent", config: {} }, { slug: "billing-agent", config: {} }] },
};

beforeEach(() => {
  localStorage.setItem("camelrun:setup:test", "skipped");
  vi.spyOn(Date, "now").mockReturnValue(+new Date(2026, 11, 14, 13, 5));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = url.replace("/console/v2/", "");
    if (path in responses) return Response.json(responses[path]);
    throw new Error("Unexpected request " + path);
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, "", "/console/");
});

function start(path: string) {
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + path);
  consumePreview();
  return render(<App />);
}

it("consumes only preview switches and updates in the same and other tabs", () => {
  const { result } = renderHook(usePreview);
  for (const value of ["on", "off"]) {
    history.replaceState({ consoleIndex: 7 }, "", "/console/usage?agent=a&preview=" + value + "&range=today#x");
    act(consumePreview);
    expect(location.pathname + location.search + location.hash).toBe("/console/usage?agent=a&range=today#x");
    expect(history.state.consoleIndex).toBe(7);
    expect(result.current).toBe(value === "on");
    expect(localStorage.getItem("camelrun.preview")).toBe(value === "on" ? "new-console" : null);
  }
  localStorage.setItem("camelrun.preview", "new-console");
  act(() => { dispatchEvent(new StorageEvent("storage", { key: "camelrun.preview" })); });
  expect(result.current).toBe(true);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("opaque origin"); });
  expect(isPreview()).toBe(false);
});

it("leaves today's nav and reads alone when off, then switches the same sidebar live", async () => {
  start("unknown");
  const aside = within(await screen.findByRole("complementary"));
  const mainLinks = () => within(aside.getByRole("navigation", { name: "Main" })).getAllByRole("link").map(a => a.textContent);
  expect(mainLinks()).toEqual(["Overview", "Agents", "Usage", "Experiments", "API keys", "Models", "Definitions", "Repositories", "Integrations"]);
  expect(aside.queryByText("Setup")).toBeNull();
  const requests = () => vi.mocked(fetch).mock.calls.map(([path]) => path);
  await waitFor(() => expect(requests()).toEqual(expect.arrayContaining(["/console/v2/billing", "/console/v2/agents"])));
  const before = requests();
  expect(before).not.toContain("/console/v2/definitions");
  expect(before).not.toContain("/console/v2/analytics/sql");
  act(() => setPreview(true));
  await waitFor(() => expect(mainLinks()).toEqual(["Home", "Agents", "Sessions", "Experiments"]));
  const setup = within(aside.getByRole("navigation", { name: "Setup" }));
  expect(setup.getAllByRole("link").map(a => a.textContent)).toEqual(["API keys", "Models", "Repositories", "Integrations"]);
  expect(requests()).toEqual(before);
  const user = userEvent.setup();
  await user.click(aside.getByRole("button", { name: /Maya/ }));
  const turnOff = await screen.findByRole("menuitem", { name: "Turn off the preview" });
  expect(screen.getAllByRole("menuitem").slice(-3).map(item => item.textContent))
    .toEqual(["Add to your coding tool", "Turn off the preview", "Sign out"]);
  await user.click(turnOff);
  expect(isPreview()).toBe(false);
  expect(aside.getByText("Definitions")).toBeTruthy();
});

it("keeps Home filters on every tab and copies the exact prompt for this scope", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  start("usage?preview=on&range=30d&agent=support-agent&day=2026-12-12");
  const nav = within(await screen.findByRole("navigation", { name: "Home" }));
  expect(nav.getByRole("link", { name: "Issues" }).textContent).toBe("Issues");
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).not.toContain("/console/v2/analytics/sql");
  expect(nav.getAllByRole("link").map(link => link.getAttribute("href"))).toEqual(
    ["overview", "usage", "spend", "issues", "outcomes"].map(tab => `/console/${tab}?range=30d&agent=support-agent&day=2026-12-12`),
  );
  expect(document.title).toBe("Usage · Home · camelRun");
  expect(screen.getByRole("link", { name: "Home" }).getAttribute("aria-current")).toBe("page");
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  expect(copy).toHaveBeenCalledWith("Use the camelRun MCP server to look at my camelRun account, last 30 days, Nov 15–Dec 14, support-agent, only Dec 12. Break down runs by agent, person and tool, and point out anything unusual.");
  expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Clear Dec 12" }));
  expect(location.search).toBe("?range=30d&agent=support-agent");
  await user.click(screen.getByRole("button", { name: "Clear support-agent" }));
  expect(location.search).toBe("?range=30d");
  act(() => history.back());
  await screen.findByRole("button", { name: "Clear support-agent" });
});

it("writes the chosen range and lists agents in slug order", async () => {
  const user = userEvent.setup();
  start("?preview=on");
  await user.click(await screen.findByRole("button", { name: "Last 7 days" }));
  expect(await screen.findByRole("menuitemradio", { name: /Last 7 days Dec 8–14/, checked: true })).toBeTruthy();
  await user.click(screen.getByRole("menuitemradio", { name: /Last 30 days Nov 15–Dec 14/ }));
  expect(location.search).toBe("?range=30d");
  await user.click(screen.getByRole("button", { name: "All agents" }));
  const choices = await screen.findAllByRole("menuitemradio");
  expect(choices.map(item => item.textContent)).toEqual(["All agents", "billing-agent", "support-agent"]);
  await user.click(choices[2]);
  expect(location.search).toBe("?range=30d&agent=support-agent");
});

it("ignores invalid filters, removes the default range and drops a day outside a shorter range", () => {
  history.replaceState({}, "", "/console/spend?range=bad&day=2026-11-25&agent=unknown");
  const { result } = renderHook(useHomeState);
  expect(result.current).toMatchObject({ tab: "spend", range: "7d", day: undefined, agent: "unknown" });
  act(() => result.current.setRange("30d"));
  expect(location.search).toBe("?range=30d&agent=unknown");
  act(() => result.current.setDay("2026-11-25"));
  expect(result.current.day).toBe("2026-11-25");
  act(() => result.current.setRange("7d"));
  expect(location.search).toBe("?agent=unknown");
});

it("shows the copy preview on hover and focus and closes it on click", async () => {
  const user = userEvent.setup();
  render(<CopyAsPrompt prompt="Exactly this" />);
  const button = screen.getByRole("button", { name: "Copy as prompt" });
  await user.hover(button);
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect((await screen.findByRole("tooltip")).textContent).toBe("Exactly this");
  await user.unhover(button);
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  await user.tab();
  expect((await screen.findByRole("tooltip")).textContent).toBe("Exactly this");
  await user.click(button);
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
});

it("keeps the slug in the agent heading and uses the page name in its placeholder", async () => {
  start("agents/support-agent?preview=on");
  expect(await screen.findByText("The agent page is being built")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "support-agent" })).toBeTruthy();
  await waitFor(() => expect(document.title).toBe("support-agent · Agents · camelRun"));
});

it("puts drawer details in the scrolling body and the back and close controls above it", async () => {
  history.replaceState({ previousDrawerTitle: "Issue" }, "", "/console/issues?run=r");
  render(
    <ObsDrawer title="Run" status={<StatusDot tone="error">Failed</StatusDot>} meta="Dec 13" actions={<button>Copy as prompt</button>}>
      Steps
    </ObsDrawer>,
  );
  const dialog = await screen.findByRole("dialog", { name: "Run" });
  const body = dialog.querySelector<HTMLElement>('[data-slot="sheet-body"]')!;
  await waitFor(() => expect(document.activeElement === body).toBe(true));
  expect(body.tabIndex).toBe(-1);
  expect(dialog.classList.contains("w-full")).toBe(true);
  expect(dialog.classList.contains("sm:max-w-[680px]")).toBe(true);
  const close = within(dialog).getByRole("button", { name: "Close" });
  expect(close.parentElement?.classList.contains("h-[52px]")).toBe(true);
  expect(close.parentElement?.contains(within(dialog).getByRole("button", { name: "Issue" }))).toBe(true);
  expect(Array.from(body.children, child => child.textContent)).toEqual(["Failed", "Run", "Dec 13", "Copy as prompt", "Steps"]);
  expect(history.state.drawerTitle).toBe("Run");
});

it("redirects old links into a named session and opens the run drawer", async () => {
  start("agents/agt_1/runs?preview=on&run=x");
  expect(await screen.findByText("The session page is being built")).toBeTruthy();
  expect(location.pathname).toBe("/console/sessions/agt_1/runs");
  await waitFor(() => expect(document.title).toBe("agt_1 · Sessions · camelRun"));
  expect(await screen.findByRole("dialog", { name: "Run" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(location.search).toBe("");
});

it("stacks drawers in browser history with titles and closes on Back and Escape", async () => {
  history.replaceState({}, "", "/console/issues?agent=a#keep");
  render(<><button onClick={() => openDrawer("run", "x")}>Open</button><DrawerHost /></>);
  const opener = screen.getByRole("button", { name: "Open" });
  await userEvent.click(opener);
  expect(await screen.findByText("Run is being built")).toBeTruthy();
  await waitFor(() => expect(document.activeElement?.getAttribute("data-slot")).toBe("sheet-body"));
  expect(screen.queryByText(/Back to/)).toBeNull();
  act(() => openDrawer("runs", "agent=a&status=failed"));
  expect(await screen.findByText("Runs is being built")).toBeTruthy();
  expect(location.search).toBe("?agent=a&runs=agent%3Da%26status%3Dfailed");
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(await screen.findByText("Run is being built")).toBeTruthy();
  act(() => history.back());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await userEvent.click(opener);
  const close = await screen.findByRole("button", { name: "Close" });
  await userEvent.click(close);
  await waitFor(() => expect(document.activeElement === opener).toBe(true));
  act(() => openDrawer("issue", "error"));
  await screen.findByRole("dialog", { name: "Issue" });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement === opener).toBe(true));
  expect(location.search + location.hash).toBe("?agent=a#keep");
});

it("keeps the Home header usable without analytics or a definition list and opens the existing connect dialog", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  vi.mocked(fetch).mockImplementation(async url => {
    if (String(url).endsWith("analytics/sql")) return Response.json({ error: { code: "analytics_backend_unavailable" } }, { status: 503 });
    if (String(url).endsWith("definitions")) return new Response(null, { status: 500 });
    return Response.json(responses[String(url).replace("/console/v2/", "")] ?? {});
  });
  start("overview?preview=on");
  await screen.findByText("Overview is being built");
  const nav = within(screen.getByRole("navigation", { name: "Home" }));
  expect(nav.getByRole("link", { name: "Issues" }).textContent).toBe("Issues");
  await user.click(screen.getByRole("button", { name: "All agents" }));
  expect(await screen.findAllByRole("menuitemradio")).toHaveLength(1);
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  expect(copy).toHaveBeenCalledWith("Use the camelRun MCP server to look at my camelRun account, last 7 days, Dec 8–14, all agents. Summarize what my agents did, who they helped, what it cost and what went wrong, and tell me the one thing to fix first.");
  await user.click(nav.getByRole("button", { name: "Connect" }));
  expect(await screen.findByRole("dialog", { name: "Add camelRun to your coding tool" })).toBeTruthy();
});

it("shares the preview navigation with the mobile sheet and switches off from a placeholder", async () => {
  const user = userEvent.setup();
  start("sessions?preview=on&show=waiting#keep");
  expect(await screen.findByText("Sessions is being built")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open navigation" }));
  const nav = within(await screen.findByRole("dialog", { name: "Navigation" }));
  expect(nav.getByRole("navigation", { name: "Setup" })).toBeTruthy();
  expect(nav.getByRole("link", { name: "Sessions" }).getAttribute("aria-current")).toBe("page");
  await user.click(nav.getByRole("button", { name: "Close navigation" }));
  await user.click(screen.getByRole("button", { name: "Turn off the preview" }));
  expect(isPreview()).toBe(false);
  expect(location.pathname + location.search + location.hash).toBe("/console/agents?show=waiting#keep");
});

it("cancels a brief hover before the prompt preview appears", async () => {
  const user = userEvent.setup();
  render(<CopyAsPrompt prompt="A prompt" />);
  const button = screen.getByRole("button", { name: "Copy as prompt" });
  await user.hover(button);
  await user.unhover(button);
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 300)));
  expect(screen.queryByRole("tooltip")).toBeNull();
});
