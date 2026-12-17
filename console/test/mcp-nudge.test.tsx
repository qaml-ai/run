import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "../web/components/account-menu";
import { McpConnectDialog, McpConnectProvider, useMcpConnect } from "../web/components/mcp-connect";
import { McpNudge } from "../web/components/mcp-nudge";
import { setAgentIndexAccount } from "../web/lib/agent-index";
import type { AgentSummary, Me } from "../web/lib/api";
import {
  ASK_TOOLS, askPrompts, askText, claudeCodeCommand, countNudgeOpened, countNudgeSeen, endNudge, NUDGE_ROOM,
  NUDGE_SESSIONS, nudgeAccount, nudgeEnded, nudgeForm, rememberTool, savedTool, type McpTool,
} from "../web/lib/mcp-nudge";

// The sidebar's nudge to use camelRun from a coding tool: what it offers to ask, where it fits, when it goes for good,
// the dialog's steps and the account menu's way back to them. There is no connection check: nothing here reads
// anything but the agent list.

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

describe("where the card fits", () => {
  const card = { short: 66, whole: 120 };
  const room = NUDGE_ROOM.above + NUDGE_ROOM.below;

  it("is whole where the sidebar has room, its name and link alone where it's short, and gone below that", () => {
    expect(nudgeForm(card.whole + room, card)).toBe("full");
    expect(nudgeForm(card.whole + room - 1, card)).toBe("compact");
    expect(nudgeForm(card.short + room, card)).toBe("compact");
    expect(nudgeForm(card.short + room - 1, card)).toBe("hidden");
  });

  function stubLayout(slotHeight: number) {
    let measure: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(element: HTMLElement) {
        if (element.dataset.testid === "slot") measure = () => this.callback([], this);
      }
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "slot" ? slotHeight : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.slot === "mcp-nudge") return this.dataset.form === "full" ? card.whole : card.short;
      return this.parentElement?.dataset.slot === "mcp-nudge" && this.tagName === "DIV" ? card.whole - card.short : 0;
    });
    return (height: number) => {
      slotHeight = height;
      act(measure);
    };
  }

  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const impressions = () => localStorage.getItem(`camelrun:mcp-nudge-sessions:${account}`);

  async function mountCard(
    agents = [agent("catalog-sync", { latestRun: failedRun })],
    me: Pick<Me, "tenantId" | "accountId"> = { tenantId: account },
  ) {
    const person = nudgeAccount(me);
    setAgentIndexAccount(me.tenantId);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ agents }))));
    render(
      <McpConnectProvider account={person}>
        <button>Outside</button>
        <div data-testid="slot">
          <McpNudge account={person} eligible />
        </div>
        <main id="main" tabIndex={-1} />
      </McpConnectProvider>,
    );
    await tick(0);
  }

  async function showCard(slotHeight: number) {
    stubLayout(slotHeight);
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

  it("waits for 2,500ms with room in a visible tab, then counts just once", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const resize = stubLayout(200);
    await mountCard();
    await tick(3000);
    expect(screen.queryByRole("region")).toBeNull();
    expect(impressions()).toBeNull();
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await tick(2499);
    resize(60);
    await tick(3000);
    expect(impressions()).toBeNull();
    resize(200);
    await tick(2499);
    expect(screen.queryByRole("region")).toBeNull();
    expect(impressions()).toBeNull();
    await tick(1);
    expect(screen.getByRole("region", { name: /Ask Claude Code/ })).toBeTruthy();
    expect(impressions()).toBe("1");
    resize(60);
    resize(200);
    expect(impressions()).toBe("1");
  });

  it("waits while a modal covers the sidebar", async () => {
    stubLayout(200);
    await mountCard();
    const slot = screen.getByTestId("slot");
    await act(async () => slot.setAttribute("aria-hidden", "true"));
    await tick(3000);
    expect(impressions()).toBeNull();
    await act(async () => slot.removeAttribute("aria-hidden"));
    await tick(2500);
    expect(impressions()).toBe("1");
  });

  it("stays on the same side of each threshold when the quote enters and leaves the flow", async () => {
    const resize = stubLayout(200);
    await mountCard();
    await tick(2500);
    const region = screen.getByRole("region");
    for (const [height, form] of [
      [card.whole + room - 1, "compact"], [card.short + room, "compact"], [card.short + room - 1, "hidden"],
      [card.short + room, "compact"], [card.whole + room, "full"],
    ] as const) {
      resize(height);
      expect(region.dataset.form).toBe(form);
      resize(height); // The card's own height changed, so its observer fires again.
      expect(region.dataset.form).toBe(form);
    }
  });

  it.each(["ResizeObserver", "matchMedia", "MutationObserver"])("leaves the console alone without %s", async api => {
    stubLayout(200);
    vi.stubGlobal(api, undefined);
    await mountCard();
    await tick(3000);
    expect(screen.getByRole("main")).toBeTruthy();
    expect(screen.queryByRole("region")).toBeNull();
    expect(impressions()).toBeNull();
  });

  it("keeps preferences and the session across teams while naming only the active team's agents", async () => {
    const north = { tenantId: "north", accountId: "maya" };
    const south = { tenantId: "south", accountId: "maya" };
    stubLayout(200);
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
    expect(localStorage.getItem("camelrun:mcp-nudge-sessions:maya")).toBe("1");
    expect(savedTool(nudgeAccount(south))).toBe("other");
    fireEvent.click(within(region).getByRole("button", { name: "Close" }));
    expect(nudgeEnded(nudgeAccount(north))).toBe(true);
  });

  it("shows the whole card, ask included, where there's room", async () => {
    const card = await showCard(200);
    expect(card.dataset.form).toBe("full");
    expect(card.hasAttribute("inert")).toBe(false);
    expect(within(card).getByText("For example: “Why did catalog-sync fail? Fix it if you can.”")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Add camelRun to your tool" })).toBeTruthy();
  });

  it("drops the ask on a short window, keeping the name, the link and ×", async () => {
    const card = await showCard(100);
    expect(card.dataset.form).toBe("compact");
    expect(card.hasAttribute("inert")).toBe(false);
    expect(within(card).getByRole("button", { name: "Add camelRun to your tool" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("goes for good on ×", async () => {
    const user = userEvent.setup();
    const card = await showCard(200);
    await user.click(within(card).getByRole("button", { name: "Close" }));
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
    const region = await showCard(200);
    await user.click(within(region).getByRole("button", { name: "Close" }));
    const outside = screen.getByRole("button", { name: "Outside" });
    act(() => outside.focus());
    fireEvent.animationEnd(region);
    expect(document.activeElement).toBe(outside);
  });

  it.each([1000, 2500])("honors another tab's dismissal at %ims", async ms => {
    stubLayout(200);
    await mountCard();
    await tick(ms);
    endNudge(account, "dismissed");
    fireEvent(window, new StorageEvent("storage", { key: `camelrun:mcp-nudge:${account}`, newValue: "dismissed" }));
    await tick(3000);
    expect(screen.queryByRole("region", { hidden: true })).toBeNull();
    expect(impressions()).toBe(ms === 2500 ? "1" : null);
  });

  it("rechecks eligibility at entrance even if the storage event hasn't arrived", async () => {
    stubLayout(200);
    await mountCard();
    await tick(2499);
    endNudge(account, "dismissed");
    await tick(1);
    expect(screen.queryByRole("region", { hidden: true })).toBeNull();
    expect(impressions()).toBeNull();
  });

  it.each(["cancel", "hidden", "reduced", "no event"])("completes the exit with no animationend (%s)", async reason => {
    const motion = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", () => motion);
    stubLayout(200);
    await mountCard();
    await tick(2500);
    const region = screen.getByRole("region");
    fireEvent.click(within(region).getByRole("button", { name: "Close" }));
    expect(region.hasAttribute("inert")).toBe(true);
    if (reason === "hidden") {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      fireEvent(document, new Event("visibilitychange"));
    } else if (reason === "reduced") {
      motion.matches = true;
      act(() => { motion.dispatchEvent(new Event("change")); });
    } else if (reason === "cancel") {
      fireEvent(region, new Event("animationcancel"));
    } else {
      await tick(300);
    }
    expect(region.isConnected).toBe(false);
  });

  it("settles a clearing quote and holds it for hover and keyboard focus independently", async () => {
    stubLayout(200);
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

  it("advances the compact name in one timer without typing into the sizing quote", async () => {
    stubLayout(100);
    await mountCard();
    await tick(2500);
    const region = screen.getByRole("region");
    const quote = region.querySelector("div > p")!;
    const original = quote.innerHTML;
    await tick(0);
    expect(vi.getTimerCount()).toBe(1);
    await act(() => vi.advanceTimersToNextTimerAsync());
    expect(within(region).getByText("Codex")).toBeTruthy();
    expect(quote.innerHTML).toBe(original);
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
      stubLayout(200);
      await mountCard([agent(name)]);
      await tick(2500);
      const region = screen.getByRole("region");
      expect(region.textContent).toContain(name);
      lineWidth = 188;
      await act(async () => fonts.resolve());
      expect(region.textContent).not.toContain(name);
      expect(region.textContent).toContain("For example: “Make an agent that reviews my pull requests.”");
      fireEvent.click(within(region).getByRole("button", { name: "Add camelRun to your tool" }));
      expect(within(screen.getByRole("tabpanel")).getByText("Make an agent that reviews my pull requests.")).toBeTruthy();
    } finally {
      Reflect.deleteProperty(document, "fonts");
    }
  });

  it("stays out of the way where even that doesn't fit", async () => {
    const card = await showCard(60);
    expect(card.dataset.form).toBe("hidden");
    expect(card.hasAttribute("inert")).toBe(true);
  });

  it("opens the steps on the name it shows, with its ask as step 3", async () => {
    const user = userEvent.setup();
    const card = await showCard(200);
    await user.click(within(card).getByRole("button", { name: "Add camelRun to your tool" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add camelRun to your coding tool" }));
    expect(dialog.getByRole("tab", { name: "Claude Code", selected: true })).toBeTruthy();
    expect(within(dialog.getByRole("tabpanel")).getByText("Why did catalog-sync fail? Fix it if you can.")).toBeTruthy();
  });
});

describe("when the card goes for good", () => {
  it("keeps two people on one team separate in the same browser", () => {
    const tenantId = "ten_shared";
    expect(nudgeAccount({ tenantId })).toBe(tenantId);
    const maya = nudgeAccount({ tenantId, accountId: "maya" });
    const joe = nudgeAccount({ tenantId, accountId: "joe" });
    rememberTool(maya, "codex");
    countNudgeSeen(maya);
    endNudge(maya, "dismissed");

    expect(nudgeEnded(joe)).toBe(false);
    expect(savedTool(joe)).toBeUndefined();
    countNudgeSeen(joe);
    countNudgeOpened(joe);
    expect(localStorage.getItem("camelrun:mcp-nudge-sessions:maya")).toBe("1");
    expect(localStorage.getItem("camelrun:mcp-nudge-sessions:joe")).toBe("0");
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

  it("counts only once when session storage is full but readable", () => {
    const id = "full";
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (this === sessionStorage) throw new DOMException("Full", "QuotaExceededError");
      write.call(this, key, value);
    });
    for (let i = 0; i < 4; i++) countNudgeSeen(id);
    expect(localStorage.getItem("camelrun:mcp-nudge-sessions:full")).toBe("1");
    countNudgeOpened(id);
    expect(localStorage.getItem("camelrun:mcp-nudge-sessions:full")).toBe("0");
  });

  it("remembers preferences in memory when neither store can be accessed", () => {
    const id = "blocked";
    const denied = () => { throw new DOMException("Denied", "SecurityError"); };
    vi.spyOn(window, "localStorage", "get").mockImplementation(denied);
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(denied);
    rememberTool(id, "codex");
    expect(savedTool(id)).toBe("codex");
    for (let i = 0; i < 4; i++) countNudgeSeen(id);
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

  it(`ends after ${NUDGE_SESSIONS} sessions in which it was seen and never opened`, () => {
    for (let session = 1; session <= NUDGE_SESSIONS; session++) {
      expect(nudgeEnded(account)).toBe(false);
      countNudgeSeen(account);
      countNudgeSeen(account); // Seen again in the same session: still one.
      expect(nudgeEnded(account)).toBe(false); // The current visit can still open it.
      sessionStorage.clear(); // A new browser session.
    }
    expect(nudgeEnded(account)).toBe(true);
  });

  it("doesn't count a session in which it was opened", () => {
    for (let session = 1; session <= NUDGE_SESSIONS + 2; session++) {
      countNudgeSeen(account);
      if (session % 2) countNudgeOpened(account);
      sessionStorage.clear();
    }
    expect(nudgeEnded(account)).toBe(false);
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
    render(<McpConnectProvider account="ten_test"><Opener from={from} /></McpConnectProvider>);
    await user.click(screen.getByRole("button", { name: "Open" }));
    return within(screen.getByRole("dialog"));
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
