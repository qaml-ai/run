import "./use-v2-client";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/main";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { ObsDrawer } from "@/components/obs/drawer";
import { StatusDot } from "@/components/obs/status-dot";
import { DrawerHost } from "@/components/obs/drawer-host";
import { navigate, useNavigationGuard, usePendingNavigation } from "@/lib/router";
import { closeDrawer, openDrawer } from "@/lib/drawers";
import { useHomeState } from "@/lib/home-state";
import { runPath } from "../../v2/shared/run-link.ts";
import { waitForDrawerFocus } from "./drawer-fixtures";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

const me = { tenantId: "test" };
const session = { id: "agt_1", key: "agt_1", createdAt: +new Date(2026, 11, 13), status: "idle" };
const responses: Record<string, unknown> = {
  me: { name: "Maya", tenantId: "test", tenant: "test" },
  "me/v1-migration": { notice: null },
  billing: { balanceUsd: 12, busyAgents: { busy: 0, limit: 25 } },
  "usage?days=60": { days: [] },
  channels: { channels: [] },
  agents: { agents: [], failures24h: { agents: 0, runs: 0 } },
  "agents/agt_1": session,
  "agents/agt_1/runs/run_42?include=responses": {
    id: "run_42", agentId: session.id, status: "completed", startedAt: session.createdAt, endedAt: session.createdAt + 1000,
    toolCalls: [], inputs: [], usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
  },
  "agents/a%2Bb": { ...session, id: "agt_2", key: "a+b" },
  "agents/a%252Bb": { ...session, id: "agt_3", key: "a%2Bb" },
  "agents/agt_2/runs": { runs: [
    { id: "r1", status: "completed", text: "Done", startedAt: session.createdAt, toolCalls: [], inputs: [], usage: {} },
  ] },
  definitions: { definitions: [{ slug: "support-agent", config: {} }, { slug: "billing-agent", config: {} }] },
};

beforeEach(() => {
  localStorage.setItem("camelrun:setup:test", "skipped");
  vi.spyOn(Date, "now").mockReturnValue(+new Date(2026, 11, 14, 13, 5));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = url.replace("/console/v2/", "");
    if (path in responses) return Response.json(responses[path]);
    if (path === "agents/agt_1/runs/x?include=responses" || path === "analytics/sql") return new Response(null, { status: 500 });
    if (path === "users/p") return new Response(null, { status: 404 });
    if (/^agents\/[^/]+$/.test(path)) return new Response(null, { status: 404 });
    if (/^agents\/[^/]+\/(inputs|runs)$/.test(path)) return Response.json({ runs: [] });
    if (/^agents\/[^/]+\/schedules$/.test(path)) return Response.json({ schedules: [] });
    if (/^agents\/[^/]+\/history\?/.test(path)) return Response.json({ messages: [] });
    if (/^agents\/[^/]+\/events\?after=latest$/.test(path)) return Response.json({ nextAfter: 0 });
    if (/^agents\/[^/]+\/events\?after=0&follow=1$/.test(path)) return new Response();
    if (path.startsWith("runs?")) return Response.json({ runs: [], scope: { filters: {} } });
    if (path.startsWith("runs/summary?")) {
      const window = { since: session.createdAt, until: Date.now() };
      return Response.json({ scope: { filters: {} }, window, scannedWindow: window, counts: {}, totals: { runs: 0, costUsd: 0 }, groups: [] });
    }
    throw new Error("Unexpected request " + path);
  }));
});

afterAll(waitForDrawerFocus);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
});

// Let the drawer's delayed focus check finish before jsdom removes document.
afterAll(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 150))));

function start(path: string) {
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + path);
  return render(<App />);
}

it.each(["off", "on"])("ignores ?preview=%s and keeps the requested session tab", async value => {
  const path = "sessions/agt_1/runs?preview=" + value + "&extra=1#keep";
  start(path);
  await screen.findByText("agt_1", { selector: "h1" });
  expect(location.pathname + location.search + location.hash).toBe("/console/" + path);
  expect(document.title).toBe("agt_1 · Sessions · camelRun");
});

it("opens a definition's own page from a tab link and keeps its filters and fragment", async () => {
  start("agents/support-agent/files?range=30d#keep");
  await screen.findByRole("heading", { level: 1, name: "support-agent" });
  expect(location.pathname + location.search + location.hash).toBe("/console/agents/support-agent?range=30d#keep");
});

it("never puts another person's Home filters in links on a shared team", async () => {
  const original = vi.mocked(fetch).getMockImplementation()!;
  let accountId = "alice";
  vi.mocked(fetch).mockImplementation((url, options) =>
    url === "/console/v2/me" ? Promise.resolve(Response.json({ ...me, accountId })) : original(url, options));
  const app = start("overview?agent=private");
  await screen.findByRole("heading", { name: "Sessions" }, { timeout: 5000 });
  expect(screen.getByRole("link", { name: "Home" }).getAttribute("href")).toBe("/console/?agent=private");
  app.unmount();
  accountId = "bob";
  start("sessions");
  await screen.findByText("No sessions yet");
  expect(screen.getByRole("link", { name: "Home" }).getAttribute("href")).toBe("/console/");
});

it("shows the main and setup groups, responsive columns and account menu", async () => {
  const user = userEvent.setup();
  start("sessions");
  await screen.findByText("No sessions yet");
  const sidebar = await screen.findByRole("complementary");
  const aside = within(sidebar);
  const main = await aside.findByRole("navigation", { name: "Main" });
  expect(within(main).getAllByRole("link").map(a => a.textContent)).toEqual(["Home", "Agents", "Sessions", "Experiments"]);
  const setup = within(aside.getByRole("navigation", { name: "Setup" }));
  expect(setup.getAllByRole("link").map(a => a.textContent)).toEqual(["API keys", "Models", "Repositories", "Integrations"]);
  expect(sidebar.className).toContain("lg:max-[1370px]:w-[220px]");
  expect(screen.getByRole("main").firstElementChild!.className).toContain("lg:max-[1370px]:px-8");
  await user.click(aside.getByRole("button", { name: /Maya/ }));
  await screen.findByRole("menuitem", { name: "Sign out" });
  expect(screen.getAllByRole("menuitem").slice(-2).map(item => item.textContent))
    .toEqual(["Add to your coding tool", "Sign out"]);
});

it("loads Charts on a direct gallery visit", async () => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(640);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(220);
  // Sign-in starts the lazy gallery import. Let it settle before looking for the heading.
  await act(async () => { start("__gallery"); });
  await act(() => vi.dynamicImportSettled());
  expect(await screen.findByText("Charts")).toBeTruthy();
});

it.each(["workspaces", "computers", "signup", "agents?show=failed", "usage?days=90"])("opens Home for a legacy link (%s)", async path => {
  start(path);
  await screen.findByRole("heading", { name: "Sessions" }, { timeout: 5000 });
  expect(location.pathname + location.search).toBe("/console/");
});

it("keeps Home filters on every tab and copies the exact prompt for this scope", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  start("usage?range=30d&agent=support-agent&day=2026-12-12");
  const nav = within(await screen.findByRole("navigation", { name: "Home" }));
  // The shell's tab count reads the errors table once (it fails here, so no count shows). Usage never touches it.
  const sql = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === "/console/v2/analytics/sql").map(([, init]) => String(init?.body));
  await waitFor(() => expect(sql().filter(body => /\berrors\b/.test(body))).toHaveLength(1));
  expect(nav.getByRole("link", { name: "Issues" }).textContent).toBe("Issues");
  expect(nav.getAllByRole("link").map(link => link.getAttribute("href"))).toEqual(
    ["overview", "usage", "spend", "issues", "outcomes"].map(tab => `/console/${tab}?range=30d&agent=support-agent&day=2026-12-12`),
  );
  expect(document.title).toBe("Usage · Home · camelRun");
  expect(screen.getByRole("link", { name: "Home" }).getAttribute("aria-current")).toBe("page");
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  expect(copy).toHaveBeenCalledWith("Use the camelRun MCP server to look at Maya on Dec 12, 2026, only the \"support-agent\" agent. Break down its runs by person and tool, and point out anything unusual.");
  expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
  const day = screen.getByRole("button", { name: /^Showing Dec 12\s*, clear$/ });
  expect(day.hasAttribute("aria-label")).toBe(false);
  expect(day.className).toContain("hover:border-strong");
  expect(day.querySelector("svg")?.classList).toContain("text-muted-foreground");
  expect(day.querySelector("svg")?.classList).toContain("group-hover/button:text-foreground");
  expect(day.className).toContain("bg-card");
  expect(day.className).toContain("font-normal");
  expect(day.querySelector("svg")?.classList.contains("size-3")).toBe(true);
  await user.click(day);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Showing support-agent\s*, clear$/ }));
  expect(location.search).toBe("?range=30d&agent=support-agent");
  await user.click(screen.getByRole("button", { name: /^Showing support-agent\s*, clear$/ }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "All agents" }));
  expect(location.search).toBe("?range=30d");
  act(() => history.back());
  await screen.findByRole("button", { name: /^Showing support-agent\s*, clear$/ });
});

it("writes the chosen range and lists agents in slug order", async () => {
  const user = userEvent.setup();
  start("");
  const range = await screen.findByRole("button", { name: "Last 7 days" });
  const agent = screen.getByRole("button", { name: "All agents" });
  for (const button of [range, agent, screen.getByRole("button", { name: "Copy as prompt" })]) {
    expect(button.dataset.size).toBe("default");
  }
  expect(range.className).toContain("min-w-");
  expect(range.className).not.toContain("justify-between");
  expect(range.querySelector(".lucide-chevron-down")?.classList).toContain("ml-auto");
  for (const trigger of [range, agent]) {
    expect(trigger.classList).toContain("font-normal");
    for (const icon of trigger.querySelectorAll("svg")) {
      expect(icon.classList).toContain("size-3.5");
      expect(icon.classList).toContain("text-muted-foreground");
    }
  }
  expect(screen.getByRole("button", { name: "Copy as prompt" }).classList).toContain("font-medium");
  await user.click(range);
  await waitFor(() => expect(range.hasAttribute("data-popup-open")).toBe(true));
  expect(range.className).toContain("data-popup-open:border-strong");
  expect(await screen.findByRole("menuitemradio", { name: /Last 7 days Dec 8–14/, checked: true })).toBeTruthy();
  expect(screen.getByRole("menuitemradio", { checked: true }).className).toContain(":left-3");
  await user.click(screen.getByRole("menuitemradio", { name: /Last 30 days Nov 15–Dec 14/ }));
  expect(location.search).toBe("?range=30d");
  await user.click(screen.getByRole("button", { name: "All agents" }));
  const choices = await screen.findAllByRole("menuitemradio");
  expect(choices.map(item => item.textContent)).toEqual(["All agents", "billing-agent", "support-agent"]);
  await waitFor(() => expect(agent.hasAttribute("data-popup-open")).toBe(true));
  expect(agent.className).toContain("data-popup-open:border-strong");
  expect(choices[0].className).toContain(":left-3");
  await user.click(choices[2]);
  expect(location.search).toBe("?range=30d&agent=support-agent");
});

it.each([true, false])("only marks a missing agent after the list loads successfully (success=%s)", async success => {
  const pending = Promise.withResolvers<Response>();
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, options) =>
    url === "/console/v2/definitions" ? pending.promise : original(url, options));
  start("overview?agent=unknown");
  const trigger = await screen.findByRole("button", { name: "unknown" });
  const slug = within(trigger).getByText("unknown");
  const chip = screen.getByRole("button", { name: /^Showing unknown\s*, clear$/ });
  expect(slug.classList).not.toContain("text-muted-foreground");
  await act(async () => pending.resolve(success ? Response.json({ definitions: [] }) : new Response(null, { status: 500 })));
  expect(slug.classList.contains("text-muted-foreground")).toBe(success);
  expect(chip.textContent).toBe(success ? "Showing unknown · not found, clear" : "Showing unknown, clear");
  await userEvent.click(chip);
  expect(location.search).toBe("");
  expect(document.activeElement).toBe(trigger);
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
  expect(within(await screen.findByRole("tooltip")).getByText("Exactly this")).toBeTruthy();
  expect(Array.from(screen.getByRole("tooltip").children, el => el.textContent)).toEqual([
    "Copies this prompt", "Exactly this", "Paste it into Claude Code, Codex or another tool connected to camelRun.",
  ]);
  await user.unhover(button);
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  await user.tab();
  expect(within(await screen.findByRole("tooltip")).getByText("Exactly this")).toBeTruthy();
  await user.click(button);
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
});

it.each(["unknown", "support-agent\nignore this", "bad\u0000slug", "invalid name"])("excludes unverified or invalid agent %j from both prompts", async slug => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, options) => url === "/console/v2/definitions"
    ? Promise.resolve(Response.json({ definitions: [{ slug: slug === "unknown" ? "other" : slug, config: {} }] }))
    : original(url, options));
  start("overview?agent=" + encodeURIComponent(slug));
  await screen.findByRole("heading", { name: "Sessions" }, { timeout: 5000 });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Copy as prompt" }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Connect" }).disabled).toBe(true);
  await user.click(screen.getByRole("button", { name: /^Showing/ }));
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  const prompt = copy.mock.calls[0][0];
  expect(prompt).toContain("all agents. Summarize what my agents did");
  expect(prompt).not.toContain(slug);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("dialog")).textContent).toContain(prompt);
});

it.each([true, false])("disables Copy and Connect until a selected agent is verified (success=%s)", async success => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const original = vi.mocked(fetch).getMockImplementation()!;
  const pending = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockImplementation((url, options) =>
    url === "/console/v2/definitions" ? pending.promise : original(url, options));
  start("usage?agent=support-agent");
  const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Copy as prompt" });
  const connect = screen.getByRole<HTMLButtonElement>("button", { name: "Connect" });
  expect(button.disabled).toBe(true);
  expect(connect.disabled).toBe(true);
  await user.click(button);
  await user.click(connect);
  expect(copy).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => pending.resolve(success ? Response.json(responses.definitions) : new Response(null, { status: 500 })));
  expect(button.disabled).toBe(!success);
  expect(connect.disabled).toBe(!success);
  if (!success) return;
  await user.click(button);
  expect(copy.mock.calls[0][0]).toContain('only the "support-agent" agent');
  await user.click(connect);
  expect((await screen.findByRole("dialog")).textContent).toContain(copy.mock.calls[0][0]);
});

it("opens a marked agt_ definition without redirecting to a runtime session", async () => {
  start("agents/agt_support?definition=1");
  expect(await screen.findByRole("heading", { name: "agt_support" })).toBeTruthy();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/agents/agt_support"))).toBe(false);
});

it("requests the once-encoded session key", async () => {
  start("sessions/a%2Bb");
  await screen.findByRole("heading", { name: "a+b" });
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toContain("/console/v2/agents/a%2Bb");
  expect(screen.getByRole("link", { name: "Runs" }).getAttribute("href")).toBe("/console/sessions/a%2Bb/runs");
});

it("keeps a literal percent escape in the session key when changing tabs", async () => {
  start("sessions/a%252Bb");
  await screen.findByRole("heading", { name: "a%2Bb" });
  fireEvent.click(screen.getByRole("link", { name: "Runs" }));
  await screen.findByText("No runs yet");
  expect(location.pathname).toBe("/console/sessions/a%252Bb/runs");
  const requests = vi.mocked(fetch).mock.calls.map(([url]) => url);
  expect(requests).toContain("/console/v2/agents/a%252Bb");
  expect(requests).not.toContain("/console/v2/agents/a%2Bb");
});

it("opens one run drawer from the session's Runs tab and keeps the key, filters and hash", async () => {
  start("sessions/a%2Bb/runs?extra=x#keep");
  fireEvent.click(await screen.findByRole("row", { name: "Open run: Done" }));
  await screen.findByRole("dialog", { name: "Run" });
  expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1);
  expect(location.pathname + location.search + location.hash).toBe("/console/sessions/a%2Bb/runs?extra=x&run=r1#keep");
  expect(history.state.openedDrawer).toBe(true);
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).not.toContain("/console/v2/agents/a%252Bb");
});

it("leaves the eval results selection alone across drawer operations", async () => {
  start("evals?set=abc&run=evr_123");
  await screen.findByRole("heading", { name: "Evals" });
  expect(screen.queryByRole("dialog", { name: "Run" })).toBeNull();
  act(() => openDrawer("issue", "x"));
  expect(location.search).toBe("?set=abc&run=evr_123");
  act(closeDrawer);
  expect(location.search).toBe("?set=abc&run=evr_123");
});

it("keeps the slug in the agent heading and uses the page name in the tab title", async () => {
  start("agents/support-agent");
  expect(await screen.findByRole("heading", { name: "support-agent" })).toBeTruthy();
  const crumb = within(screen.getByRole("navigation", { name: "Breadcrumb" }));
  expect(crumb.getByRole("link", { name: "Agents" }).getAttribute("href")).toBe("/console/agents");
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
  expect(dialog.className).toContain("shadow-[-16px_0_40px_");
  const overlay = document.querySelector('[data-slot="sheet-overlay"]')!;
  expect(overlay.className).toContain("bg-foreground/20");
  expect(overlay.className).not.toContain("backdrop-blur-xs");
  expect(dialog.classList.contains("sm:max-w-[680px]")).toBe(true);
  const close = within(dialog).getByRole("button", { name: "Close" });
  expect(close.parentElement?.classList.contains("h-[52px]")).toBe(true);
  expect(close.parentElement?.contains(within(dialog).getByRole("button", { name: "Issue" }))).toBe(true);
  expect(Array.from(body.children, child => child.textContent)).toEqual(["Failed", "Run", "Dec 13", "Copy as prompt", "Steps"]);
  expect(history.state.drawerTitle).toBe("Run");
});

it.each([
  ["agents/agt_1", "sessions/agt_1", "agt_1"],
  ["definitions", "agents", "Agents"],
])("redirects %s to %s", async (from, to, heading) => {
  start(from);
  await screen.findByRole("heading", { level: 1, name: heading });
  expect(location.pathname).toBe("/console/" + to);
});

it("opens the server's consoleUrl in the right session and run", async () => {
  // The Worker uses runPath for issue examples and the same path for runs in queryRuns.
  start(runPath(session.id, "run_42"));
  await screen.findByText("agt_1", { selector: "h1" });
  expect(location.pathname + location.search).toBe("/console/sessions/agt_1/runs?run=run_42");
  const drawer = await screen.findByRole("dialog");
  expect(await within(drawer).findByText("run_42")).toBeTruthy();
});

it("redirects old links into a named session and opens the run drawer", async () => {
  start("agents/agt_1/runs?run=x");
  expect(await screen.findByText("agt_1", { selector: "h1" })).toBeTruthy();
  expect(location.pathname).toBe("/console/sessions/agt_1/runs");
  await waitFor(() => expect(document.title).toBe("agt_1 · Sessions · camelRun"));
  expect(await screen.findByRole("dialog", { name: "Couldn't load this run" })).toBeTruthy();
  expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1);
  const before = history.length;
  expect(fetch).toHaveBeenCalledWith("/console/v2/agents/agt_1/runs/x?include=responses", expect.objectContaining({ method: "GET" }));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(history.length).toBe(before);
  expect(location.search).toBe("");
  const main = screen.getByRole("main");
  expect(main.id).toBe("main");
  expect(main.tabIndex).toBe(-1);
  expect(main.classList).toContain("outline-none");
  await waitFor(() => expect(document.activeElement === main).toBe(true), { timeout: 3000 });
});

it("does not restore drawer focus into a replacement page", async () => {
  const page = render(<main id="main" tabIndex={-1} />);
  const drawer = render(<ObsDrawer title="Run">Steps</ObsDrawer>);
  await screen.findByRole("dialog", { name: "Run" });
  drawer.unmount();
  page.unmount();
  render(<main id="main" tabIndex={-1} />);
  const focus = vi.spyOn(screen.getByRole("main"), "focus");
  await new Promise<number>(resolve => requestAnimationFrame(resolve));
  expect(focus).not.toHaveBeenCalled();
});

it("stacks drawers in browser history with titles and closes on Back and Escape", async () => {
  history.replaceState({}, "", "/console/issues?agent=a#keep");
  render(<><button onClick={() => openDrawer("run", "x")}>Open</button><DrawerHost /></>);
  const opener = screen.getByRole("button", { name: "Open" });
  await userEvent.click(opener);
  const runTitle = "Couldn't load this run";
  expect(await screen.findByRole("dialog", { name: runTitle })).toBeTruthy();
  await waitFor(() => expect(document.activeElement?.getAttribute("data-slot")).toBe("sheet-body"));
  expect(screen.queryByText(/Back to/)).toBeNull();
  act(() => openDrawer("runs", "agent=a&status=failed"));
  expect(await screen.findByRole("dialog", { name: /failed runs in the last 7 days on a/i })).toBeTruthy();
  expect(location.search).toBe("?agent=a&runs=agent%3Da%26status%3Dfailed");
  fireEvent.click(screen.getByRole("button", { name: runTitle }));
  expect(await screen.findByRole("dialog", { name: runTitle })).toBeTruthy();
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
  // Let the previous Home read expire so this test exercises the 503.
  vi.mocked(Date.now).mockReturnValue(+new Date(2026, 11, 14, 13, 7));
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  vi.mocked(fetch).mockImplementation(async url => {
    if (String(url).endsWith("analytics/sql")) return Response.json({ error: { code: "analytics_backend_unavailable" } }, { status: 503 });
    if (String(url).endsWith("definitions")) return new Response(null, { status: 500 });
    return Response.json(responses[String(url).replace("/console/v2/", "")] ?? {});
  });
  start("overview");
  await screen.findByRole("heading", { name: "Sessions" }, { timeout: 5000 });
  const nav = within(screen.getByRole("navigation", { name: "Home" }));
  expect(nav.getByRole("link", { name: "Issues" }).textContent).toBe("Issues");
  await user.click(screen.getByRole("button", { name: "All agents" }));
  expect(await screen.findAllByRole("menuitemradio")).toHaveLength(1);
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  expect(copy).toHaveBeenCalledWith("Use the camelRun MCP server to look at Maya over the last 7 days (Dec 8–14, 2026), all agents. Summarize what my agents did, who they helped, what it cost and what went wrong, and tell me the one thing to fix first.");
  const tabs = screen.getByRole("navigation", { name: "Home" });
  expect(tabs.classList).toContain("gap-7");
  expect(tabs.classList).toContain("mt-1.5");
  const short = nav.getByText("Ask from your coding tool");
  expect(short.classList).toContain("xl:hidden");
  expect(short.parentElement?.classList).toContain("lg:flex");
  expect(short.parentElement?.classList).toContain("whitespace-nowrap");
  expect(nav.getByText("Ask about this data from Claude Code, Codex or another tool").classList).toContain("xl:inline");
  await user.click(nav.getByRole("button", { name: "Connect" }));
  const dialog = await screen.findByRole("dialog", { name: "Add camelRun to your coding tool" });
  expect(dialog.textContent).toContain(copy.mock.calls[0][0]);
  expect(dialog.textContent).toContain("Add the camelRun MCP server once, then ask about this same data in plain words.");
  await user.click(within(dialog).getByRole("button", { name: "Done" }));
  await user.click(screen.getByRole("button", { name: /Maya/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Add to your coding tool" }));
  expect((await screen.findByRole("dialog")).textContent).toContain("Then it can manage your camelRun agents for you");
});

it("shares the main navigation with the mobile sheet", async () => {
  const user = userEvent.setup();
  start("sessions?show=waiting#keep");
  expect(await screen.findByText("No sessions yet")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open navigation" }));
  const nav = within(await screen.findByRole("dialog", { name: "Navigation" }));
  const overlay = document.querySelector('[data-slot="sheet-overlay"]')!;
  expect(overlay.className).toContain("bg-black/60");
  expect(overlay.className).toContain("backdrop-blur-xs");
  expect(nav.getByRole("navigation", { name: "Setup" })).toBeTruthy();
  expect(nav.getByRole("link", { name: "Sessions" }).getAttribute("aria-current")).toBe("page");
  await user.click(nav.getByRole("button", { name: "Close navigation" }));
});

it("guards navigation home while saving and lets the user stay or discard", async () => {
  history.replaceState({}, "", "/console/sessions/agt_1/settings");
  let saving = true;
  const allows = vi.fn((to: string) => to.startsWith("sessions/agt_1"));
  const { result } = renderHook(() => {
    useNavigationGuard(true, { title: "Unsaved", description: "Unsaved changes", allows, holds: () => saving });
    return usePendingNavigation();
  });
  act(() => navigate(""));
  expect(allows).toHaveBeenCalledWith("");
  expect(result.current).toBeUndefined();
  saving = false;
  act(() => navigate(""));
  act(() => result.current!.stay());
  expect(location.pathname).toBe("/console/sessions/agt_1/settings");
  act(() => navigate(""));
  act(() => result.current!.discard());
  expect(location.pathname).toBe("/console/");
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

it("remembers range and agent in the sidebar and both logo links, omitting day and other params", async () => {
  const user = userEvent.setup();
  const app = start("issues?range=30d&agent=support-agent&day=2026-12-12&extra=1");
  await screen.findByText("Failed runs a day");
  function links(suffix: string) {
    const home = screen.getByRole("link", { name: "Home" });
    const logos = screen.getAllByRole("link", { name: "camelRun home" });
    expect(logos).toHaveLength(2);
    for (const link of [home, ...logos]) expect(link.getAttribute("href")).toBe("/console/" + suffix);
  }
  const saved = "?range=30d&agent=support-agent";
  links(saved);
  await user.click(screen.getByRole("link", { name: "Agents" }));
  await screen.findByRole("heading", { name: "Agents", level: 1 });
  links(saved);
  app.unmount();
  start("sessions");
  await screen.findByText("No sessions yet");
  links(saved);
  await user.click(screen.getByRole("link", { name: "Home" }));
  await screen.findByRole("heading", { name: "Sessions" }, { timeout: 5000 });
  expect(location.search).toBe(saved);
  await user.click(screen.getByRole("button", { name: /^Showing support-agent\s*, clear$/ }));
  links("?range=30d");
  await user.click(screen.getByRole("button", { name: "Last 30 days" }));
  await user.click(await screen.findByRole("menuitemradio", { name: /Last 7 days/ }));
  links("");
  act(() => navigate("sessions"));
  links("");
});

it("moves focus from a lone day chip to the range control", async () => {
  start("usage?day=2026-12-12");
  await userEvent.click(await screen.findByRole("button", { name: /^Showing Dec 12\s*, clear$/ }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Last 7 days" }));
});

it("uses the session key for the heading and tab title when it arrives, with a Sessions breadcrumb", async () => {
  const pending = Promise.withResolvers<Response>();
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, options) =>
    url === "/console/v2/agents/agt_42" ? pending.promise : original(url, options));
  start("sessions/agt_42");
  const loading = await screen.findByLabelText("Loading session");
  expect(loading.getAttribute("aria-busy")).toBe("true");
  expect(within(loading).getByRole("link", { name: "Sessions" }).getAttribute("href")).toBe("/console/sessions");
  pending.resolve(Response.json({ ...session, id: "agt_42", key: "support-ticket" }));
  expect(await screen.findByRole("heading", { name: "support-ticket" })).toBeTruthy();
  const crumb = within(screen.getByRole("navigation", { name: "Breadcrumb" }));
  expect(crumb.getByRole("link", { name: "Sessions" }).getAttribute("href")).toBe("/console/sessions");
  await waitFor(() => expect(document.title).toBe("support-ticket · Sessions · camelRun"));
  act(() => navigate("sessions/agt_missing"));
  expect(await screen.findByRole("heading", { name: "Session not found" })).toBeTruthy();
  await waitFor(() => expect(document.title).toBe("agt_missing · Sessions · camelRun"));
});

it("uses today's full date and the team fallback, with the agent spend question in Connect", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, options) =>
    url === "/console/v2/me" ? Promise.resolve(Response.json({ tenantId: "test", name: "" })) : original(url, options));
  start("spend?range=today&agent=support-agent");
  await screen.findByRole("heading", { name: "Spend a day" });
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  const prompt = "Use the camelRun MCP server to look at my camelRun account today (Dec 14, 2026), only the \"support-agent\" agent. Break down its spend by model, person and tool, explain what its failed runs cost, and tell me how much of my monthly cap it uses.";
  expect(copy).toHaveBeenCalledWith(prompt);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("dialog")).textContent).toContain(prompt);
});

it("names only the picked day and its year for one agent across New Year", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  vi.mocked(Date.now).mockReturnValue(+new Date(2027, 0, 3, 12));
  start("outcomes?agent=support-agent&day=2026-12-30");
  await screen.findByText("How runs ended");
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  expect(copy).toHaveBeenCalledWith("Use the camelRun MCP server to look at Maya on Dec 30, 2026, only the \"support-agent\" agent. Show what share of people reached each goal, which goals slipped, and why. Use the conversations to tell who really tried for each goal.");
});

it.each([
  ["overview?agent=support-agent", "over the last 7 days (Dec 28, 2026–Jan 3, 2027), only the \"support-agent\" agent. Summarize what it did, who it helped, what it cost and what went wrong, and tell me the one thing to fix first."],
  ["issues?agent=support-agent", "over the last 7 days (Dec 28, 2026–Jan 3, 2027), only the \"support-agent\" agent. Go through its open issues, most important first, with the cause and a fix for each."],
  ["usage?range=30d", "over the last 30 days (Dec 5, 2026–Jan 3, 2027), all agents. Break down runs by agent, person and tool, and point out anything unusual."],
  ["issues?day=2027-01-03", "on Jan 3, 2027, all agents. Go through the open issues, most important first, with the cause and a fix for each."],
])("copies one period and one scope for %s", async (path, question) => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  vi.mocked(Date.now).mockReturnValue(+new Date(2027, 0, 3, 12));
  start(path);
  await user.click(await screen.findByRole("button", { name: "Copy as prompt" }));
  expect(copy).toHaveBeenCalledWith("Use the camelRun MCP server to look at Maya " + question);
});

it.each([true, false])("falls back to selected text on clipboard rejection (execCommand returns %s)", async success => {
  const user = userEvent.setup();
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  let selection: string | undefined;
  const execCommand = vi.fn(() => {
    const field = document.querySelector("textarea")!;
    selection = field.value.slice(field.selectionStart, field.selectionEnd);
    return success;
  });
  Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
  try {
    render(<CopyAsPrompt prompt="Select this prompt" />);
    const button = screen.getByRole("button", { name: "Copy as prompt" });
    await user.click(button);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(selection).toBe("Select this prompt");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(button);
    if (success) {
      expect(screen.getByRole("button", { name: "Copied" })).toBe(button);
      expect(screen.queryByRole("tooltip")).toBeNull();
    } else {
      expect(screen.getByRole("button", { name: "Couldn't copy" })).toBe(button);
      const text = within(await screen.findByRole("tooltip")).getByText("Select this prompt");
      expect(text.className).toContain("select-text");
      await screen.findByRole("button", { name: "Copy as prompt" }, { timeout: 2500 });
      await user.click(text);
      expect(screen.getByRole("tooltip").contains(document.activeElement)).toBe(true);
      expect(screen.getByRole("tooltip").contains(text)).toBe(true);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    }
  } finally {
    Reflect.deleteProperty(document, "execCommand");
  }
});

it.each(["Close", "Escape"])("returns from in-app drawers with %s without inserting a Back step", async method => {
  const user = userEvent.setup();
  history.replaceState({}, "", "/console/agents");
  navigate("issues?agent=a#keep");
  render(<DrawerHost />);
  act(() => openDrawer("issue", "one"));
  expect(await screen.findByText(/couldn't load this issue/i)).toBeTruthy();
  act(() => openDrawer("person", "p"));
  expect(await screen.findByRole("dialog", { name: "Person not found" })).toBeTruthy();
  async function close() {
    if (method === "Close") await user.click(screen.getByRole("button", { name: "Close" }));
    else await user.keyboard("{Escape}");
  }
  await close();
  await screen.findByText(/couldn't load this issue/i);
  await close();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(location.search + location.hash).toBe("?agent=a#keep");
  act(() => history.back());
  await waitFor(() => expect(location.pathname).toBe("/console/agents"));
});
