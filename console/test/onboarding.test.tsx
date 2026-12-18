import "./use-old-console";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSummary, ApiToken, Billing, RunRecord, UsageResponse } from "../web/lib/api";
import { flushOnboardingEvents, resetOnboardingEventsForTest } from "../web/lib/onboarding-events";
import {
  codeAgent,
  codeSteps,
  complete,
  established,
  finishSetup,
  homePage,
  resetSetupMemory,
  setSetupAccount,
  setupClosed,
  setupLiveHere,
  setupSkipped,
  skipSetup,
  useOnboarding,
  usePoll,
} from "../web/lib/onboarding";
import { utcDay } from "../web/lib/usage";
import { GetStartedPage } from "../web/pages/start";
import { BillingContext } from "../web/lib/billing-context";
import { CallFromCode, lastExchange, PLAYGROUND_INSTRUCTIONS, resolvePlayground, snippets } from "../web/pages/start-code";

const NOW = Date.parse("2026-11-21T12:00:00Z");
const HOUR = 60 * 60 * 1000;

function agent(key: string, createdAt = NOW - 10_000, updatedAt = createdAt): AgentSummary {
  return {
    id: `agt_${key}`,
    key,
    model: "azure/gpt-6.2-sol",
    repoId: null,
    branch: "refs/heads/main",
    definition: null,
    createdAt,
    updatedAt,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  history.replaceState(null, "", "/console/");
  localStorage.clear();
  sessionStorage.clear();
  resetSetupMemory();
});

afterEach(() => {
  cleanup();
  resetOnboardingEventsForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Install after any API stub so these tests exercise the real batching and wire format. */
function captureOnboarding() {
  resetOnboardingEventsForTest(true);
  const request = globalThis.fetch;
  const events: { type: string; target: string; option?: string; progress: number; value?: number }[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path !== "/console/v2/onboarding/events") return request(path, init);
    const batch = JSON.parse(String(init?.body));
    events.push(...batch.events);
    return Response.json({ recorded: batch.events.length }, { status: 202 });
  });
  return {
    events,
    actions: (name: string) => {
      flushOnboardingEvents();
      return events.filter(event => event.type === "action" && event.target === name).map(event => event.option);
    },
  };
}

describe("onboarding and the home rule", () => {
  it("routes home to Get started until setup is done or skipped", () => {
    expect(homePage("?start=code", { closed: true, loaded: true, complete: true })).toBe("start");
    expect(homePage("", { closed: false, loaded: false, complete: false })).toBeUndefined();
    expect(homePage("", { closed: false, loaded: true, complete: false })).toBe("start");
    expect(homePage("", { closed: false, loaded: true, complete: true })).toBe("overview");
    expect(homePage("", { closed: true, loaded: false, complete: false })).toBe("overview");
    expect(homePage("", { closed: false, loaded: false, complete: false, failed: true })).toBe("overview");
  });

  it("routes an established account to Overview unless Get started was requested", () => {
    const setup = { closed: false, loaded: true, complete: false, established: true };
    expect(homePage("", setup)).toBe("overview");
    expect(homePage("?start=code", setup)).toBe("start");
  });

  it("excludes image:resvg rows from onboarding ran-an-agent steps", () => {
    const agents = [
      { id: "agt_1", key: "research-bot", model: "azure/gpt-6.2-sol", repoId: null, branch: "refs/heads/main", definition: null, running: false, createdAt: NOW - 10000, updatedAt: NOW - 1000 },
    ];
    const imageOnly = codeSteps({
      agents,
      tokens: [],
      usage: {
        days: [
          { day: utcDay(NOW, 0), model: "image:resvg", kind: "image", cost: 0, platformCost: 0, responses: 10, input: 0, output: 0 },
        ],
      },
    });
    expect(imageOnly.find(step => step.id === "try")?.done).toBe(false);
    expect(imageOnly.find(step => step.id === "code")?.done).toBe(false);

    const withTurn = codeSteps({
      agents,
      tokens: [],
      usage: {
        days: [
          { day: utcDay(NOW, 0), model: "image:resvg", kind: "image", cost: 0, platformCost: 0, responses: 10, input: 0, output: 0 },
          { day: utcDay(NOW, 0), model: "azure/gpt-6.2-sol", kind: "turn", cost: 0.01, platformCost: 0.01, responses: 1, input: 10, output: 5 },
        ],
      },
    });
    expect(withTurn.find(step => step.id === "try")?.done).toBe(true);
    expect(withTurn.find(step => step.id === "code")?.done).toBe(true);
  });

  it("labels the three steps short enough for the sidebar card", () => {
    expect(codeSteps({}).map(step => step.label)).toEqual([
      "Talk to an agent",
      "Create an API key",
      "Call it from code",
    ]);
  });

  it("requires activity on a non-playground agent for the code step", () => {
    const playground = agent("playground", NOW - 10_000, NOW);
    const unused = agent("my-first-agent");
    const usage: UsageResponse = {
      days: [
        { day: utcDay(NOW, 0), model: playground.model, kind: "turn", cost: 0.01, platformCost: 0.01, responses: 1, input: 10, output: 5 },
      ],
    };
    const playgroundOnly = codeSteps({ agents: [playground], usage });
    expect(playgroundOnly.find(step => step.id === "try")?.done).toBe(true);
    expect(playgroundOnly.find(step => step.id === "code")?.done).toBe(false);

    const codeDone = (other: AgentSummary) =>
      codeSteps({ agents: [playground, other], usage }).find(step => step.id === "code")?.done;
    expect(codeDone(unused)).toBe(false);
    expect(codeDone({ ...unused, updatedAt: NOW })).toBe(true);
    expect(codeDone({ ...unused, running: true })).toBe(true);
  });

  it("completes the key and code steps after an MCP agent runs with zero user API keys", () => {
    const mcpAgent = agent("mcp-agent", NOW - 10_000, NOW);
    const usage: UsageResponse = {
      days: [{ day: utcDay(NOW, 0), model: mcpAgent.model, kind: "turn", cost: 0.01, platformCost: 0.01, responses: 1, input: 10, output: 5 }],
    };
    const steps = codeSteps({ agents: [mcpAgent], tokens: [], usage });
    expect(steps.find(step => step.id === "key")?.done).toBe(true);
    expect(steps.find(step => step.id === "code")?.done).toBe(true);
    expect(complete(steps)).toBe(true);
  });

  it("credits the snippet's agent after it has run and otherwise credits the latest used agent", () => {
    const playground = agent("playground", NOW - 10_000, NOW);
    const unused = agent("my-first-agent", NOW - 100);
    const latest = agent("support-bot", NOW - 10_000, NOW - 1_000);
    const earlier = agent("research-bot", NOW - 5_000, NOW - 2_000);
    const first = agent("my-first-agent", NOW - 10_000, NOW - 3_000);

    expect(codeAgent([latest, earlier, playground, first])).toBe(first);
    expect(codeAgent([earlier, latest, playground, unused])).toBe(latest);
    expect(codeAgent([latest, earlier, playground, unused])).toBe(latest);
    expect(codeAgent([playground, unused])).toBeUndefined();
    expect(codeAgent([])).toBeUndefined();
    expect(codeAgent()).toBeUndefined();
  });

  it("recognizes an account with its own agent older than a day", () => {
    expect(established([agent("playground", NOW - 25 * HOUR)])).toBe(false);
    expect(established([agent("support-bot", NOW - 23 * HOUR)])).toBe(false);
    expect(established([agent("support-bot", NOW - 24 * HOUR)])).toBe(false);
    expect(established([agent("support-bot", NOW - 25 * HOUR)])).toBe(true);
  });

  it("remembers Skip setup per account, and survives blocked storage", () => {
    setSetupAccount("tnt_a");
    expect(setupSkipped()).toBe(false);
    expect(setupClosed()).toBe(false);

    const onSetup = vi.fn();
    window.addEventListener("camelrun:setup", onSetup);
    try {
      skipSetup();
      expect(onSetup).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("camelrun:setup", onSetup);
    }
    expect(setupSkipped()).toBe(true);
    expect(setupClosed()).toBe(true);
    expect(localStorage.getItem("camelrun:setup:tnt_a")).toBe("skipped");

    setSetupAccount("tnt_b");
    expect(setupSkipped()).toBe(false);
    finishSetup();
    expect(setupClosed()).toBe(true);
    expect(setupSkipped()).toBe(false);
    expect(localStorage.getItem("camelrun:setup:tnt_b")).toBe("done");

    setSetupAccount("tnt_a");
    finishSetup();
    expect(localStorage.getItem("camelrun:setup:tnt_a")).toBe("skipped");

    setSetupAccount("tnt_c");
    resetSetupMemory();
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    try {
      expect(() => skipSetup()).not.toThrow();
      expect(setupSkipped()).toBe(true);
    } finally {
      setItem.mockRestore();
      getItem.mockRestore();
    }
  });
});

describe("useOnboarding", () => {
  it.each([
    { name: "an established account", agents: [agent("support-bot", NOW - 48 * HOUR)], old: true, stored: "done" },
    { name: "a new account", agents: [], old: false, stored: null },
  ])("loads and remembers setup for $name", async ({ agents, old, stored }) => {
    setSetupAccount("tnt_x");
    const responses: Record<string, unknown> = {
      "/console/v2/tokens": { tokens: [] },
      "/console/v2/agents": { agents },
      "/console/v2/usage?days=90": { days: [] },
    };
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (!Object.hasOwn(responses, path)) throw new Error(`Unexpected request: ${path}`);
      return new Response(JSON.stringify(responses[path]), { headers: { "Content-Type": "application/json" } });
    }));

    const { result } = renderHook(() => useOnboarding());

    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
      expect(result.current.established).toBe(old);
      expect(localStorage.getItem("camelrun:setup:tnt_x")).toBe(stored);
    });
  });
});

describe("useOnboarding: the code step finishing in this session", () => {
  const ranAgent = agent("my-first-agent", NOW - 10_000, NOW);
  const turn = { day: utcDay(NOW, 0), model: ranAgent.model, kind: "turn", cost: 0.01, platformCost: 0.01, responses: 1, input: 1, output: 1 };

  function stubSetup(state: { agents: AgentSummary[]; usage: UsageResponse }, tokens = [{ id: "tok_1", name: "Quickstart" }]) {
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      const body = path === "/console/v2/tokens" ? { tokens }
        : path === "/console/v2/agents" ? { agents: state.agents }
        : path === "/console/v2/usage?days=90" ? state.usage
        : undefined;
      if (!body) throw new Error(`Unexpected request: ${path}`);
      return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    }));
  }

  it.each([
    { account: "new", agents: [], completions: [["step_done", "key", 1]] },
    { account: "established", agents: [agent("old", NOW - 48 * HOUR)], completions: [] },
  ])("queues progress before the first view for a $account account and keeps it on leave", async ({ agents, completions }) => {
    setSetupAccount("tnt_shell");
    history.replaceState(null, "", "/console/start");
    stubSetup({ agents, usage: { days: [] } });
    const { events } = captureOnboarding();
    function Shell() {
      const onboarding = useOnboarding();
      return <GetStartedPage onboarding={onboarding} />;
    }
    render(<StrictMode><Shell /></StrictMode>);
    await screen.findByRole("textbox", { name: "Message" });
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(events.map(e => [e.type, e.target, e.progress])).toEqual([
      ...completions, ["view", "get_started", 1], ["step_open", "try", 1],
    ]);
    window.dispatchEvent(new Event("pagehide"));
    expect(events.at(-1)).toMatchObject({ target: "leave", option: "close", progress: 1 });
  });

  it("only remembers a completed step once it can be queued", async () => {
    setSetupAccount("tnt_retry");
    stubSetup({ agents: [], usage: { days: [] } });
    const { events } = captureOnboarding();
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(() => { throw new Error("unavailable"); });
    const hook = renderHook(() => useOnboarding());
    try {
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      expect(localStorage.getItem("camelrun:setup-reported:tnt_retry")).toBeNull();
    } finally {
      random.mockRestore();
    }
    await act(() => hook.result.current.reload());
    flushOnboardingEvents();
    expect(events.map(e => e.target)).toEqual(["key"]);
    expect(localStorage.getItem("camelrun:setup-reported:tnt_retry")).toBe("key");
  });

  it("reports steps on load and live once per browser and account, even off the setup page", async () => {
    setSetupAccount("tnt_one");
    const state = { agents: [agent("playground")], usage: { days: [turn] } };
    stubSetup(state, []);
    const { events } = captureOnboarding();
    const first = renderHook(() => useOnboarding());
    await waitFor(() => expect(first.result.current.loaded).toBe(true));
    state.agents.push(ranAgent);
    await act(() => first.result.current.reload());
    await act(() => first.result.current.reload());
    first.unmount();
    resetSetupMemory();
    const second = renderHook(() => useOnboarding());
    await waitFor(() => expect(second.result.current.loaded).toBe(true));
    second.unmount();
    flushOnboardingEvents();
    expect(events.map(e => [e.type, e.target, e.option, e.progress])).toEqual([
      ["step_done", "try", "load", 1], ["step_done", "key", "live", 3], ["step_done", "code", "live", 3],
    ]);
    expect(localStorage.getItem("camelrun:setup-reported:tnt_one")).toContain("code");
    setSetupAccount("tnt_two");
    const third = renderHook(() => useOnboarding());
    await waitFor(() => expect(third.result.current.loaded).toBe(true));
    flushOnboardingEvents();
    expect(events.slice(3).map(e => [e.target, e.option])).toEqual([["try", "load"], ["key", "load"], ["code", "load"]]);
  });

  it("remembers reports in memory when storage is blocked", async () => {
    setSetupAccount("tnt_blocked");
    stubSetup({ agents: [], usage: { days: [] } });
    const { events } = captureOnboarding();
    const storage = vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new Error("blocked"); });
    try {
      for (let i = 0; i < 2; i++) {
        const hook = renderHook(() => useOnboarding());
        await waitFor(() => expect(hook.result.current.loaded).toBe(true));
        hook.unmount();
      }
      flushOnboardingEvents();
      expect(events.map(e => e.target)).toEqual(["key"]);
    } finally {
      storage.mockRestore();
    }
  });

  it("skips reporting for established accounts and disabled setup", async () => {
    setSetupAccount("tnt_established");
    stubSetup({ agents: [agent("old", NOW - 48 * HOUR, NOW)], usage: { days: [turn] } });
    const { events } = captureOnboarding();
    const hook = renderHook(({ enabled }) => useOnboarding(undefined, enabled), { initialProps: { enabled: false } });
    expect(hook.result.current.loaded).toBe(false);
    hook.rerender({ enabled: true });
    await waitFor(() => expect(hook.result.current.established).toBe(true));
    flushOnboardingEvents();
    expect(events).toEqual([]);
    expect(localStorage.getItem("camelrun:setup-reported:tnt_established")).toBeNull();
  });

  it("goes live when an MCP run finishes setup without a key, and remembers it for the browser session", async () => {
    setSetupAccount("tnt_live");
    const state = { agents: [agent("playground", NOW - 10_000, NOW)], usage: { days: [turn] } as UsageResponse };
    stubSetup(state, []);
    const { result } = renderHook(() => useOnboarding());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.live).toBe(false);
    expect(result.current.complete).toBe(false);

    state.agents = [...state.agents, agent("mcp-agent", NOW - 10_000, NOW)];
    await result.current.reload();
    await waitFor(() => expect(result.current.live).toBe(true));
    expect(result.current.complete).toBe(true);
    expect(sessionStorage.getItem("camelrun:setup-live:tnt_live")).toBe("1");
    expect(setupLiveHere()).toBe(true);
  });

  it("is not live when the steps were already done on load, unless this session saw it", async () => {
    setSetupAccount("tnt_done");
    stubSetup({ agents: [agent("playground", NOW - 10_000, NOW), ranAgent], usage: { days: [turn] } as UsageResponse });
    const first = renderHook(() => useOnboarding());
    await waitFor(() => expect(first.result.current.complete).toBe(true));
    expect(first.result.current.live).toBe(false);
    first.unmount();

    sessionStorage.setItem("camelrun:setup-live:tnt_done", "1");
    const again = renderHook(() => useOnboarding());
    await waitFor(() => expect(again.result.current.live).toBe(true));
  });
});

describe("usePoll", () => {
  it("polls on schedule with the latest callback while enabled and visible", () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const callback = vi.fn();
    const nextCallback = vi.fn();
    const ms = 3000;
    try {
      const { rerender, unmount } = renderHook(
        ({ callback, enabled }) => usePoll(callback, ms, enabled),
        { initialProps: { callback, enabled: true } },
      );

      vi.advanceTimersByTime(ms - 1);
      expect(callback).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(callback).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(ms);
      expect(callback).toHaveBeenCalledTimes(2);

      visibility.mockReturnValue("hidden");
      vi.advanceTimersByTime(ms);
      expect(callback).toHaveBeenCalledTimes(2);

      visibility.mockReturnValue("visible");
      vi.advanceTimersByTime(ms / 2);
      rerender({ callback: nextCallback, enabled: true });
      expect(nextCallback).not.toHaveBeenCalled();
      vi.advanceTimersByTime(ms / 2);
      expect(nextCallback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledTimes(2);

      rerender({ callback: nextCallback, enabled: false });
      vi.advanceTimersByTime(2 * ms);
      expect(nextCallback).toHaveBeenCalledTimes(1);

      rerender({ callback: nextCallback, enabled: true });
      unmount();
      vi.advanceTimersByTime(ms);
      expect(nextCallback).toHaveBeenCalledTimes(1);
    } finally {
      visibility.mockRestore();
    }
  });
});

describe("Get started page", () => {
  const quickstartKey = "cr_live_test_123";
  const firstMessage = "Explain what you are in two sentences";
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  /** A fresh account: GET /v2/agents/playground answers 404, so the first message sets the playground up. */
  const noPlayground = (path: string, init?: RequestInit) =>
    path === "/console/v2/agents/playground" && (init?.method ?? "GET") === "GET"
      ? json({ error: { code: "agent_not_found", message: "Agent 'playground' not found" } }, 404)
      : undefined;

  function renderGetStarted(
    path: string,
    { doneSteps = [], agentList = [], balanceUsd = 5, live = false, billing = {}, tokenList = [], loaded = true }: {
      loaded?: boolean;
      doneSteps?: string[];
      agentList?: AgentSummary[];
      balanceUsd?: number;
      /** The code step finished in this browser session. */
      live?: boolean;
      /** More billing fields (starter credit, free credit for your own model key). */
      billing?: Partial<Billing>;
      tokenList?: ApiToken[];
    } = {},
  ) {
    history.replaceState(null, "", path);
    const reload = vi.fn(async () => {});
    const reloadBilling = vi.fn(async () => {});
    const onboardingWith = (done: string[], loaded: boolean) => ({
      code: codeSteps({}).map(step => ({ ...step, done: done.includes(step.id) })),
      loaded,
      failed: false,
      agentList,
      live,
      tokenList,
      tokens: { reload: vi.fn(async () => {}), error: undefined },
      agents: { error: undefined },
      usage: { error: undefined },
      reload,
    } as unknown as ReturnType<typeof useOnboarding>);
    const page = (done: string[], ready = true) => (
      <GetStartedPage
        onboarding={onboardingWith(done, ready)}
        billing={{ balanceUsd, monthlyCapUsd: 25, busyAgents: { busy: 0, limit: 2 }, usage: [], ...billing }}
        reloadBilling={reloadBilling}
      />
    );
    const view = render(page(doneSteps, loaded));
    /** The account's steps changed (a poll landed). */
    const update = (done: string[]) => view.rerender(page(done));
    return { ...view, reload, reloadBilling, update };
  }

  it("queues a single view before an early skip and waits for setup before opening a step", () => {
    const { events } = captureOnboarding();
    const view = renderGetStarted("/console/start", { loaded: false });
    fireEvent.click(screen.getByRole("button", { name: "Skip setup" }));
    expect(events.map(e => [e.type, e.target, e.progress])).toEqual([
      ["view", "get_started", -1], ["action", "skip", -1],
    ]);
    view.update([]);
    flushOnboardingEvents();
    expect(events.map(e => e.target)).toEqual(["get_started", "skip", "try"]);
  });

  it.each(["navigate", "close"])("queues a view before leave on %s while setup is loading", async option => {
    const { events } = captureOnboarding();
    const view = renderGetStarted("/console/?start=code", { loaded: false });
    if (option === "close") window.dispatchEvent(new Event("pagehide"));
    await act(async () => view.unmount());
    flushOnboardingEvents();
    expect(events.map(e => [e.type, e.target, e.option])).toEqual([
      ["view", "get_started", "start_code"], ["action", "leave", option],
    ]);
  });

  it("records the original home entry, user opens, skip before navigation and one leave on unmount", async () => {
    const { events } = captureOnboarding();
    const view = renderGetStarted("/console/");
    expect(location.pathname).toBe("/console/start");
    view.update([]);
    const key = screen.getByRole("button", { name: /^Create an API key/ });
    fireEvent.click(key);
    fireEvent.click(key);
    fireEvent.click(screen.getByRole("button", { name: "Skip setup" }));
    expect(events.map(e => [e.type, e.target, e.option])).toEqual([
      ["view", "get_started", "home"], ["step_open", "try", "auto"], ["step_open", "key", "user"],
      ["action", "skip", undefined],
    ]);
    await act(async () => view.unmount());
    window.dispatchEvent(new Event("pagehide"));
    expect(events.slice(4)).toEqual([expect.objectContaining({ type: "action", target: "leave", option: "navigate" })]);
  });

  it("includes close in the pagehide batch with a direct code entry and no duplicate leave", async () => {
    const { events } = captureOnboarding();
    const view = renderGetStarted("/console/?start=code");
    window.dispatchEvent(new Event("pagehide"));
    expect(events.map(e => [e.type, e.target, e.option])).toEqual([
      ["view", "get_started", "start_code"], ["step_open", "code", "auto"], ["action", "leave", "close"],
    ]);
    await act(async () => view.unmount());
    flushOnboardingEvents();
    expect(events).toHaveLength(3);
  });

  it("opens the playground for a fresh account", () => {
    renderGetStarted("/console/");

    expect(location.pathname).toBe("/console/start");
    expect(screen.getByRole("heading", { level: 1, name: "Run your first agent" })).toBeTruthy();
    expect(screen.getByText("GET STARTED · STEP 1 OF 3")).toBeTruthy();
    // What an agent is, in the console's one wording (lib/agents.ts), its patterns in the short form.
    expect(screen.getByText(
      "An agent is one ongoing conversation with its own memory and files. Make one per job, or one per user or ticket.",
    )).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Talk to an agent/, expanded: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Create an API key/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Call an agent from code or MCP/ })).toBeTruthy();
    // The composer starts empty; the starters are suggestions beside it, not something already typed.
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    expect(box.value).toBe("");
    expect(box.placeholder).toBe("Message the agent…");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    expect(screen.getByText("Send one of these, or write your own.")).toBeTruthy();
    for (const starter of [firstMessage, "Write a haiku about agents that remember", "Tell me a fun fact about camels"]) {
      expect(screen.getByRole<HTMLButtonElement>("button", { name: starter }).disabled).toBe(false);
    }
    expect(screen.getByRole("link", { name: /^Quickstart docs\b/ })).toBeTruthy();

    for (const text of ["Durable agents, hosted", "Start building", "All starts", "What's next", "Balance is empty"]) {
      expect(screen.queryByText(text)).toBeNull();
    }
  });

  it("says out of credit in step 3 too, above its waiting line, since the code's run can't go through", () => {
    renderGetStarted("/console/start?start=code", { balanceUsd: 0 });

    const note = screen.getByText(
      (_, element) => element?.tagName === "P"
        && element.textContent === "You're out of credit. Add credit or use your own model key to run models.",
    );
    expect(note.compareDocumentPosition(screen.getByText("Waiting for a run from your code…")) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Add credit" })).toHaveLength(1);
  });

  it("directs members to an admin instead of checkout in the code step", () => {
    const billing: Billing = { balanceUsd: 0, monthlyCapUsd: 25, busyAgents: { busy: 0, limit: 2 }, usage: [] };
    render(<BillingContext value={{ billing, canAddCredit: false }}>
      <CallFromCode hasKeys done={false} billing={billing} />
    </BillingContext>);
    expect(screen.getByText(/Ask an admin to add credit/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
  });

  it("turns Send and the suggestions off at $0, with the credit note as the reason", () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    renderGetStarted("/console/start", { balanceUsd: 0 });

    const addCredit = screen.getByRole("link", { name: "Add credit" });
    const modelKey = screen.getByRole("link", { name: "use your own model key" });
    expect(addCredit.getAttribute("href")).toBe("/console/settings/billing?add=credit");
    expect(modelKey.getAttribute("href")).toBe("/console/models");
    const note = screen.getByText(
      (_, element) => element?.tagName === "P"
        && element.textContent === "You're out of credit. Add credit or use your own model key to run models.",
    );
    expect(note.contains(addCredit)).toBe(true);
    expect(note.contains(modelKey)).toBe(true);
    // Step 1's note is the one place that says it.
    expect(screen.getAllByRole("link", { name: "Add credit" })).toHaveLength(1);

    // The composer is off too, and says what would turn it on.
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe("Add credit to send a message");
    expect(box.getAttribute("aria-describedby")).toBe(note.id);
    fireEvent.change(box, { target: { value: "Hello?" } });
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
    expect(send.disabled).toBe(true);
    expect(send.getAttribute("aria-describedby")).toBe(note.id);
    const starter = screen.getByRole<HTMLButtonElement>("button", { name: firstMessage });
    expect(starter.disabled).toBe(true);
    expect(starter.getAttribute("aria-describedby")).toBe(note.id);
    // Enter can't send into a sure failure either.
    fireEvent.keyDown(box, { key: "Enter" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(box.value).toBe("Hello?");
  });

  it.each([
    { name: "starter credit", billing: { starterCreditUsd: 1, starterCreditModel: "azure/gpt-6-luna" }, note: null },
    { name: "free credit for your own model key", billing: { infraCreditUsd: 5 }, note: "Add credit or use your own model key to run models." },
  ])("still sends at $0 with $name", ({ billing, note }) => {
    renderGetStarted("/console/start", { balanceUsd: 0, billing });

    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Hello?" } });
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
    expect(send.disabled).toBe(false);
    expect(send.getAttribute("aria-describedby")).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: firstMessage }).disabled).toBe(false);
    expect(screen.queryByText(/You're out of credit/)).toBeNull();
    if (note) expect(screen.getByText((_, element) => element?.tagName === "P" && element.textContent === note)).toBeTruthy();
    else expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
  });

  it("sends with Enter, keeps Shift+Enter for a new line, and draws messages like the agent's chat", async () => {
    const runsPath = "/console/v2/agents/agt_play/runs";
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      const missing = noPlayground(path, init);
      if (missing) return missing;
      if (path === "/console/v2/agents/playground" && init?.method === "PUT") return json({ id: "agt_play" });
      if (path === runsPath && init?.method === "POST") {
        return json({ id: "run_1", status: "completed", text: "Hi.", usage: { costUsd: 0 }, error: null });
      }
      throw new Error(`Unexpected request: ${init?.method} ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderGetStarted("/console/start");

    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "First line" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Enter" });

    expect(await screen.findByText("Hi.")).toBeTruthy();
    expect(box.value).toBe("");
    const runCall = fetchMock.mock.calls.find(([path]) => path === runsPath);
    expect(JSON.parse(String(runCall?.[1]?.body))).toEqual({ prompt: "First line", wait: true });
    // The user's message is the chat's bubble: no "You" label above it.
    const bubble = screen.getByText("First line").parentElement!;
    expect(bubble.className).toContain("bg-muted");
    expect(bubble.textContent).toBe("First line");
    expect(screen.queryByText("You")).toBeNull();
    // Once something is said, the starters give way to the follow-up.
    expect(screen.queryByRole("button", { name: "Write a haiku about agents that remember" })).toBeNull();
    expect(screen.getByRole("button", { name: "What did I just ask you?" })).toBeTruthy();
  });

  it("sends the starter message and shows the formatted reply, cost, and follow-up", async () => {
    const playgroundPath = "/console/v2/agents/playground";
    const runsPath = "/console/v2/agents/agt_play/runs";
    const run: RunRecord = {
      id: "run_1",
      agentId: "agt_play",
      idempotencyKey: null,
      startedAt: NOW - 100,
      endedAt: NOW,
      status: "completed",
      text: "I'm an **agent**.",
      output: null,
      batchedInto: null,
      inputs: [],
      toolCalls: [],
      filesChanged: [],
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.0021, vmMs: 0 },
      error: null,
    };
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      const missing = noPlayground(path, init);
      if (missing) return missing;
      if (path === playgroundPath && init?.method === "PUT") return json({ id: "agt_play" });
      if (path === runsPath && init?.method === "POST") return json(run);
      throw new Error(`Unexpected request: ${init?.method} ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container, reload, reloadBilling } = renderGetStarted("/console/start");

    // One click on a suggestion sends it.
    fireEvent.click(screen.getByRole("button", { name: firstMessage }));

    expect(await screen.findByText("agent", { selector: "strong" })).toBeTruthy();
    expect(container.textContent).toContain("This reply cost $0.0021. $5.00 of credit left.");
    expect(screen.getByRole("button", { name: "What did I just ask you?" })).toBeTruthy();
    expect(screen.getByText("Agents remember. Try a follow-up.")).toBeTruthy();
    expect(reload).toHaveBeenCalled();
    // The reply was charged: the sidebar's credit reads again.
    expect(reloadBilling).toHaveBeenCalledTimes(1);
    const createCall = fetchMock.mock.calls.find(([path, init]) => path === playgroundPath && init?.method === "PUT");
    expect(JSON.parse(String(createCall?.[1]?.body)).builtins).toEqual([]);
    const runCall = fetchMock.mock.calls.find(([path]) => path === runsPath);
    expect(JSON.parse(String(runCall?.[1]?.body))).toEqual({ prompt: firstMessage, wait: true });
  });

  it("records message kinds, ordinals and reply codes without any conversation or error text", async () => {
    const runs = [
      json({ status: "completed", text: "Private reply" }),
      json({ status: "failed", error: { code: "insufficient_credits", message: "Private failure" } }),
      json({ error: { code: "Not an ID", message: "Private failure" } }, 500),
    ];
    vi.stubGlobal("fetch", async (path: string) => path.endsWith("/runs") ? runs.shift() : json({ id: "agt_play" }));
    const { events, actions } = captureOnboarding();
    renderGetStarted("/console/start");
    fireEvent.click(screen.getByRole("button", { name: firstMessage }));
    vi.setSystemTime(NOW + 1000);
    fireEvent.click(await screen.findByRole("button", { name: "What did I just ask you?" }));
    await screen.findByText(/out of credit/);
    vi.setSystemTime(NOW + 2000);
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "Private question" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await screen.findByText(/Private failure/);
    expect(actions("playground_message")).toEqual(["starter_1", "follow_up", "typed"]);
    expect(events.filter(e => e.target === "playground_message").map(e => e.value)).toEqual([1, 2, 3]);
    expect(actions("playground_reply")).toEqual(["ok", "insufficient_credits", "error"]);
    expect(JSON.stringify(events)).not.toMatch(/Private|Not an ID|Explain what|What did I/);
  });

  it("sends to an existing playground the agent list missed, without replacing its setup (#1453)", async () => {
    // The list holds the 200 most recently active agents: a customized playground older than them isn't in it.
    const newer = Array.from({ length: 200 }, (_, i) => agent(`agent-${i}`, NOW - 1_000, NOW - i));
    const runsPath = "/console/v2/agents/agt_custom/runs";
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/console/v2/agents/playground" && (init?.method ?? "GET") === "GET") {
        return json({ id: "agt_custom", key: "playground", instructions: "Answer as a pirate.", builtins: ["bash"] });
      }
      if (path === runsPath && init?.method === "POST") {
        return json({ id: "run_1", status: "completed", text: "Arr.", usage: { costUsd: 0 }, error: null });
      }
      throw new Error(`Unexpected request: ${init?.method} ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderGetStarted("/console/start", { agentList: newer });

    fireEvent.click(screen.getByRole("button", { name: firstMessage }));
    expect(await screen.findByText("Arr.")).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT")).toEqual([]);
    expect(fetchMock.mock.calls.some(([path, init]) => path === runsPath && init?.method === "POST")).toBe(true);
  });

  it("shows a failed playground lookup instead of setting it up again (#1453)", async () => {
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/console/v2/agents/playground" && (init?.method ?? "GET") === "GET") {
        return json({ error: { code: "internal_error", message: "Try again" } }, 503);
      }
      throw new Error(`Unexpected request: ${init?.method} ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderGetStarted("/console/start");

    fireEvent.click(screen.getByRole("button", { name: firstMessage }));
    expect(await screen.findByText("The agent couldn't answer: Try again")).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT")).toEqual([]);
  });

  it("sets the playground up once when two first messages race (#1453)", async () => {
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; });
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path !== "/console/v2/agents/playground") throw new Error(`Unexpected request: ${init?.method} ${path}`);
      if ((init?.method ?? "GET") === "GET") {
        await held;
        return json({ error: { code: "agent_not_found", message: "Agent 'playground' not found" } }, 404);
      }
      return json({ id: "agt_play" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const first = resolvePlayground();
    const second = resolvePlayground();
    answer();
    expect(await Promise.all([first, second])).toEqual(["agt_play", "agt_play"]);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "PUT"]);
    const put = JSON.parse(String(fetchMock.mock.calls[1]![1]!.body));
    expect(put).toEqual({ instructions: PLAYGROUND_INSTRUCTIONS, builtins: [] });
  });

  it("creates the Quickstart key in one click and fills it into the curl snippet", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/console/v2/tokens" && init?.method === "POST") return json({ token: quickstartKey });
      throw new Error(`Unexpected request: ${init?.method} ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { events, actions } = captureOnboarding();
    renderGetStarted("/console/start", { doneSteps: ["try"] });

    expect(screen.getByRole("button", { name: /^Create an API key/, expanded: true })).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    // The first-key moment wears the brand's pixel button.
    const create = screen.getByRole("button", { name: "Create API key" });
    expect(create.style.fontFamily).toContain("Silkscreen");
    expect(create.className).toContain("h-10");
    fireEvent.click(create);

    expect(await screen.findByText("SHOWN ONCE")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect MCP instead" })).toBeNull();
    expect(screen.getByText(quickstartKey)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(screen.getByText("Keep it on your server, never in a browser or app.", { exact: false })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ name: "Quickstart" });

    // Continue is the secondary action; Copy is the step's one primary.
    const next = screen.getByRole("button", { name: "Continue" });
    expect(next.getAttribute("data-variant") ?? next.className).toContain("outline");
    fireEvent.click(next);

    const code = screen.getByRole("tabpanel", { name: "curl" }).querySelector("pre code")?.textContent;
    expect(code).toContain(`export CAMELRUN_API_KEY=${quickstartKey}`);
    expect(code).toContain("my-first-agent");
    expect(screen.getByText("Waiting for a run from your code…")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Copy code" }));
    expect(actions("snippet_copied")).toEqual(["curl"]);
    expect(events.map(e => [e.target, e.option])).toEqual([
      ["get_started", "start"], ["key", "auto"], ["api_key_created", undefined], ["code", "next"], ["snippet_copied", "curl"],
    ]);
    expect(JSON.stringify(events)).not.toContain(quickstartKey);
  });

  it("reports only a valid error code on key creation failure", async () => {
    vi.stubGlobal("fetch", async () => json({ error: { code: "scope_denied", message: "No access" } }, 403));
    const { actions, events } = captureOnboarding();
    renderGetStarted("/console/start", { doneSteps: ["try"] });
    fireEvent.click(screen.getByRole("button", { name: "Create API key" }));
    await screen.findByText("No access");
    expect(actions("api_key_error")).toEqual(["scope_denied"]);
    expect(JSON.stringify(events)).not.toContain("No access");
  });

  it("keeps Use a key I already have at the pixel button's height", () => {
    const { actions } = captureOnboarding();
    renderGetStarted("/console/start", {
      doneSteps: ["try"],
      tokenList: [{ id: "tok_1", name: "Production", prefix: "cr_live_x", createdAt: NOW } as ApiToken],
    });

    const create = screen.getByRole("button", { name: "Create API key" });
    const existing = screen.getByRole("button", { name: "Use a key I already have" });
    expect(create.className).toContain("h-10");
    expect(existing.getAttribute("data-size")).toBe("lg");
    fireEvent.click(existing);
    expect(actions("use_existing_key")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Call an agent from code or MCP/, expanded: true })).toBeTruthy();
  });

  it("opens the MCP tab from the key step and copies each client's command or URL", async () => {
    const user = userEvent.setup();
    const { actions } = captureOnboarding();
    renderGetStarted("/console/start", { doneSteps: ["try"] });
    expect(screen.getByRole("button", { name: /^Create an API key/, expanded: true })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Connect MCP instead" }));

    expect(screen.getByRole("button", { name: /^Call an agent from code or MCP/, expanded: true })).toBeTruthy();
    const tabs = within(screen.getByRole("tablist", { name: "How to connect" }));
    expect(tabs.getByRole("tab", { name: "MCP", selected: true })).toBeTruthy();
    expect(screen.getByText("Connect Claude Code or Codex to your camelRun account over OAuth — no API key needed. Then ask it to create an agent and say hello.")).toBeTruthy();
    expect(screen.queryByText("my-first-agent")).toBeNull();
    expect(screen.queryByText(/Create a key in step 2/)).toBeNull();

    const panel = within(screen.getByRole("tabpanel", { name: "MCP" }));
    const mcpUrl = `${location.origin}/mcp`;
    for (const [client, command, label] of [
      ["Claude Code", `claude mcp add --scope user --transport http camelrun ${mcpUrl}`, "Copy Claude Code command"],
      ["Codex", `codex mcp add camelrun --url ${mcpUrl} && codex mcp login camelrun`, "Copy Codex command"],
      ["ChatGPT & Cursor", mcpUrl, "Copy MCP URL"],
    ]) {
      const row = within(panel.getByText(client).parentElement!);
      expect(row.getByText(command, { selector: "code" }).textContent).toBe(command);
      await user.click(row.getByRole("button", { name: label }));
      expect(await navigator.clipboard.readText()).toBe(command);
    }
    expect(panel.getByText("Claude Code").parentElement?.nextElementSibling?.textContent)
      .toBe("Then open or restart Claude Code and run /mcp to sign in.");
    expect(screen.queryByRole("button", { name: /^Advanced/, hidden: true })).toBeNull();
    expect(within(screen.getByRole("status")).getByText("Waiting for a run over MCP…")).toBeTruthy();
    expect(actions("mcp_opened")).toEqual(["key_step"]);
    expect(actions("snippet_copied")).toEqual(["mcp_claude_code", "mcp_codex", "mcp_url"]);
  });

  it("shows the active tab's troubleshooting hint after 45 seconds without a run", () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    const { actions } = captureOnboarding();
    render(<CallFromCode hasKeys done={false} />);
    expect(screen.getByRole("tab", { name: "curl", selected: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    expect(screen.getByRole("tabpanel", { name: "MCP" })).toBeTruthy();
    expect(screen.queryByText(/Put one of your keys/)).toBeNull();
    const status = within(screen.getByRole("status"));
    act(() => { vi.advanceTimersByTime(44_999); });
    expect(status.queryByText(/^Nothing yet/)).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(status.getByText("Nothing yet? Finish the OAuth sign-in in your browser, then ask Claude Code or Codex to create an agent and say hello.")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Python" }));
    expect(screen.getByText(/Put one of your keys/)).toBeTruthy();
    expect(status.getByText("Nothing yet? Check your terminal for an error. If it says the key is invalid, create a new one in step 2.")).toBeTruthy();
    expect(actions("code_tab")).toEqual(["mcp", "python"]);
    expect(actions("mcp_opened")).toEqual(["tab"]);
    expect(actions("run_wait_hint")).toEqual(["mcp"]);
  });

  it("groups drop-in SDK URLs and webhook replies under Advanced, and names each language's SDK under its code", async () => {
    const user = userEvent.setup();
    const { actions } = captureOnboarding();
    renderGetStarted("/console/start?start=code");

    const line = "With \"wait\": false the call returns at once, and the reply comes by webhook or when you read the run.";
    const isLine = (_: string, element: Element | null) => element?.tagName === "P" && element.textContent === line;
    expect(screen.queryByText(isLine)).toBeNull();
    expect(screen.queryByText("baseURL")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Advanced · Anthropic or OpenAI Agents, webhooks", expanded: false }));
    const asyncLine = await screen.findByText(isLine);
    expect(within(asyncLine).getByRole("link", { name: "webhook" }).getAttribute("href")).toBe("/console/integrations/webhooks");
    const warning = screen.getByText(/Agent session endpoints only/);
    expect(warning.textContent).toBe(
      "Drop-in baseURL for Anthropic Managed Agents (@anthropic-ai/sdk) and OpenAI's beta Agents API (openai). Agent session endpoints only — not /v1/messages, /chat/completions, or /responses.",
    );
    for (const [name, path] of [["Anthropic", "/anthropic"], ["OpenAI", "/openai/v1"]]) {
      const label = screen.getByText(`${name} Agents`);
      expect(warning.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const row = within(label.parentElement!);
      const url = `${location.origin}${path}`;
      expect(row.getByText(url, { selector: "code" })).toBeTruthy();
      await user.click(row.getByRole("button", { name: `Copy ${name} baseURL` }));
      expect(await navigator.clipboard.readText()).toBe(url);
    }
    const quickstart = screen.getByRole("link", { name: /^Quickstart docs\b/ });
    expect(quickstart.closest('[data-slot="accordion"]')).toBeNull();

    const sdkLine = () => screen.getByText((_, element) => element?.tagName === "P" && !!element.textContent?.startsWith("There's an SDK too"));
    expect(screen.queryByText(/There's an SDK too/)).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "TypeScript" }));
    expect(sdkLine().textContent).toContain("There's an SDK too: npm install @camelai/run@^2.");
    await user.click(screen.getByRole("button", { name: "Copy agent.mts" }));
    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(within(sdkLine()).getByRole("link", { name: /^Quickstart docs\b/ }).getAttribute("href")).toBe("https://camelai.com/docs/camelrun/quickstart");
    fireEvent.click(screen.getByRole("tab", { name: "Python" }));
    expect(sdkLine().textContent).toContain("There's an SDK too: pip install camelai-run.");
    await user.click(screen.getByRole("button", { name: "Copy agent.py" }));
    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(actions("snippet_copied")).toEqual([
      "anthropic_base_url", "openai_base_url", "typescript", "typescript_command", "python", "python_command",
    ]);
    // The snippets themselves stay dependency-free.
    for (const code of Object.values(snippets(location.origin))) {
      expect(JSON.stringify(code)).not.toMatch(/@camelai\/run|camelai_run|camelai-run/);
    }
  });

  it("opens the code step directly from ?start=code and shows curl by default", () => {
    renderGetStarted("/console/start?start=code");

    expect(screen.getByRole("button", { name: /^Talk to an agent/, expanded: false })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Call an agent from code or MCP/, expanded: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "curl", selected: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "TypeScript" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Python" })).toBeTruthy();
    const code = screen.getByRole("tabpanel", { name: "curl" }).querySelector("pre code")?.textContent;
    expect(code).toContain("cr_live_...");
    expect(code).not.toContain("jq");
    expect(code?.endsWith("-w '\\n'")).toBe(true);
    expect(screen.getByText("Paste it into a terminal — nothing to install.")).toBeTruthy();
    expect(screen.getByText("Create a key in step 2 and it's filled in here.")).toBeTruthy();
  });

  it.each(["curl", "typescript", "python"] as const)("keeps the %s snippet within 12 lines with or without a key", language => {
    for (const key of [undefined, quickstartKey]) {
      const code = snippets(location.origin, key)[language];
      expect(code.split("\n").length).toBeLessThanOrEqual(12);
      expect(code).toContain("CAMELRUN_API_KEY");
      expect(code).toContain("my-first-agent");
      // Pasted into zsh, a "# …" line prints "command not found".
      expect(code.split("\n").some(line => /^\s*(#|\/\/)/.test(line))).toBe(false);
    }
  });

  it("puts the key in the curl paste and in the TypeScript and Python run commands, never in a saved file", () => {
    for (const key of [undefined, quickstartKey]) {
      const code = snippets(location.origin, key);
      const shown = key ?? "cr_live_...";
      expect(code.curl.split("\n")[0]).toBe(`export CAMELRUN_API_KEY=${shown}`);
      expect(code.commands.typescript).toBe(`CAMELRUN_API_KEY=${shown} npx tsx agent.mts`);
      expect(code.commands.python).toBe(`CAMELRUN_API_KEY=${shown} python3 agent.py`);
      expect(code.typescript).not.toContain(shown);
      expect(code.python).not.toContain(shown);
    }
  });

  it("records the skip for the current account and navigates home", () => {
    setSetupAccount("tnt_skip");
    renderGetStarted("/console/start");

    fireEvent.click(screen.getByRole("button", { name: "Skip setup" }));

    expect(localStorage.getItem("camelrun:setup:tnt_skip")).toBe("skipped");
    expect(location.pathname).toBe("/console/");
  });

  it("celebrates a code step finished in this session: the result, one primary action, and three quiet links", async () => {
    const firstAgent = agent("my-first-agent", NOW - 10_000, NOW);
    const historyPath = `/console/v2/agents/${firstAgent.id}/history?before=latest&limit=6`;
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path !== historyPath || init?.method !== "GET") throw new Error(`Unexpected request: ${init?.method} ${path}`);
      return json({
        messages: [{ seq: 2, runId: "run_1", role: "assistant", content: { text: "Hello there." }, tokensEst: 1, createdAt: 1 }],
      });
    }));
    const { actions, events } = captureOnboarding();
    renderGetStarted("/console/start", { doneSteps: ["try", "key", "code"], agentList: [firstAgent], live: true });

    expect(screen.getByText("YOU'RE SET UP")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Your agent is live" })).toBeTruthy();
    expect(screen.getByText("It keeps its memory and files, so the next run picks up where this one left off.")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Your code ran my-first-agent");
    expect(await screen.findByText("Hello there.")).toBeTruthy();
    const open = screen.getByRole("link", { name: "Open agent" });
    expect(open.getAttribute("href")).toBe(`/console/agents/${firstAgent.id}`);
    expect(open.getAttribute("data-variant") ?? open.className).not.toContain("outline");

    const next = within(screen.getByRole("region", { name: "Next" }));
    // Built-ins are turned on in the agent's own Settings; MCP servers and your own API come from code.
    expect(next.getByRole("link", { name: "Give it tools" }).getAttribute("href")).toBe(`/console/agents/${firstAgent.id}/settings`);
    expect(next.getByText(": web search and other built-ins in its Settings, or your own API and MCP servers from code")).toBeTruthy();
    expect(next.getByRole("link", { name: /^Tools docs\b/ }).getAttribute("href")).toBe("https://camelai.com/docs/camelrun/tools");
    expect(next.queryByRole("link", { name: /definitions/i })).toBeNull();
    expect(next.getByRole("link", { name: "Connect Telegram, Slack or email" }).getAttribute("href")).toBe("/console/integrations/channels");
    expect(next.getByRole("link", { name: "Watch it run" }).getAttribute("href")).toBe("/console/overview");
    expect(screen.queryByRole("link", { name: "Go to Overview" })).toBeNull();
    expect(screen.getAllByRole("link").filter(link => link.className.includes("bg-primary"))).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Skip setup" })).toBeNull();
    for (const name of ["Give it tools", "Connect Telegram, Slack or email", "Watch it run", "Open agent"]) {
      fireEvent.click(screen.getByRole("link", { name }));
    }
    expect(actions("next_link")).toEqual(["tools", "channels", "overview", "open_agent"]);
    expect(events.filter(e => e.type === "view").map(e => e.target)).toEqual(["get_started", "setup_done"]);
  });

  it("reads the credit again when step 3 goes from waiting to done, and not before", () => {
    const firstAgent = agent("my-first-agent", NOW - 10_000, NOW);
    vi.stubGlobal("fetch", vi.fn(async () => json({ messages: [] })));
    const { reloadBilling, update } = renderGetStarted("/console/start?start=code", { doneSteps: ["try", "key"], agentList: [firstAgent] });

    expect(reloadBilling).not.toHaveBeenCalled();
    update(["try", "key"]);
    expect(reloadBilling).not.toHaveBeenCalled();
    // The code's run landed: the sidebar's credit is read again, once.
    update(["try", "key", "code"]);
    expect(reloadBilling).toHaveBeenCalledTimes(1);
    update(["try", "key", "code"]);
    expect(reloadBilling).toHaveBeenCalledTimes(1);
  });

  it("doesn't read the credit again for steps that were already done", () => {
    const { reloadBilling, update } = renderGetStarted("/console/start", { doneSteps: ["try", "key", "code"] });
    update(["try", "key", "code"]);
    expect(reloadBilling).not.toHaveBeenCalled();
  });

  it("tells a finished account it's set up in the band, without the celebration or a second line", () => {
    const supportBot = agent("support-bot", NOW - 48 * HOUR, NOW - HOUR);
    renderGetStarted("/console/start", { doneSteps: ["try", "key", "code"], agentList: [supportBot] });

    expect(screen.getByText("YOU'RE SET UP")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Every step is done" })).toBeTruthy();
    expect(screen.getByText("Open a step to go through it again.")).toBeTruthy();
    expect(screen.queryByText("Run your first agent")).toBeNull();
    expect(screen.queryByText(/^GET STARTED/)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("Your agent is live")).toBeNull();
    for (const step of ["Talk to an agent", "Create an API key", "Call an agent from code or MCP"]) {
      expect(screen.getByRole("button", { name: new RegExp(`^${step} \\(done\\)`), expanded: false })).toBeTruthy();
    }
    const keyStep = screen.getByRole("button", { name: /^Create an API key/ });
    expect(within(keyStep).getByText("Not needed — connected over MCP.")).toBeTruthy();
    expect(screen.getByText("support-bot").parentElement?.textContent).toBe("Your agents have run, most recently support-bot.");
    expect(screen.queryByRole("button", { name: "Skip setup" })).toBeNull();
    expect(screen.getByRole("link", { name: /^Quickstart docs\b/ })).toBeTruthy();
  });

  it("brings back the playground's last exchange when step 1 opens again", async () => {
    const playground = agent("playground", NOW - 10_000, NOW);
    const historyPath = `/console/v2/agents/${playground.id}/history?before=latest&limit=10`;
    const fetchMock = vi.fn(async (path: string) => {
      if (path !== historyPath) throw new Error(`Unexpected request: ${path}`);
      return json({
        messages: [
          { seq: 1, runId: "run_1", role: "user", content: { text: "Say hello." }, tokensEst: 1, createdAt: 1 },
          { seq: 2, runId: "run_1", role: "assistant", content: { text: "Hello from **the playground**." }, tokensEst: 1, createdAt: 2 },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderGetStarted("/console/start", { doneSteps: ["try"], agentList: [playground] });

    // Step 2 is the current one; step 1 opens on request and reads the history once.
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^Talk to an agent/ }));
    expect(await screen.findByText("the playground", { selector: "strong" })).toBeTruthy();
    expect(screen.getByText("Say hello.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "What did I just ask you?" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the full chat" }).getAttribute("href")).toBe(`/console/agents/${playground.id}`);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe("");

    // Closing and reopening step 1 keeps the conversation without reading it again.
    fireEvent.click(screen.getByRole("button", { name: /^Talk to an agent/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Talk to an agent/ }));
    expect(await screen.findByText("Say hello.")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("pairs the last reply with the message that asked for it", () => {
    const message = (seq: number, role: "user" | "assistant" | "tool", text?: string) =>
      ({ seq, runId: null, role, content: text === undefined ? {} : { text }, tokensEst: 1, createdAt: seq });
    expect(lastExchange([
      message(1, "user", "First"), message(2, "assistant", "One"),
      message(3, "user", "Second"), message(4, "assistant", "Thinking"), message(5, "tool"), message(6, "assistant", "Two"),
      message(7, "user", "Third, not answered yet"),
    ])).toEqual({ id: 3, prompt: "Second", reply: "Two" });
    expect(lastExchange([message(1, "user", "Only a question")])).toBeUndefined();
    expect(lastExchange([])).toBeUndefined();
  });
});
