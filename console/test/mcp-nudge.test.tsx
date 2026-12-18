import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "../web/components/account-menu";
import { McpConnectDialog } from "../web/components/mcp-connect-dialog";
import { McpConnectProvider, useMcpConnect } from "../web/components/mcp-connect";
import { setAgentIndexAccount } from "../web/lib/agent-index";
import type { AgentSummary, Me } from "../web/lib/api";
import {
  ASK_TOOLS, askPrompts, askText, claudeCodeCommand, endNudge, nudgeAccount, nudgeEnded, rememberTool, savedTool,
  type McpTool,
} from "../web/lib/mcp-nudge";
import { navigate } from "../web/lib/router";
import { samKey } from "./team-fixtures";

vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));

// Keep the real card for the unit harness even when a shell test rejects the import.
const { McpNudge } = await import("../web/components/mcp-nudge");

// The nudge to use camelRun from a coding tool, a card over the page's bottom-right corner: what it offers to ask, when
// it comes in, the room it keeps at the page's foot, when it goes for good, the dialog's steps and the account menu's
// way back to them. The shell tests also render the API keys page under the card.

const account = "ten_test";
const agent = (key: string, extra: Partial<AgentSummary> = {}): AgentSummary => ({
  id: `agt_${key}`, key, model: "openai/gpt-5", repoId: null, branch: "refs/heads/main", definition: null,
  createdAt: 1, updatedAt: 2, ...extra,
});
const failedRun = { id: "run_1", status: "failed" as const, at: 1 };
const waitingRun = { id: "run_2", status: "input_required" as const, at: 1 };
const lines = (agents: AgentSummary[]) => askPrompts(agents).map(ask => ask.lines.join(" / "));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/console/");
});

describe("what the card offers to ask", () => {
  it("names the account's own agents, two lines each: a failed one first, then a schedule, then one waiting", () => {
    expect(lines([
      agent("weekly-metrics"),
      agent("release-notes", { needsInput: true, latestRun: waitingRun }),
      agent("catalog-sync", { latestRun: failedRun }),
    ])).toEqual([
      "Why did catalog-sync fail? / Fix it if you can.",
      "Run weekly-metrics / every weekday at 9am.",
      "What is release-notes / waiting for?",
    ]);
    // Copied and shown in the dialog as one line.
    expect(askText(askPrompts([agent("catalog-sync", { latestRun: failedRun })])[0])).toBe("Why did catalog-sync fail? Fix it if you can.");
  });

  it("moves “fail?” down for a longer name, and skips names too long for two lines", () => {
    expect(lines([agent("weekly-metrics-digest", { latestRun: failedRun })])[0]).toBe("Why did weekly-metrics-digest / fail? Fix it if you can.");
    expect(lines([agent("a-very-long-agent-name-for-a-small-card", { latestRun: failedRun })])).toEqual([
      "Make an agent that reviews / my pull requests.",
      "Which of my agents cost / the most this week?",
      "Make an agent that answers / support email.",
    ]);
  });

  it("rolls Claude Code, Codex and Antigravity, each opening its own tab (Antigravity's is Another tool)", () => {
    expect(ASK_TOOLS).toEqual([
      { name: "Claude Code", tool: "claude-code" },
      { name: "Codex", tool: "codex" },
      { name: "Antigravity", tool: "other" },
    ]);
  });
});

describe("the corner card", () => {
  /** The card's height in these tests; jsdom lays nothing out. */
  const CARD_HEIGHT = 150;
  const windowState = { desktop: true, reduced: false };

  /** Media queries that follow `windowState`, one list per query so a change reaches the card's listeners. */
  function stubScreen(state: Partial<typeof windowState> = {}) {
    Object.assign(windowState, { desktop: true, reduced: false }, state);
    const lists = new Map<string, EventTarget>();
    class List extends EventTarget {
      constructor(readonly media: string) { super(); }
      get matches() {
        if (this.media === "(min-width: 64rem)") return windowState.desktop;
        return this.media.includes("reduced-motion") ? windowState.reduced : false;
      }
    }
    vi.stubGlobal("matchMedia", (query: string) => {
      if (!lists.has(query)) lists.set(query, new List(query));
      return lists.get(query);
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.slot === "mcp-nudge" && windowState.desktop ? CARD_HEIGHT : 0;
    });
    return (next: Partial<typeof windowState>) => {
      Object.assign(windowState, next);
      act(() => { for (const list of lists.values()) list.dispatchEvent(new Event("change")); });
    };
  }

  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  /** The console's shell as far as the card goes: it floats beside the page and asks it for room at its foot. */
  function Shell({ person }: { person: string }) {
    const [room, setRoom] = useState(0);
    return (
      <McpConnectProvider account={person}>
        <div data-testid="shell">
          <main id="main" tabIndex={-1} style={room ? { paddingBottom: room } : undefined}>
            <button>Outside</button>
          </main>
          <McpNudge account={person} eligible onRoom={setRoom} />
        </div>
      </McpConnectProvider>
    );
  }

  async function mountCard(
    agents: AgentSummary[] | Promise<AgentSummary[]> = [agent("catalog-sync", { latestRun: failedRun })],
    me: Pick<Me, "tenantId" | "accountId"> = { tenantId: account },
  ) {
    setAgentIndexAccount(me.tenantId);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ agents: await agents })));
    render(<Shell person={nudgeAccount(me)} />);
    await tick(0);
  }

  /** The whole console, signed in with Get started closed, on API keys unless `path` says otherwise. */
  async function mountConsole({ path = "api-keys", preview = false } = {}) {
    const { App } = await import("../web/main");
    history.replaceState(null, "", `/console/${path}`);
    localStorage.setItem(`camelrun:setup:${account}`, "skipped");
    if (!preview) localStorage.setItem(`camelrun.preview:${account}`, "off");
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      switch (path) {
        case "/console/v2/me": return Response.json({ tenantId: account, name: "Maya", tenant: "test" });
        case "/console/v2/me/v1-migration": return Response.json({ notice: null });
        case "/console/v2/billing": return Response.json({ balanceUsd: 5 });
        case "/console/v2/agents": return Response.json({ agents: [] });
        case "/console/v2/tokens": return Response.json({ tokens: [samKey] });
        default:
          // The preview's Home reads its data as it likes. The card doesn't depend on any of it.
          if (preview) return Response.json({});
          throw new Error(`Unexpected request: ${path}`);
      }
    }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(<App />);
    await tick(0);
    // Let both the page and the card mount before counting the card's 2,500ms.
    await act(async () => vi.dynamicImportSettled());
    return screen.getByRole("main").firstElementChild as HTMLElement;
  }

  async function showCard() {
    stubScreen();
    try {
      await mountCard();
      await tick(2500);
      return screen.getByRole("region", { hidden: true });
    } finally {
      // userEvent runs on real timers.
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  }

  it("waits for 2,500ms in a visible tab before it comes in", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    stubScreen();
    await mountCard();
    await tick(3000);
    expect(screen.queryByRole("region")).toBeNull();
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await tick(2499);
    expect(screen.queryByRole("region")).toBeNull();
    await tick(1);
    expect(screen.getByRole("region", { name: /Ask Claude Code/ })).toBeTruthy();
  });

  it("uses agents loaded during the wait without restarting the entrance timer", async () => {
    stubScreen();
    const agents = Promise.withResolvers<AgentSummary[]>();
    await mountCard(agents.promise);
    await tick(2000);
    await act(async () => agents.resolve([agent("catalog-sync", { latestRun: failedRun })]));
    await tick(499);
    expect(screen.queryByRole("region")).toBeNull();
    await tick(1);
    expect(screen.getByRole("region").textContent).toContain("Why did catalog-sync fail? Fix it if you can.");
  });

  it("comes in with general asks at 2,500ms and keeps them when agents arrive later", async () => {
    stubScreen();
    const agents = Promise.withResolvers<AgentSummary[]>();
    await mountCard(agents.promise);
    await tick(2499);
    expect(screen.queryByRole("region")).toBeNull();
    await tick(1);
    const card = screen.getByRole("region");
    expect(card.textContent).toContain("Make an agent that reviews my pull requests.");
    await act(async () => agents.resolve([agent("late-agent", { latestRun: failedRun })]));
    expect(screen.getByRole("region").textContent).toContain("Make an agent that reviews my pull requests.");
    expect(card.textContent).not.toContain("late-agent");
  });

  it("comes in only on a computer-size window, counting only the time spent at that size", async () => {
    const resize = stubScreen({ desktop: false });
    await mountCard();
    await tick(3000);
    expect(screen.queryByRole("region")).toBeNull();
    resize({ desktop: true });
    await tick(2000);
    resize({ desktop: false });
    await tick(1000);
    resize({ desktop: true });
    await tick(2499);
    expect(screen.queryByRole("region")).toBeNull();
    await tick(1);
    expect(screen.getByRole("region")).toBeTruthy();
  });

  it("waits while a modal covers the console", async () => {
    stubScreen();
    await mountCard();
    const shell = screen.getByTestId("shell");
    await act(async () => shell.setAttribute("aria-hidden", "true"));
    await tick(3000);
    expect(screen.queryByRole("region", { hidden: true })?.hasAttribute("inert")).toBe(true);
    await act(async () => shell.removeAttribute("aria-hidden"));
    await tick(2500);
    expect(screen.getByRole("region").hasAttribute("inert")).toBe(false);
  });

  it.each(["ResizeObserver", "matchMedia", "MutationObserver"])("leaves the console alone without %s", async api => {
    stubScreen();
    vi.stubGlobal(api, undefined);
    await mountCard();
    await tick(3000);
    expect(screen.getByRole("main")).toBeTruthy();
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getByRole("main").style.paddingBottom).toBe("");
  });

  it("keeps preferences across teams while naming only the active team's agents", async () => {
    const north = { tenantId: "north", accountId: "maya" };
    const south = { tenantId: "south", accountId: "maya" };
    stubScreen();
    await mountCard([agent("north-agent")], north);
    await tick(2500);
    expect(screen.getByRole("region").textContent).toContain("north-agent");
    rememberTool(nudgeAccount(north), "other");
    cleanup();

    await mountCard([agent("south-agent")], south);
    await tick(2500);
    const region = screen.getByRole("region");
    expect(region.textContent).toContain("south-agent");
    expect(region.textContent).not.toContain("north-agent");
    expect(savedTool(nudgeAccount(south))).toBe("other");
    fireEvent.click(within(region).getByRole("button", { name: "Close" }));
    expect(nudgeEnded(nudgeAccount(north))).toBe(true);
  });

  it("shows the card, ask included, without taking focus", async () => {
    const card = await showCard();
    expect(card.hasAttribute("inert")).toBe(false);
    expect(card.getAttribute("aria-hidden")).toBeNull();
    expect(within(card).getByText("For example: “Why did catalog-sync fail? Fix it if you can.”")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Add camelRun to your tool" })).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps the console's bottom padding and scroll padding in sync through entrance, resize and dismissal", async ({ onTestFinished }) => {
    const resize = stubScreen();
    // jsdom has no scrollingElement. Use body here to catch writes hard-coded to html.
    const scroller = document.body;
    Object.defineProperty(document, "scrollingElement", { configurable: true, value: scroller });
    onTestFinished(() => { Reflect.deleteProperty(document, "scrollingElement"); });
    const observers = new Map<Element, () => void>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(readonly notify: () => void) {}
      observe(target: Element) { observers.set(target, this.notify); }
      unobserve(target: Element) { observers.delete(target); }
      disconnect() {
        for (const [target, notify] of observers) if (notify === this.notify) observers.delete(target);
      }
    });
    const page = await mountConsole();
    const pending = document.querySelector('[data-slot="mcp-nudge"]');
    expect(pending?.hasAttribute("inert")).toBe(true);
    const expectRoom = (room: string) => {
      expect(page.style.paddingBottom).toBe(room);
      expect(scroller.style.scrollPaddingBottom).toBe(room);
      // What a bar stuck to the window's foot rises by.
      expect(page.style.getPropertyValue("--nudge-room")).toBe(room);
    };
    await tick(2499);
    expectRoom("");
    await tick(1);
    const card = screen.getByRole("region", { name: /Ask Claude Code/ });
    expect(card).toBe(pending);
    const room = `${CARD_HEIGHT + 48}px`; // The card plus 24px above and below it.
    expectRoom(room);
    resize({ desktop: false });
    act(() => observers.get(card)?.());
    expectRoom("");
    resize({ desktop: true });
    act(() => observers.get(card)?.());
    expectRoom(room);
    fireEvent.click(within(card).getByRole("button", { name: "Close" }));
    expectRoom(room);
    fireEvent.animationEnd(card);
    expectRoom("");
    expect(observers.has(card)).toBe(false);
  });

  it("keeps the page and account menu usable without reserving room when the card chunk fails", async ({ onTestFinished }) => {
    // React.lazy caches the result, so give this failure its own copy of the shell.
    vi.resetModules();
    const fail = vi.fn(() => { throw new Error("Failed to fetch dynamically imported module"); });
    vi.doMock("../web/components/mcp-nudge", fail);
    onTestFinished(() => {
      vi.doUnmock("../web/components/mcp-nudge");
      vi.resetModules();
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    stubScreen();
    const page = await mountConsole();
    await tick(3000);
    error.mockRestore();
    expect(fail).toHaveBeenCalled();
    expect(document.querySelector('[data-slot="mcp-nudge"]')).toBeNull();
    expect(document.querySelector('[data-slot="mcp-nudge-frame"]')?.textContent).toBe("");
    expect(page.style.paddingBottom).toBe("");
    expect(page.style.getPropertyValue("--nudge-room")).toBe("");
    expect(document.documentElement.style.scrollPaddingBottom).toBe("");
    expect(within(page).getByRole("button", { name: "Actions for Build server" })).toBeTruthy();

    vi.useRealTimers();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Maya/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Add to your coding tool" }));
    expect(await screen.findByRole("dialog", { name: "Add camelRun to your coding tool" })).toBeTruthy();
  });

  it.each([
    ["covered", 960, 600, true],
    ["to the left", 300, 600, false],
    ["above", 960, 300, false],
  ] as const)("scrolls only a covered control on entrance without moving focus (%s)", async (_, x, y, covered) => {
    stubScreen();
    const page = await mountConsole();
    const action = within(page).getByRole("button", { name: "Actions for Build server" });
    const card = document.querySelector<HTMLElement>('[data-slot="mcp-nudge"]')!;
    vi.spyOn(card, "getBoundingClientRect").mockReturnValue(new DOMRect(900, 550, 288, CARD_HEIGHT));
    vi.spyOn(action, "getBoundingClientRect").mockReturnValue(new DOMRect(x, y, 32, 32));
    const scroll = vi.spyOn(action, "scrollIntoView").mockImplementation(() => {
      expect(page.style.paddingBottom).toBe(`${CARD_HEIGHT + 48}px`);
      expect(document.documentElement.style.scrollPaddingBottom).toBe(page.style.paddingBottom);
    });
    act(() => action.focus());
    await tick(2499);
    expect(scroll).not.toHaveBeenCalled();
    await tick(1);
    expect(card.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(action);
    if (covered) expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    else expect(scroll).not.toHaveBeenCalled();
  });

  it.each([false, true])("ends on the page column's right edge, its frame repeating the shell's columns (preview: %s)", async preview => {
    stubScreen();
    const page = await mountConsole({ preview });
    await tick(2500);
    const card = screen.getByRole("region", { name: /Ask Claude Code/ });
    const frame = card.closest<HTMLElement>('[data-slot="mcp-nudge-frame"]')!;
    // Over the page, 24px up from the window's foot, letting clicks through to the page everywhere but the card.
    expect([...frame.classList]).toEqual(expect.arrayContaining(["fixed", "inset-x-0", "bottom-6", "z-40", "pointer-events-none"]));
    expect(card.classList.contains("pointer-events-auto")).toBe(true);
    const [sidebar, gutters] = frame.children;
    const widths = (element: Element) => [...element.classList].filter(name => /(^|:)w-/.test(name));
    const paddings = (element: Element) => [...element.classList].filter(name => /(^|:)px-/.test(name));
    expect(widths(sidebar)).toEqual(widths(document.querySelector("aside")!));
    expect(paddings(gutters)).toEqual(paddings(page));
    expect(card.parentElement!.className).toContain(page.firstElementChild!.className);
    // The preview's sidebar and gutters are narrower up to 1370px; the card follows them there.
    expect(widths(sidebar).includes("lg:max-[1370px]:w-[220px]")).toBe(preview);
    expect(paddings(gutters).includes("lg:max-[1370px]:px-8")).toBe(preview);
  });

  it("sits out the preview's Home, which offers the same beside its tabs, and comes in on the next page", async () => {
    stubScreen();
    const page = await mountConsole({ path: "", preview: true });
    await tick(3000);
    expect(screen.getByText("Ask about this data from Claude Code, Codex or another tool")).toBeTruthy();
    expect(screen.queryByRole("region", { name: /Ask Claude Code/, hidden: true })).toBeNull();
    expect(page.style.paddingBottom).toBe("");
    act(() => navigate("api-keys"));
    await act(async () => vi.dynamicImportSettled());
    await tick(2499);
    expect(screen.queryByRole("region", { name: /Ask Claude Code/ })).toBeNull();
    await tick(1);
    expect(screen.getByRole("region", { name: /Ask Claude Code/ })).toBeTruthy();
    expect(page.style.paddingBottom).toBe(`${CARD_HEIGHT + 48}px`);
    expect(nudgeEnded(account)).toBe(false);
  });

  it("comes back visit after visit until it's closed or used", async () => {
    for (let visit = 1; visit <= 5; visit++) {
      stubScreen();
      await mountCard();
      await tick(2500);
      expect(screen.getByRole("region", { name: /Ask Claude Code/ })).toBeTruthy();
      cleanup();
      vi.useRealTimers();
      sessionStorage.clear(); // A new browser session.
    }
    expect(nudgeEnded(account)).toBe(false);
  });

  it("goes for good on ×, a button with a name and no tooltip", async () => {
    const user = userEvent.setup();
    const card = await showCard();
    const close = within(card).getByRole("button", { name: "Close" });
    expect(close.getAttribute("title")).toBeNull();
    await user.hover(close);
    expect(screen.queryByRole("tooltip")).toBeNull();
    await user.click(close);
    expect(nudgeEnded(account)).toBe(true);
    expect(card.hasAttribute("inert")).toBe(true);
    fireEvent.animationEnd(card);
    expect(card.isConnected).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  it("never grabs focus for a past dismissal", async () => {
    endNudge(account, "dismissed");
    await mountCard();
    expect(document.activeElement).toBe(document.body);
    expect(screen.queryByRole("region", { hidden: true })).toBeNull();
  });

  it("doesn't take focus back from another control during exit", async () => {
    const user = userEvent.setup();
    const region = await showCard();
    await user.click(within(region).getByRole("button", { name: "Close" }));
    const outside = screen.getByRole("button", { name: "Outside" });
    act(() => outside.focus());
    fireEvent.animationEnd(region);
    expect(document.activeElement).toBe(outside);
  });

  it.each([1000, 2500])("honors another tab's dismissal at %ims", async ms => {
    stubScreen();
    await mountCard();
    await tick(ms);
    endNudge(account, "dismissed");
    fireEvent(window, new StorageEvent("storage", { key: `camelrun:mcp-nudge:${account}`, newValue: "dismissed" }));
    await tick(3000);
    expect(screen.queryByRole("region", { hidden: true })).toBeNull();
    expect(screen.getByRole("main").style.paddingBottom).toBe("");
  });

  it("rechecks eligibility at entrance even if the storage event hasn't arrived", async () => {
    stubScreen();
    await mountCard();
    await tick(2499);
    endNudge(account, "dismissed");
    await tick(1);
    expect(screen.queryByRole("region", { hidden: true })).toBeNull();
  });

  it.each(["cancel", "hidden", "reduced", "no event"])("completes the exit with no animationend (%s)", async reason => {
    const change = stubScreen();
    await mountCard();
    await tick(2500);
    const region = screen.getByRole("region");
    fireEvent.click(within(region).getByRole("button", { name: "Close" }));
    expect(region.hasAttribute("inert")).toBe(true);
    if (reason === "hidden") {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      fireEvent(document, new Event("visibilitychange"));
    } else if (reason === "reduced") {
      change({ reduced: true });
    } else if (reason === "cancel") {
      fireEvent(region, new Event("animationcancel"));
    } else {
      await tick(300);
    }
    expect(region.isConnected).toBe(false);
  });

  it("settles a clearing quote and holds it for hover and keyboard focus independently", async () => {
    stubScreen();
    await mountCard();
    await tick(2500);
    const region = screen.getByRole("region");
    const button = within(region).getByRole("button", { name: "Add camelRun to your tool" });
    const quote = region.querySelector("div > p")!.lastElementChild!;
    fireEvent.pointerOver(region);
    fireEvent.pointerOut(region);
    await tick(2600);
    expect(quote.classList.contains("opacity-0")).toBe(true);
    act(() => button.focus());
    expect(quote.classList.contains("opacity-0")).toBe(false);
    expect(quote.textContent).toBe("“Why did catalog-sync fail?\nFix it if you can.”");
    fireEvent.pointerOver(region);
    fireEvent.pointerOut(region);
    await tick(3000);
    expect(quote.classList.contains("opacity-0")).toBe(false);
    fireEvent.pointerOver(region);
    act(() => button.blur());
    await tick(3000);
    expect(quote.classList.contains("opacity-0")).toBe(false);
    fireEvent.pointerOut(region);
    await tick(2600);
    expect(quote.classList.contains("opacity-0")).toBe(true);
  });

  it("shows one still name and the whole first ask under reduced motion", async () => {
    stubScreen({ reduced: true });
    await mountCard();
    await tick(2500);
    const region = screen.getByRole("region");
    const quote = region.querySelector("div > p")!.lastElementChild!;
    expect(quote.textContent).toBe("“Why did catalog-sync fail?\nFix it if you can.”");
    await tick(30_000);
    expect(quote.textContent).toBe("“Why did catalog-sync fail?\nFix it if you can.”");
    expect(region.querySelector("h2")!.textContent).toContain("Claude Code");
    expect(region.querySelector(".nudge-word-in, .nudge-word-out")).toBeNull();
  });

  it("rechecks the full line including the prefix and caret after fonts load", async () => {
    const fonts = Promise.withResolvers<void>();
    Object.defineProperty(document, "fonts", { configurable: true, value: { ready: fonts.promise } });
    const name = "WWW-WORKFLOW-MONITOR-WWW";
    let lineWidth = 180;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      let width = 190;
      if (this.tagName === "SPAN") {
        width = this.textContent === `Run ${name}` ? lineWidth : 100;
        if (this.querySelector(".inline-block")) width += 2.5;
      }
      return new DOMRect(0, 0, width, 20);
    });
    try {
      stubScreen();
      await mountCard([agent(name)]);
      await tick(2500);
      const region = screen.getByRole("region");
      expect(region.textContent).toContain(name);
      lineWidth = 188;
      await act(async () => fonts.resolve());
      expect(region.textContent).not.toContain(name);
      expect(region.textContent).toContain("For example: “Make an agent that reviews my pull requests.”");
      fireEvent.click(within(region).getByRole("button", { name: "Add camelRun to your tool" }));
      await act(async () => vi.dynamicImportSettled());
      expect(within(screen.getByRole("tabpanel")).getByText("Make an agent that reviews my pull requests.")).toBeTruthy();
    } finally {
      Reflect.deleteProperty(document, "fonts");
    }
  });

  it("opens the steps on the name it shows, with its ask as step 3", async () => {
    const user = userEvent.setup();
    const card = await showCard();
    await user.click(within(card).getByRole("button", { name: "Add camelRun to your tool" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add camelRun to your coding tool" }));
    expect(dialog.getByRole("tab", { name: "Claude Code", selected: true })).toBeTruthy();
    expect(within(dialog.getByRole("tabpanel")).getByText("Why did catalog-sync fail? Fix it if you can.")).toBeTruthy();
  });

  it("stays after the steps close with nothing copied, and goes once something was", async () => {
    const user = userEvent.setup();
    const card = await showCard();
    const opener = within(card).getByRole("button", { name: "Add camelRun to your tool" });
    await user.click(opener);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
    expect(card.isConnected).toBe(true);
    expect(card.hasAttribute("inert")).toBe(false);
    await user.click(within(card).getByRole("button", { name: "Add camelRun to your tool" }));
    const dialog = within(screen.getByRole("dialog"));
    await user.click(within(dialog.getByRole("tabpanel")).getByRole("button", { name: "Copy prompt" }));
    await user.click(dialog.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(card.hasAttribute("inert")).toBe(true));
    expect(document.activeElement).toBe(screen.getByRole("main"));
    expect(nudgeEnded(account)).toBe(true);
  });

  it("returns focus to main after Copy and Done even if the opener disappears before the dialog closes", async () => {
    const user = userEvent.setup();
    const card = await showCard();
    const main = screen.getByRole("main");
    // Give main a tabbable child, as on a real page.
    vi.spyOn(within(main).getByRole("button"), "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
    await user.click(within(card).getByRole("button", { name: "Add camelRun to your tool" }));
    const dialog = screen.getByRole("dialog");
    const exit = Promise.withResolvers<Animation>();
    const animation = { finished: exit.promise } as Animation;
    dialog.getAnimations = () => [animation];
    await user.click(within(dialog).getByRole("button", { name: "Copy prompt" }));
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    fireEvent.animationEnd(card);
    expect(card.isConnected).toBe(false);
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => exit.resolve(animation));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(document.activeElement).toBe(main);
  });
});

describe("bars stuck to the window's foot", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });

  it("rise above the corner card while it shows", () => {
    // jsdom rewrites import.meta.url, so find the console folder from this test's own path.
    const consoleDir = join(dirname(expect.getState().testPath!), "..");
    const bars: { file: string; classes: string }[] = [];
    for (const path of walk(join(consoleDir, "web"))) {
      const file = relative(consoleDir, path);
      // Primitives' footers stick inside their own dialog or sheet, above the card; the ops dashboard has no card.
      if (!/\.tsx?$/.test(file) || /^web\/(?:components\/ui|pages\/ops)\//.test(file)) continue;
      for (const [, classes] of readFileSync(path, "utf8").matchAll(/"([^"\n]*)"/g)) {
        const names = classes.split(/\s+/);
        if (names.includes("sticky") && names.includes("bottom-0")) bars.push({ file, classes });
      }
    }
    expect(bars.map(bar => bar.file)).toContain("web/pages/agent/settings.tsx");
    for (const bar of bars) expect(bar.classes, bar.file).toContain("bottom-[var(--nudge-room,0px)]");
  });
});

describe("when the card goes for good", () => {
  it("keeps two people on one team separate in the same browser", () => {
    const tenantId = "ten_shared";
    expect(nudgeAccount({ tenantId })).toBe(tenantId);
    const maya = nudgeAccount({ tenantId, accountId: "maya" });
    const joe = nudgeAccount({ tenantId, accountId: "joe" });
    rememberTool(maya, "codex");
    endNudge(maya, "dismissed");

    expect(nudgeEnded(joe)).toBe(false);
    expect(savedTool(joe)).toBeUndefined();
    expect(savedTool(maya)).toBe("codex");
    expect(nudgeEnded(maya)).toBe(true);
  });

  it("prefers a failed write to stale read-only storage until a write succeeds", () => {
    const id = "read-only";
    rememberTool(id, "codex");
    const writes = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Denied", "SecurityError"); });
    rememberTool(id, "other");
    endNudge(id, "dismissed");
    expect(savedTool(id)).toBe("other");
    expect(nudgeEnded(id)).toBe(true);
    writes.mockRestore();
    rememberTool(id, "claude-code");
    expect(savedTool(id)).toBe("claude-code");
    localStorage.clear();
    expect(savedTool(id)).toBeUndefined();
  });

  it("remembers preferences in memory when storage can't be accessed", () => {
    const id = "blocked";
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new DOMException("Denied", "SecurityError"); });
    rememberTool(id, "codex");
    expect(savedTool(id)).toBe("codex");
    expect(nudgeEnded(id)).toBe(false);
    endNudge(id, "finished");
    expect(nudgeEnded(id)).toBe(true);
  });

  it("ends when closed or finished, per account", () => {
    expect(nudgeEnded(account)).toBe(false);
    endNudge(account, "dismissed");
    expect(nudgeEnded(account)).toBe(true);
    expect(nudgeEnded("ten_other")).toBe(false);
    endNudge("ten_other", "finished");
    expect(nudgeEnded("ten_other")).toBe(true);
  });

  it("never ends on its own, even for someone the sidebar card's three-session rule had retired", () => {
    localStorage.setItem(`camelrun:mcp-nudge-sessions:${account}`, "3");
    for (let session = 1; session <= 10; session++) {
      expect(nudgeEnded(account)).toBe(false);
      sessionStorage.clear();
    }
  });
});

describe("which tab the steps open on", () => {
  function Opener({ from }: { from?: { tool?: McpTool; prompt?: string } }) {
    const connect = useMcpConnect()!;
    return <button type="button" onClick={() => connect.open(from)}>Open</button>;
  }
  async function openFrom(from?: { tool?: McpTool }) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ agents: [] }))));
    const user = userEvent.setup();
    render(<McpConnectProvider account="ten_test"><main id="main" tabIndex={-1}><Opener from={from} /></main></McpConnectProvider>);
    await user.click(screen.getByRole("button", { name: "Open" }));
    return within(await screen.findByRole("dialog"));
  }
  const selected = (dialog: ReturnType<typeof within>) => dialog.getByRole("tab", { selected: true }).textContent;

  it("opens on the name the card was showing, Antigravity on Another tool", async () => {
    expect(selected(await openFrom({ tool: "codex" }))).toBe("Codex");
    cleanup();
    expect(selected(await openFrom({ tool: "other" }))).toBe("Another tool");
    cleanup();
    expect(selected(await openFrom())).toBe("Claude Code");
  });

  it("opens on the tab picked last time, whatever the card showed", async () => {
    expect(savedTool(account)).toBeUndefined();
    rememberTool(account, "other");
    expect(savedTool(account)).toBe("other");
    expect(selected(await openFrom({ tool: "codex" }))).toBe("Another tool");
  });

  it("leaves the copy button and card alone if the clipboard rejects", async () => {
    const user = userEvent.setup();
    const dialog = await openFrom();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Denied"));
    const panel = within(dialog.getByRole("tabpanel"));
    await user.click(panel.getByRole("button", { name: "Copy prompt" }));
    expect(panel.queryByRole("button", { name: "Copied" })).toBeNull();
    expect(panel.getByRole("button", { name: "Copy prompt" })).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Done" }));
    expect(nudgeEnded(account)).toBe(false);
  });

  it("waits for a pending clipboard write even if Done comes first", async () => {
    const user = userEvent.setup();
    const dialog = await openFrom();
    const write = Promise.withResolvers<void>();
    vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(write.promise);
    await user.click(within(dialog.getByRole("tabpanel")).getByRole("button", { name: "Copy prompt" }));
    await user.click(dialog.getByRole("button", { name: "Done" }));
    expect(nudgeEnded(account)).toBe(false);
    await act(async () => write.resolve());
    expect(nudgeEnded(account)).toBe(true);
  });

  it("finishes the card for good once something is copied and the dialog closed, not before", async () => {
    const user = userEvent.setup();
    const dialog = await openFrom();
    await user.click(dialog.getByRole("button", { name: "Done" }));
    expect(nudgeEnded(account)).toBe(false);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const again = within(screen.getByRole("dialog"));
    await user.click(within(again.getByRole("tabpanel")).getByRole("button", { name: "Copy prompt" }));
    await user.click(again.getByRole("button", { name: "Done" }));
    expect(nudgeEnded(account)).toBe(true);
    // Copying from anywhere else leaves that opener in place.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open" }));
  });
});

describe("the account menu's way back to the steps", () => {
  const me = { tenantId: "ten_test", tenant: "northwind", name: "Maya Okafor", email: "maya@example.com" } as Me;

  it("opens the same steps any time, even after the card has gone", async () => {
    endNudge(account, "dismissed");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ agents: [] }))));
    const user = userEvent.setup();
    render(<McpConnectProvider account="ten_test"><AccountMenu me={me} /></McpConnectProvider>);
    await user.click(screen.getByRole("button", { name: /Maya Okafor/ }));
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Add to your coding tool" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add camelRun to your coding tool" }));
    expect(dialog.getByRole("tab", { name: "Claude Code", selected: true })).toBeTruthy();
    // With no agents of its own to name, the account gets a general ask.
    expect(within(dialog.getByRole("tabpanel")).getByText("Make an agent that reviews my pull requests.")).toBeTruthy();
  });

  it("isn't offered where nothing can open the steps", async () => {
    const user = userEvent.setup();
    render(<AccountMenu me={me} />);
    await user.click(screen.getByRole("button", { name: /Maya Okafor/ }));
    expect(within(await screen.findByRole("menu")).queryByRole("menuitem", { name: "Add to your coding tool" })).toBeNull();
  });
});

describe("the steps to connect", () => {
  function Harness({ onCopy, onClose }: { onCopy: () => void; onClose: () => void }) {
    const [tool, setTool] = useState<McpTool>("claude-code");
    return (
      <McpConnectDialog
        account={account}
        open
        onOpenChange={open => { if (!open) onClose(); }}
        tool={tool}
        onToolChange={setTool}
        prompt="Why did catalog-sync fail? Fix it if you can."
        onCopy={onCopy}
      />
    );
  }

  /** A command or URL's code box, which may wrap its pieces onto several lines. */
  const codeOf = (panel: ReturnType<typeof within>, value: string) =>
    panel.getByText((_: string, element: Element | null) => element?.tagName === "CODE" && element.textContent === value);

  it("adds camelRun to Claude Code for every folder, not just the one the command runs in", () => {
    expect(claudeCodeCommand("https://run.camelai.com/mcp")).toBe("claude mcp add --scope user --transport http camelrun https://run.camelai.com/mcp");
  });

  it("gives each tool one thing to copy, the sign-in and the same first ask", async () => {
    const user = userEvent.setup();
    const onCopy = vi.fn();
    const onClose = vi.fn();
    render(<Harness onCopy={onCopy} onClose={onClose} />);
    const dialog = within(screen.getByRole("dialog", { name: "Add camelRun to your coding tool" }));
    const url = `${location.origin}/mcp`;
    const tabs = within(dialog.getByRole("tablist", { name: "Your coding tool" }));
    expect(tabs.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["Claude Code", "Codex", "Another tool"]);
    // Every tab stays laid out, the others hidden from reading and reach, so the dialog keeps one height.
    expect(dialog.getAllByRole("tabpanel", { hidden: true })).toHaveLength(3);

    for (const [tab, value, label, first, signIn] of [
      ["Claude Code", `claude mcp add --scope user --transport http camelrun ${url}`, "Copy command", "In your terminal, run:", "In Claude Code, run /mcp, choose camelrun and sign in."],
      ["Codex", `codex mcp add camelrun --url ${url}`, "Copy command", "In your terminal, run:", "Then run this to sign in:"],
      ["Another tool", url, "Copy URL", "In Antigravity or another tool, add a remote MCP server with this URL:", "Sign in when your tool asks."],
    ]) {
      await user.click(tabs.getByRole("tab", { name: tab }));
      const panel = within(dialog.getByRole("tabpanel"));
      const code = codeOf(panel, value);
      expect(panel.getByText((_, element) => element?.tagName === "P" && element.textContent === first)).toBeTruthy();
      expect(panel.getByText((_, element) => element?.tagName === "P" && element.textContent === signIn)).toBeTruthy();
      await user.click(within(code.parentElement!).getByRole("button", { name: label }));
      expect(await navigator.clipboard.readText()).toBe(value);
      expect(within(code.parentElement!).getByRole("button", { name: "Copied" })).toBeTruthy();
      if (tab === "Codex") {
        const login = within(codeOf(panel, "codex mcp login camelrun").parentElement!);
        await user.click(login.getByRole("button", { name: label }));
        expect(await navigator.clipboard.readText()).toBe("codex mcp login camelrun");
      }
      expect(panel.getByText("Why did catalog-sync fail? Fix it if you can.")).toBeTruthy();
    }
    // The tool picked is the one it opens on next time.
    expect(savedTool(account)).toBe("other");

    await user.click(within(dialog.getByRole("tabpanel")).getByRole("button", { name: "Copy prompt" }));
    expect(await navigator.clipboard.readText()).toBe("Why did catalog-sync fail? Fix it if you can.");
    expect(onCopy).toHaveBeenCalledTimes(5);

    await act(async () => {
      await user.click(dialog.getByRole("button", { name: "Done" }));
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
