import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/main";
import { CopyAsPrompt } from "@/components/obs/copy-as-prompt";
import { ObsDrawer } from "@/components/obs/drawer";
import { StatusDot } from "@/components/obs/status-dot";
import { DrawerHost } from "@/components/obs/drawer-host";
import { navigate, useNavigationGuard, usePendingNavigation } from "@/lib/router";
import { closeDrawer, openDrawer } from "@/lib/drawers";
import { useHomeState } from "@/lib/home-state";
import { consumePreview, isPreview, setPreview, usePreview } from "@/lib/preview";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

const me = { tenantId: "test" };
const key = "camelrun.preview:test";
const returnKey = "camelrun.preview.return:test:test";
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
  sessionStorage.clear();
  history.replaceState(null, "", "/console/");
});

function start(path: string) {
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + path);
  return render(<App />);
}

it("keeps an unsaved definition mounted across another tab's switch until a full load", async () => {
  const app = start("definitions");
  fireEvent.click(await screen.findByRole("button", { name: "New definition" }));
  const name = await screen.findByLabelText<HTMLInputElement>("Name");
  fireEvent.change(name, { target: { value: "draft" } });
  localStorage.setItem(key, "new-console");
  act(() => { dispatchEvent(new StorageEvent("storage", { key })); });
  app.rerender(<App />);
  expect(isPreview()).toBe(false);
  expect(screen.getByLabelText("Name")).toBe(name);
  expect(name.value).toBe("draft");
  expect(location.pathname).toBe("/console/definitions");
  app.unmount();
  start("definitions");
  await screen.findByText("The Agents page is being built");
  expect(location.pathname).toBe("/console/agents");
});

it("waits for identity before applying a query switch and ignores global keys", async () => {
  const pending = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockReturnValueOnce(pending.promise);
  localStorage.setItem("camelrun.preview", "new-console");
  sessionStorage.setItem("camelrun.preview.return", JSON.stringify({ from: "?agent=private", to: "" }));
  start("?preview=on");
  expect(location.search).toBe("?preview=on");
  expect(localStorage.getItem("camelrun.preview:alice")).toBeNull();
  pending.resolve(Response.json({ ...me, accountId: "alice" }));
  await screen.findByText("The Overview tab is being built");
  expect(location.search).toBe("");
  expect(localStorage.getItem("camelrun.preview:alice")).toBe("new-console");
  expect(localStorage.getItem(key)).toBeNull();
});

it("isolates preferences by person and return URLs by person and team", () => {
  const alice = { ...me, accountId: "alice" };
  const bob = { ...me, accountId: "bob" };
  history.replaceState({}, "", "/console/?preview=on&agent=private");
  consumePreview(alice);
  expect(isPreview()).toBe(true);
  consumePreview(bob);
  expect(isPreview()).toBe(false);
  consumePreview({ ...alice, tenantId: "other" });
  expect(isPreview()).toBe(true);
  consumePreview(alice);
  setPreview(false);
  expect(location.search).toBe("");
  consumePreview(bob);
  setPreview(true);
  expect(location.search).toBe("");
  consumePreview({ ...alice, tenantId: "other" });
  setPreview(true);
  expect(location.search).toBe("");
  consumePreview(alice);
  expect(location.search).toBe("?agent=private");
});

it("never puts another person's Home filters in links on a shared team", async () => {
  const original = vi.mocked(fetch).getMockImplementation()!;
  let accountId = "alice";
  vi.mocked(fetch).mockImplementation((url, options) =>
    url === "/console/v2/me" ? Promise.resolve(Response.json({ ...me, accountId })) : original(url, options));
  const app = start("overview?preview=on&agent=private");
  await screen.findByText("The Overview tab is being built");
  expect(screen.getByRole("link", { name: "Home" }).getAttribute("href")).toBe("/console/?agent=private");
  app.unmount();
  accountId = "bob";
  start("sessions?preview=on");
  await screen.findByText("The Sessions page is being built");
  expect(screen.getByRole("link", { name: "Home" }).getAttribute("href")).toBe("/console/");
});

it.each(["query", "reload", "menu"])("translates the same definition URL on a %s switch", mode => {
  localStorage.setItem(key, "new-console");
  history.replaceState({}, "", "/console/agents/support#keep");
  consumePreview(me);
  if (mode === "menu") setPreview(false);
  else {
    if (mode === "query") history.replaceState({}, "", "?preview=off#keep");
    else localStorage.setItem(key, "off");
    consumePreview(me);
  }
  expect(location.pathname + location.search + location.hash).toBe("/console/definitions#keep");
  expect(isPreview()).toBe(false);
  expect(localStorage.getItem(key)).toBe("off");
});

it.each([["1", "?range=today"], ["7", ""], ["30", "?range=30d"]])("keeps %s days across URL switches", (days, range) => {
  localStorage.setItem(key, "off");
  history.replaceState({}, "", "/console/usage?preview=on&days=" + days + "#keep");
  consumePreview(me);
  expect(location.search + location.hash).toBe(range + "#keep");
  history.replaceState({}, "", (range ? range + "&" : "?") + "preview=off#keep");
  consumePreview(me);
  expect(location.search + location.hash).toBe("?days=" + days + "#keep");
});

it("translates a shared Usage range on explicit opt-out, even on a first visit", () => {
  history.replaceState({}, "", "/console/usage?range=today&preview=off");
  consumePreview(me);
  expect(location.search).toBe("?days=1");
});

it("keeps the in-memory preference and URL in sync if writes throw", () => {
  localStorage.setItem(key, "new-console");
  history.replaceState({}, "", "/console/sessions/a/runs?run=r");
  consumePreview(me);
  const { result } = renderHook(usePreview);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  act(() => setPreview(false));
  expect(result.current).toBe(false);
  expect(location.pathname + location.search).toBe("/console/agents/a/runs?run=r");
  act(() => setPreview(true));
  expect(result.current).toBe(true);
  expect(location.pathname + location.search).toBe("/console/sessions/a/runs?run=r");
});

it("always guards a switch, even when the URL does not change", () => {
  consumePreview(me);
  const { result } = renderHook(() => {
    useNavigationGuard(true, { title: "Unsaved", description: "Keep editing" });
    return usePendingNavigation();
  });
  act(() => setPreview(true));
  act(() => result.current!.stay());
  expect(isPreview()).toBe(false);
  expect(localStorage.getItem(key)).toBeNull();
});

it.each(["sessions", "sessions/agt_123", "spend", "issues", "outcomes"])("offers the preview only on its missing page %s without loading page data", async path => {
  start(path + "?extra=x#keep");
  await screen.findByRole("heading", { name: "Page not found" });
  const link = screen.getByRole("link", { name: "Turn on the preview" });
  expect(link.parentElement!.textContent).toBe("This page is part of the new console preview. Turn on the preview");
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url).sort()).toEqual([
    "/console/v2/agents", "/console/v2/billing", "/console/v2/me", "/console/v2/me/v1-migration",
  ]);
  fireEvent.click(link);
  expect(isPreview()).toBe(true);
  expect(location.pathname + location.search + location.hash).toBe("/console/" + path + "?extra=x#keep");
});

it("leaves today's nav and reads alone when off, then switches the same sidebar live", async () => {
  start("unknown");
  const aside = within(await screen.findByRole("complementary"));
  const mainLinks = () => within(aside.getByRole("navigation", { name: "Main" })).getAllByRole("link").map(a => a.textContent);
  expect(mainLinks()).toEqual(["Overview", "Agents", "Usage", "Experiments", "API keys", "Models", "Definitions", "Repositories", "Integrations"]);
  expect(aside.queryByText("Setup")).toBeNull();
  await screen.findByRole("heading", { name: "Page not found" });
  expect(screen.queryByText(/part of the new console preview/)).toBeNull();
  const requests = () => vi.mocked(fetch).mock.calls.map(([path]) => path);
  await waitFor(() => expect(requests()).toEqual(expect.arrayContaining(["/console/v2/billing", "/console/v2/agents"])));
  const before = requests();
  expect(before).not.toContain("/console/v2/definitions");
  expect(before).not.toContain("/console/v2/analytics/sql");
  const user = userEvent.setup();
  const gutters = screen.getByRole("main").firstElementChild!;
  const sidebar = screen.getByRole("complementary");
  expect(sidebar.className).not.toContain("max-[1370px]");
  expect(gutters.className).not.toContain("max-[1370px]");
  await user.click(aside.getByRole("button", { name: /Maya/ }));
  await screen.findByRole("menuitem", { name: "Sign out" });
  expect(screen.queryByRole("menuitem", { name: /preview/ })).toBeNull();
  await user.keyboard("{Escape}");
  act(() => setPreview(true));
  await waitFor(() => expect(mainLinks()).toEqual(["Home", "Agents", "Sessions", "Experiments"]));
  const setup = within(aside.getByRole("navigation", { name: "Setup" }));
  expect(setup.getAllByRole("link").map(a => a.textContent)).toEqual(["API keys", "Models", "Repositories", "Integrations"]);
  expect(requests()).toEqual(before);
  expect(sidebar.className).toContain("lg:max-[1370px]:w-[220px]");
  expect(gutters.className).toContain("lg:max-[1370px]:px-8");
  await user.click(aside.getByRole("button", { name: /Maya/ }));
  const turnOff = await screen.findByRole("menuitem", { name: "Turn off the preview" });
  expect(turnOff.querySelector("svg.lucide-eye-off")).toBeTruthy();
  expect(screen.getAllByRole("menuitem").slice(-3).map(item => item.textContent))
    .toEqual(["Add to your coding tool", "Turn off the preview", "Sign out"]);
  await user.click(turnOff);
  expect(isPreview()).toBe(false);
  expect(aside.getByText("Definitions")).toBeTruthy();
  expect(localStorage.getItem(key)).toBe("off");
  await user.click(aside.getByRole("button", { name: /Maya/ }));
  const turnOn = await screen.findByRole("menuitem", { name: "Turn on the preview" });
  expect(screen.getAllByRole("menuitem").slice(-3).map(item => item.textContent))
    .toEqual(["Add to your coding tool", "Turn on the preview", "Sign out"]);
  expect(turnOn.querySelector("svg.lucide-eye")).toBeTruthy();
  await user.click(turnOn);
  expect(isPreview()).toBe(true);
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
  start("?preview=on");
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
  start("overview?preview=on&agent=unknown");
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
  start("overview?preview=on&agent=" + encodeURIComponent(slug));
  await screen.findByText("The Overview tab is being built");
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  const prompt = copy.mock.calls[0][0];
  expect(prompt).toContain("all agents. Summarize what my agents did");
  expect(prompt).not.toContain(slug);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("dialog")).textContent).toContain(prompt);
});

it("never scopes prompts to an agent while its definition is unverified", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const original = vi.mocked(fetch).getMockImplementation()!;
  const pending = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockImplementation((url, options) =>
    url === "/console/v2/definitions" ? pending.promise : original(url, options));
  start("overview?preview=on&agent=support-agent");
  await user.click(await screen.findByRole("button", { name: "Copy as prompt" }));
  expect(copy.mock.calls[0][0]).toContain("all agents.");
  await act(async () => pending.resolve(new Response(null, { status: 500 })));
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("dialog")).textContent).toContain(copy.mock.calls[0][0]);
});

it("opens an agt_ definition without redirecting again to a runtime session", async () => {
  start("definitions?edit=agt_support&preview=on");
  await screen.findByText("The agent page is being built");
  expect(screen.getByRole("heading", { name: "agt_support" })).toBeTruthy();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/agents/agt_support"))).toBe(false);
});

it("requests the once-encoded session key", async () => {
  start("sessions/a%2Bb?preview=on");
  await screen.findByRole("heading", { name: "a+b" });
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toContain("/console/v2/agents/a%2Bb");
});

it("leaves the eval results selection alone across drawer operations and a mode switch", async () => {
  start("evals?preview=on&set=abc&run=evr_123");
  await screen.findByRole("heading", { name: "Evals" });
  expect(screen.queryByRole("dialog", { name: "Run" })).toBeNull();
  act(() => openDrawer("issue", "x"));
  expect(location.search).toBe("?set=abc&run=evr_123");
  act(closeDrawer);
  act(() => setPreview(false));
  expect(location.search).toBe("?set=abc&run=evr_123");
});

it("keeps the slug in the agent heading and uses the page name in its placeholder", async () => {
  start("agents/support-agent?preview=on");
  expect(await screen.findByText("The agent page is being built")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "support-agent" })).toBeTruthy();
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

it("redirects old links into a named session and opens the run drawer", async () => {
  start("agents/agt_1/runs?preview=on&run=x");
  expect(await screen.findByText("The session page is being built")).toBeTruthy();
  expect(location.pathname).toBe("/console/sessions/agt_1/runs");
  await waitFor(() => expect(document.title).toBe("agt_1 · Sessions · camelRun"));
  expect(await screen.findByRole("dialog", { name: "Run" })).toBeTruthy();
  const before = history.length;
  expect(screen.getByText("The run drawer is being built")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Turn off the preview" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(history.length).toBe(before);
  expect(location.search).toBe("");
  const main = screen.getByRole("main");
  expect(main.id).toBe("main");
  expect(main.tabIndex).toBe(-1);
  expect(main.classList).toContain("outline-none");
  await waitFor(() => expect(document.activeElement === main).toBe(true), { timeout: 3000 });
});

it("stacks drawers in browser history with titles and closes on Back and Escape", async () => {
  history.replaceState({}, "", "/console/issues?agent=a#keep");
  render(<><button onClick={() => openDrawer("run", "x")}>Open</button><DrawerHost /></>);
  const opener = screen.getByRole("button", { name: "Open" });
  await userEvent.click(opener);
  expect(await screen.findByText("The run drawer is being built")).toBeTruthy();
  await waitFor(() => expect(document.activeElement?.getAttribute("data-slot")).toBe("sheet-body"));
  expect(screen.queryByText(/Back to/)).toBeNull();
  act(() => openDrawer("runs", "agent=a&status=failed"));
  expect(await screen.findByText("The runs list is being built")).toBeTruthy();
  expect(location.search).toBe("?agent=a&runs=agent%3Da%26status%3Dfailed");
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(await screen.findByText("The run drawer is being built")).toBeTruthy();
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
  await screen.findByText("The Overview tab is being built");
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

it("shares the preview navigation with the mobile sheet and switches off from a placeholder", async () => {
  const user = userEvent.setup();
  start("sessions?preview=on&show=waiting#keep");
  expect(await screen.findByText("The Sessions page is being built")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open navigation" }));
  const nav = within(await screen.findByRole("dialog", { name: "Navigation" }));
  const overlay = document.querySelector('[data-slot="sheet-overlay"]')!;
  expect(overlay.className).toContain("bg-black/60");
  expect(overlay.className).toContain("backdrop-blur-xs");
  expect(nav.getByRole("navigation", { name: "Setup" })).toBeTruthy();
  expect(nav.getByRole("link", { name: "Sessions" }).getAttribute("aria-current")).toBe("page");
  await user.click(nav.getByRole("button", { name: "Close navigation" }));
  const off = screen.getByRole("button", { name: "Turn off the preview" });
  expect(off.className).toContain("decoration-dashed");
  expect(off.className).toContain("focus-visible:ring-offset-2");
  expect(off.className).toContain("focus-visible:ring-offset-background");
  await user.click(off);
  expect(isPreview()).toBe(false);
  expect(location.pathname + location.search + location.hash).toBe("/console/agents?show=waiting#keep");
});

it("switches today's Agents list to Sessions through the account menu", async () => {
  const user = userEvent.setup();
  start("agents?preview=off#keep");
  const aside = within(await screen.findByRole("complementary"));
  await user.click(aside.getByRole("button", { name: /Maya/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn on the preview" }));
  expect(await screen.findByText("The Sessions page is being built")).toBeTruthy();
  expect(location.pathname + location.hash).toBe("/console/sessions#keep");
  await user.click(aside.getByRole("link", { name: "Agents" }));
  await screen.findByText("The Agents page is being built");
  await user.click(aside.getByRole("button", { name: /Maya/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn off the preview" }));
  expect(location.pathname).toBe("/console/definitions");
  expect(isPreview()).toBe(false);
});

it("restores the exact Home URL from the account menu after leaving from a placeholder", async () => {
  const user = userEvent.setup();
  const from = "issues?range=30d&agent=support-agent&day=2026-12-12#keep";
  start(from.replace("?", "?preview=on&"));
  await user.click(await screen.findByRole("button", { name: "Turn off the preview" }));
  expect(location.pathname + location.search + location.hash).toBe("/console/usage?days=30#keep");
  await user.click(screen.getByRole("button", { name: /Maya/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn on the preview" }));
  await screen.findByText("The Issues tab is being built");
  expect(location.pathname + location.search + location.hash).toBe("/console/" + from);
  expect(sessionStorage.getItem(returnKey)).toBeNull();
});

it.each([
  ["definitions?edit=other", "agents/other"],
  ["usage?days=1#keep", "usage?range=today#keep"],
  ["usage?days=30#changed", "usage?range=30d#changed"],
])("uses normal redirects and discards the saved return after moving to %s", (full, expected) => {
  localStorage.setItem(key, "new-console");
  consumePreview(me);
  history.replaceState({}, "", "/console/spend?agent=a&range=30d#keep");
  setPreview(false);
  navigate(full);
  setPreview(true);
  expect(location.pathname + location.search + location.hash).toBe("/console/" + expected);
  expect(sessionStorage.getItem(returnKey)).toBeNull();
});

it("leaves the preview preference alone when a navigation guard cancels a switch", () => {
  consumePreview(me);
  history.replaceState({}, "", "/console/agents/agt_1/settings");
  const { result } = renderHook(() => {
    useNavigationGuard(true, { title: "Unsaved", description: "Unsaved changes" });
    return usePendingNavigation();
  });
  act(() => setPreview(true));
  expect(isPreview()).toBe(false);
  act(() => result.current!.stay());
  expect(isPreview()).toBe(false);
  expect(location.pathname).toBe("/console/agents/agt_1/settings");
  act(() => setPreview(true));
  act(() => result.current!.discard());
  expect(isPreview()).toBe(true);
  expect(location.pathname).toBe("/console/sessions/agt_1/settings");
});

it("keeps the saved return until navigation is accepted", () => {
  localStorage.setItem(key, "new-console");
  consumePreview(me);
  history.replaceState({}, "", "/console/agents/support-agent");
  setPreview(false);
  const { result } = renderHook(() => {
    useNavigationGuard(true, { title: "Unsaved", description: "Unsaved changes" });
    return usePendingNavigation();
  });
  act(() => setPreview(true));
  act(() => result.current!.stay());
  expect(location.pathname).toBe("/console/definitions");
  act(() => setPreview(true));
  act(() => result.current!.discard());
  expect(location.pathname).toBe("/console/agents/support-agent");
  expect(sessionStorage.getItem(returnKey)).toBeNull();
});

it("falls back to the usual redirect if session storage is unavailable", () => {
  localStorage.setItem(key, "new-console");
  consumePreview(me);
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => { throw new Error("blocked"); });
  history.replaceState({}, "", "/console/issues?range=today&agent=a");
  setPreview(false);
  expect(location.pathname + location.search).toBe("/console/usage?days=1");
  setPreview(true);
  expect(location.pathname + location.search).toBe("/console/usage?range=today");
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

it.each([
  ["agents", "definitions", "agents"],
  ["agents/support-agent", "definitions", "agents/support-agent"],
  ["sessions", "agents", "sessions"],
  ["sessions/my-key", "agents/my-key", "sessions/my-key"],
  ["sessions/agt_42/settings", "agents/agt_42/settings", "sessions/agt_42/settings"],
  ["spend?range=30d&agent=support-agent", "usage?days=30", "spend?range=30d&agent=support-agent"],
])("switches %s off and on in place, before notifying subscribers", (path, off, on) => {
  localStorage.setItem(key, "new-console");
  consumePreview(me);
  history.replaceState({ consoleIndex: 0 }, "", "/console/" + path + "#keep");
  const seen: string[] = [];
  const record = () => seen.push(location.pathname + location.search + location.hash);
  window.addEventListener("camelrun:preview", record);
  const before = history.length;
  try {
    setPreview(false);
    setPreview(true);
    expect(seen).toEqual([`/console/${off}#keep`, `/console/${on}#keep`]);
    expect(history.length).toBe(before);
  } finally {
    window.removeEventListener("camelrun:preview", record);
  }
});

it("remembers range and agent in the sidebar and both logo links, omitting day and other params", async () => {
  const user = userEvent.setup();
  const app = start("issues?preview=on&range=30d&agent=support-agent&day=2026-12-12&extra=1");
  await screen.findByText("The Issues tab is being built");
  function links(suffix: string) {
    const home = screen.getByRole("link", { name: "Home" });
    const logos = screen.getAllByRole("link", { name: "camelRun home" });
    expect(logos).toHaveLength(2);
    for (const link of [home, ...logos]) expect(link.getAttribute("href")).toBe("/console/" + suffix);
  }
  const saved = "?range=30d&agent=support-agent";
  links(saved);
  await user.click(screen.getByRole("link", { name: "Agents" }));
  await screen.findByText("The Agents page is being built");
  links(saved);
  app.unmount();
  start("sessions");
  await screen.findByText("The Sessions page is being built");
  links(saved);
  await user.click(screen.getByRole("link", { name: "Home" }));
  await screen.findByText("The Overview tab is being built");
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
  start("usage?preview=on&day=2026-12-12");
  await userEvent.click(await screen.findByRole("button", { name: /^Showing Dec 12\s*, clear$/ }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Last 7 days" }));
});

it("uses the session key for the heading and tab title when it arrives, with a Sessions breadcrumb", async () => {
  const pending = Promise.withResolvers<Response>();
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, options) =>
    url === "/console/v2/agents/agt_42" ? pending.promise : original(url, options));
  start("sessions/agt_42?preview=on");
  expect(await screen.findByRole("heading", { name: "agt_42" })).toBeTruthy();
  const crumb = within(screen.getByRole("navigation", { name: "Breadcrumb" }));
  expect(crumb.getByRole("link", { name: "Sessions" }).getAttribute("href")).toBe("/console/sessions");
  pending.resolve(Response.json({ id: "agt_42", key: "support-ticket" }));
  expect(await screen.findByRole("heading", { name: "support-ticket" })).toBeTruthy();
  await waitFor(() => expect(document.title).toBe("support-ticket · Sessions · camelRun"));
  act(() => navigate("sessions/agt_missing"));
  expect(await screen.findByRole("heading", { name: "agt_missing" })).toBeTruthy();
  await waitFor(() => expect(document.title).toBe("agt_missing · Sessions · camelRun"));
});

it("uses today's full date and the team fallback, with the agent spend question in Connect", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, options) =>
    url === "/console/v2/me" ? Promise.resolve(Response.json({ tenantId: "test", name: "" })) : original(url, options));
  start("spend?preview=on&range=today&agent=support-agent");
  await screen.findByText("The Spend tab is being built");
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  const prompt = "Use the camelRun MCP server to look at my camelRun account today (Dec 14, 2026), only the \"support-agent\" agent. Break down its spend by model, person and tool, explain the wasted spend, and tell me how much of my budget it uses.";
  expect(copy).toHaveBeenCalledWith(prompt);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("dialog")).textContent).toContain(prompt);
});

it("names only the picked day and its year for one agent across New Year", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  vi.mocked(Date.now).mockReturnValue(+new Date(2027, 0, 3, 12));
  start("outcomes?preview=on&agent=support-agent&day=2026-12-30");
  await screen.findByText("The Outcomes tab is being built");
  await user.click(screen.getByRole("button", { name: "Copy as prompt" }));
  expect(copy).toHaveBeenCalledWith("Use the camelRun MCP server to look at Maya on Dec 30, 2026, only the \"support-agent\" agent. Show how often its goal tries reached their goal, which goals slipped, and why.");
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
  start(path + "&preview=on");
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
  expect(await screen.findByText("The issue drawer is being built")).toBeTruthy();
  act(() => openDrawer("person", "p"));
  expect(await screen.findByText("The person drawer is being built")).toBeTruthy();
  async function close() {
    if (method === "Close") await user.click(screen.getByRole("button", { name: "Close" }));
    else await user.keyboard("{Escape}");
  }
  await close();
  await screen.findByText("The issue drawer is being built");
  await close();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(location.search + location.hash).toBe("?agent=a#keep");
  act(() => history.back());
  await waitFor(() => expect(location.pathname).toBe("/console/agents"));
});
