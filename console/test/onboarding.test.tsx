import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSummary, ApiToken } from "../web/lib/api";
import { flushOnboardingEvents, resetOnboardingEventsForTest } from "../web/lib/onboarding-events";
import {
  codeAgent,
  established,
  finishSetup,
  homePage,
  resetSetupMemory,
  setSetupAccount,
  setupClosed,
  setupSkipped,
  skipSetup,
  useOnboarding,
  usePoll,
} from "../web/lib/onboarding";
import { choosePath, setupRuns, saveProgress } from "../web/lib/setup-runs";
import { arrived, recordHelper } from "../web/lib/setup-jobs";
import { GetStartedPage } from "../web/pages/start";
import { CallFromCode, snippets } from "../web/pages/start-code";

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
  setSetupAccount(crypto.randomUUID());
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

describe("attributed progress", () => {
  function stubTokens() {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ tokens: [{ id: "tok_1" }] })));
  }

  it.each([true, false])("loads the shared index and closes only established accounts (old=%s)", async old => {
    stubTokens();
    const index = { agents: old ? [agent("support", NOW - 48 * HOUR)] : [], reload: vi.fn() };
    const { result } = renderHook(() => useOnboarding(index));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.established).toBe(old);
    expect(result.current.complete).toBe(false);
    expect(setupClosed()).toBe(old);
  });

  it("never counts helper activity or a key as trying, completing or establishing setup", async () => {
    stubTokens();
    const helpers = ["site-reader", "site-reader-2", "example-guide", "sentence-writer"].map(key => agent(key, NOW - 48 * HOUR, NOW));
    helpers.forEach(row => recordHelper(row.id, row.key.endsWith("guide")));
    const { events } = captureOnboarding();
    const { result } = renderHook(() => useOnboarding({ agents: helpers, reload: vi.fn() }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(codeAgent(helpers)).toBeUndefined();
    expect(established(helpers)).toBe(false);
    expect(result.current.complete).toBe(false);
    expect(setupClosed()).toBe(false);
    flushOnboardingEvents();
    expect(events).toEqual([]);
  });

  it("reports live and restored milestones once per flow and account even off the page", async () => {
    stubTokens();
    setSetupAccount("tenant", "member_one");
    localStorage.setItem("camelrun:setup-runs:get_started_v1:member_one", JSON.stringify({
      helpers: [], pending: [], chosen: true, arrived: "code", success: { first: true, session: "a", run: "r" },
    }));
    expect(setupRuns().success).toBeUndefined();
    localStorage.setItem("camelrun:setup-reported:tenant", "try,key,code,path_chosen");
    localStorage.setItem("camelrun:setup-reported:get_started_v1:member_one", "path_chosen,agent_arrived,first_job");
    const { events } = captureOnboarding();
    const index = { agents: [], reload: vi.fn() };
    const hook = renderHook(() => useOnboarding(index));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    act(choosePath);
    act(() => arrived("agt_1", "claude"));
    act(() => saveProgress({ ...setupRuns(), success: { session: "agt_1", run: "run_1", first: true, origin: "claude" } }));
    expect(hook.result.current.complete).toBe(true);
    await act(() => hook.result.current.reload());
    hook.unmount();
    resetSetupMemory();
    const again = renderHook(() => useOnboarding(index));
    await waitFor(() => expect(again.result.current.complete).toBe(true));
    again.unmount();
    flushOnboardingEvents();
    expect(events.map(e => [e.type, e.target, e.option, e.progress])).toEqual([
      ["step_done", "path_chosen", "live", 1], ["step_done", "agent_arrived", "claude", 2], ["step_done", "first_job", "claude", 3],
    ]);
    setSetupAccount("tenant", "member_two");
    choosePath();
    const other = renderHook(() => useOnboarding(index));
    await waitFor(() => expect(other.result.current.loaded).toBe(true));
    flushOnboardingEvents();
    expect(events.at(-1)).toMatchObject({ target: "path_chosen", option: "load", progress: 1 });
    expect(events).toHaveLength(4);
  });

  it("retries a milestone only if queueing failed, even with blocked storage", async () => {
    stubTokens();
    const { events } = captureOnboarding();
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    const put = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(() => { throw new Error("blocked"); });
    try {
      choosePath();
      const index = { agents: [], reload: vi.fn() };
      const hook = renderHook(() => useOnboarding(index));
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      flushOnboardingEvents();
      expect(events).toEqual([]);
      random.mockRestore();
      act(() => arrived("agt_1", "website"));
      hook.unmount();
      const again = renderHook(() => useOnboarding(index));
      await waitFor(() => expect(again.result.current.loaded).toBe(true));
      flushOnboardingEvents();
      expect(events.map(e => e.target)).toEqual(["path_chosen", "agent_arrived"]);
    } finally {
      random.mockRestore();
      get.mockRestore();
      put.mockRestore();
    }
  });

  it.each([true, false])("records restored progress before one StrictMode view and one leave (established=%s)", async old => {
    stubTokens();
    choosePath();
    history.replaceState(null, "", "/console/");
    const { events } = captureOnboarding();
    const index = { agents: old ? [agent("old", NOW - 48 * HOUR)] : [], reload: vi.fn() };
    function Shell() {
      const onboarding = useOnboarding(index);
      return onboarding.loaded && <GetStartedPage onboarding={onboarding} />;
    }
    const view = render(<StrictMode><Shell /></StrictMode>);
    await screen.findByRole("button", { name: "Skip setup" });
    // The button can appear before the passive effects record both views.
    await waitFor(() => {
      flushOnboardingEvents();
      expect(events.filter(e => e.type === "view")).toHaveLength(2);
    });
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(events.map(e => [e.type, e.target, e.progress])).toEqual([
      ...old ? [] : [["step_done", "path_chosen", 1]], ["view", "get_started", 1], ["view", "first", 1],
    ]);
    expect(events.find(e => e.type === "view")?.option).toBe("home");
    expect(location.pathname).toBe("/console/start");
    window.dispatchEvent(new Event("pagehide"));
    await act(async () => view.unmount());
    flushOnboardingEvents();
    expect(events.filter(e => e.target === "leave").map(e => e.option)).toEqual(["close"]);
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
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  function renderGetStarted(path: string, tokenList: ApiToken[] = [], loaded = true) {
    history.replaceState(null, "", path);
    const reload = vi.fn(async () => {});
    const onboarding = { loaded, failed: false, complete: false, pending: 0, established: false, tokenList, agentList: [], reload,
      tokens: { data: { tokens: tokenList }, loading: false, error: undefined, reload } };
    return render(<GetStartedPage onboarding={onboarding} />);
  }

  it("records early skip after a single home view and leaves once on unmount", async () => {
    const { events } = captureOnboarding();
    const view = renderGetStarted("/console/", [], false);
    expect(location.pathname).toBe("/console/start");
    fireEvent.click(screen.getByRole("button", { name: "Skip setup" }));
    expect(events.map(e => [e.target, e.option])).toEqual([["get_started", "home"], ["first", undefined], ["skip", undefined]]);
    await act(async () => view.unmount());
    window.dispatchEvent(new Event("pagehide"));
    expect(events.slice(3)).toMatchObject([{ target: "leave", option: "navigate" }]);
    expect(setupSkipped()).toBe(true);
    expect(location.pathname).toBe("/console/");
  });

  it.each(["navigate", "close"])("queues the direct code entry before leave on %s while loading", async option => {
    const { events } = captureOnboarding();
    const view = renderGetStarted("/console/?start=code", [], false);
    if (option === "close") window.dispatchEvent(new Event("pagehide"));
    await act(async () => view.unmount());
    flushOnboardingEvents();
    expect(events.filter(e => e.target === "get_started" || e.target === "leave").map(e => [e.target, e.option])).toEqual([
      ["get_started", "start_code"], ["leave", option],
    ]);
  });

  it("creates the Quickstart key in one click and fills it into the curl snippet", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/console/v2/tokens" && init?.method === "POST") return json({ token: quickstartKey });
      return json({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { events, actions } = captureOnboarding();
    renderGetStarted("/console/start?step=code");
    await screen.findByRole("button", { name: "Create API key" });

    expect(screen.getByRole("button", { name: /^Create an API key/, expanded: true })).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    const create = screen.getByRole("button", { name: "Create API key" });
    expect(create.getAttribute("data-size")).toBe("lg");
    fireEvent.click(create);

    expect(await screen.findByText("SHOWN ONCE")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect MCP instead" })).toBeNull();
    expect(screen.getByText(quickstartKey)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(screen.getByText("Keep it on your server, never in a browser or app.", { exact: false })).toBeTruthy();
    const writes = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0][1]?.body))).toEqual({ name: "Quickstart" });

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
      ["get_started", "start"], ["code", undefined], ["key", "auto"], ["api_key_created", undefined], ["code", "next"], ["snippet_copied", "curl"],
    ]);
    expect(JSON.stringify(events)).not.toContain(quickstartKey);
    expect(setupRuns().success).toBeUndefined();
  });

  it.each([["scope_denied", "scope_denied"], ["private_account", "other"]])(
    "only reports known codes on key creation failure (%s)", async (code, option) => {
      vi.stubGlobal("fetch", async () => json({ error: { code, message: "No access" } }, 403));
      const { actions, events } = captureOnboarding();
      renderGetStarted("/console/start?step=code");
      await screen.findByRole("button", { name: "Create API key" });
      fireEvent.click(screen.getByRole("button", { name: "Create API key" }));
      await screen.findByText("No access");
      expect(actions("api_key_error")).toEqual([option]);
      expect(JSON.stringify(events)).not.toContain("private_account");
      expect(JSON.stringify(events)).not.toContain("No access");
    },
  );

  it("keeps the existing-key action beside key creation and opens code on demand", async () => {
    const { actions } = captureOnboarding();
    renderGetStarted("/console/start?step=code", [{ id: "tok_1", name: "Production", createdAt: NOW } as ApiToken]);
    fireEvent.click(await screen.findByRole("button", { name: /^Create an API key/ }));
    const create = screen.getByRole("button", { name: "Create API key" });
    const existing = screen.getByRole("button", { name: "Use a key I already have" });
    expect(create.getAttribute("data-size")).toBe("lg");
    expect(existing.getAttribute("data-size")).toBe("lg");
    fireEvent.click(existing);
    expect(actions("use_existing_key")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Call an agent from code or MCP/, expanded: true })).toBeTruthy();
  });

  it("opens the MCP tab from the key step and copies each client's command or URL", async () => {
    const user = userEvent.setup();
    const { actions } = captureOnboarding();
    renderGetStarted("/console/start?step=code");
    await screen.findByRole("button", { name: "Create API key" });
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
      .toBe("Then open Claude Code and run /mcp to sign in.");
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
    await screen.findByRole("tab", { name: "curl" });

    const line = "With \"wait\": false the call returns at once, and the reply comes by webhook or when you read the run.";
    const isLine = (_: string, element: Element | null) => element?.tagName === "P" && element.textContent === line;
    expect(screen.queryByText(isLine)).toBeNull();
    expect(screen.queryByText("baseURL")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Advanced · Anthropic or OpenAI SDK, async runs and webhooks", expanded: false }));
    const asyncLine = await screen.findByText(isLine);
    expect(within(asyncLine).getByRole("link", { name: "webhook" }).getAttribute("href")).toBe("/console/integrations/webhooks");
    expect(screen.getByText(/Already using/).textContent)
      .toBe("Already using @anthropic-ai/sdk or openai? Point baseURL at camelRun with your API key:");
    for (const [name, path] of [["Anthropic", "/anthropic"], ["OpenAI", "/openai/v1"]]) {
      const row = within(screen.getByText(name).parentElement!);
      const url = `${location.origin}${path}`;
      expect(row.getByText(url, { selector: "code" })).toBeTruthy();
      await user.click(row.getByRole("button", { name: `Copy ${name} baseURL` }));
      expect(await navigator.clipboard.readText()).toBe(url);
    }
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

  it("opens the code step directly from ?start=code and shows curl by default", async () => {
    renderGetStarted("/console/start?start=code");
    await screen.findByRole("tab", { name: "curl" });

    expect(screen.getByRole("button", { name: /^Create an API key/, expanded: false })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Call an agent from code or MCP/, expanded: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "curl", selected: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "TypeScript" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Python" })).toBeTruthy();
    const code = screen.getByRole("tabpanel", { name: "curl" }).querySelector("pre code")?.textContent;
    expect(code).toContain("cr_live_...");
    expect(code).not.toContain("jq");
    expect(code?.endsWith("-w '\\n'")).toBe(true);
    expect(screen.getByText("Paste it into a terminal — nothing to install.")).toBeTruthy();
    expect(screen.getByText("Create a key in step 1 and it's filled in here.")).toBeTruthy();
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

});
