import { cleanup, act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { AgentMarkdown } from "@/components/agent-markdown";
import { GetStartedPage } from "@/pages/start";
import { useOnboarding, setSetupAccount, established, codeAgent } from "@/lib/onboarding";
import { setupRuns, isHelper } from "@/lib/setup-runs";
import { consumePreview } from "@/lib/preview";
import { readGetStarted, writeGetStarted } from "@/lib/get-started";
import { snippets } from "@/pages/start-code";
import { submit } from "@/pages/start/actions";
import { recordHelper } from "@/lib/setup-jobs";
import { flushOnboardingEvents, resetOnboardingEventsForTest } from "@/lib/onboarding-events";
import type { Billing, AgentSummary } from "@/lib/api";
import { agent } from "./agent-fixtures";

type Point = { flow: string; type: string; target: string; option?: string; progress: number; value?: number };
type Body = {
  visit?: string;
  events: Point[];
  builtins?: string[];
  model?: string;
  outputSchema?: unknown;
  prompt: string;
  idempotencyKey: string;
};
type Call = { url: string; method: string; body: Body; headers: Record<string, string> };
type Row = ReturnType<typeof job> & { output?: unknown; error?: { code: string; message: string } };
let account = 0;
let calls: Call[], data: Record<string, Row[]>, sessions: { id: string; key: string; agent?: string; createdAt?: number }[];
let reload: ReturnType<typeof vi.fn>, denied: boolean, index: { agents: AgentSummary[]; reload: () => Promise<void> };
let extra: (url: string, body: Body, init: RequestInit) => Response | Promise<Response> | undefined;

function events() {
  flushOnboardingEvents();
  const points = calls.filter((c) => c.url.endsWith("/onboarding/events")).flatMap((c) => c.body.events);
  expect(points.length).toBeGreaterThan(0);
  expect(points.every((p) => p.flow === "get_started_v2")).toBe(true);
  return points;
}
const track = (type: string, target: string) => events().filter((e) => e.type === type && e.target === target);
const billing: Billing = {
  busyAgents: { busy: 0, limit: 1 },
  balanceUsd: 0,
  starterCreditUsd: 1,
  starterCreditModel: "azure/luna",
  usage: [],
  monthlyCapUsd: 20,
};
function job(id: string, sessionId: string, status = "completed", text = "Answer") {
  return {
    id,
    sessionId,
    status,
    toolCalls: [],
    usage: { costUsd: 0.05 },
    inputs: [],
    text,
    startedAt: Date.now(),
    endedAt: Date.now(),
  };
}
const suggestions = ["One", "Two", "Three"].map((name) => ({
  name,
  line: "line",
  firstRun: "result",
  instructions: "Useful",
  firstTask: "Task",
}));
function Harness({ money = billing, admin = true }: { money?: Billing | null; admin?: boolean }) {
  const onboarding = useOnboarding(index);
  return <GetStartedPage admin={admin} billing={money ?? undefined} onboarding={onboarding} reloadBilling={reload} />;
}
function page(step: string) {
  history.replaceState(null, "", "/console/start?" + step);
  return render(
    <StrictMode>
      <Harness />
    </StrictMode>,
  );
}
const json = Response.json;
beforeEach(() => {
  resetOnboardingEventsForTest(true);
  localStorage.clear();
  sessionStorage.clear();
  setSetupAccount("acct" + ++account);
  index = { agents: [], reload: vi.fn() };
  calls = [];
  data = {};
  reload = vi.fn();
  sessions = [];
  denied = false;
  extra = () => undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const body = init.body && JSON.parse(String(init.body));
      const method = init.method || "GET";
      calls.push({ url, body, method, headers: init.headers as Record<string, string> });
      const answer = extra(url, body, init);
      if (answer) return answer;
      if (url === "/console/v2/tokens") return json({ tokens: [] });
      if (url === "/console/v2/providers") return json({ providers: [] });
      if (url === "/console/v2/onboarding/events") return json({});
      if (method === "PUT") return json({ id: "agt_" + url.split("/").pop(), token: "DO_NOT_STORE" });
      if (url.includes("/messages")) {
        if (denied) return json({ error: { code: "insufficient_credits", message: "no" } }, { status: 402 });
        const session = url.split("/").at(-2)!;
        const jobs = (data[session] ??= []);
        const row: Row = job("run_" + session + jobs.length, session);
        if (body.outputSchema) row.output = { suggestions };
        if (body.prompt.includes("Make one agent"))
          row.text = "NAME: Report\nLINE: Reports\nINSTRUCTIONS: Make a report\nFIRST TASK: Run report";
        if (session === "agt_example-guide" && !jobs.length) row.text = "**Opening**\n\n## Questions\n- Where are the plans?";
        jobs.push(row);
        return json(row);
      }
      if (url.includes("/events?")) return json({ events: [], nextAfter: 0 });
      if (url.includes("/history?")) return json({ messages: [], nextBefore: null });
      if (url.endsWith("/runs")) return json({ runs: data[url.split("/").at(-2)!] ?? [] });
      if (url.startsWith("/console/v3/sessions?")) return json({ sessions });
      if (url.startsWith("/console/v3/sessions/")) {
        const found = sessions.find(
          (s) => s.id === url.split("/").pop() || s.key === decodeURIComponent(url.split("/").pop()!),
        );
        if (found) return json(found);
      }
      return json({ error: { message: "missing" } }, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  resetOnboardingEventsForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const click = async (name: string | RegExp) => {
  const button = await waitFor(() => {
    const current = screen.getByRole("button", { name });
    expect(current.hasAttribute("disabled")).toBe(false);
    return current;
  }, { timeout: 3000 });
  await act(async () => { fireEvent.click(button); });
};
const fill = async (label: string, value: string) =>
  fireEvent.change(await screen.findByLabelText(label, {}, { timeout: 3000 }), { target: { value } });
it("builds with schema, collisions, no token and exact job", async () => {
  const refresh = Promise.withResolvers<void>();
  reload.mockReturnValueOnce(refresh.promise);
  extra = (url, body, init) =>
    init.method === "PUT" &&
    ["/console/v2/agents/site-reader", "/console/v2/definitions/one", "/console/v2/agents/one-2"].includes(url)
      ? json({}, { status: 412 })
      : undefined;
  page("step=website");
  await fill("Your website", "example.org");
  await click("Suggest agents");
  // The reader has settled, but starting a second job must wait for the new balance.
  const pick = await screen.findByRole("button", { name: /^One/ });
  await waitFor(() => expect(pick.hasAttribute("disabled")).toBe(true));
  await act(async () => refresh.resolve());
  await click(/^One/);
  await screen.findByText("First job done");
  const writes = calls.filter((c) => c.method === "PUT");
  expect(writes.map((c) => c.url.split("/").pop())).toEqual([
    "site-reader",
    "site-reader-2",
    "one",
    "one-2",
    "one-2",
    "one-3",
    "one-3",
  ]);
  expect(writes.every((c) => c.headers["If-None-Match"] === "*")).toBe(true);
  expect(writes[0].body.builtins).toEqual(["web_fetch", "web_search"]);
  expect(writes.at(-2)!.body.model).toBe("azure/luna");
  expect(writes.at(-1)!.body).toEqual({ definition: "one-3" });
  expect(setupRuns().success?.run).toBe("run_agt_one-30");
  expect(setupRuns().helpers).toEqual(["agt_site-reader-2"]);
  expect(JSON.stringify(localStorage)).not.toContain("DO_NOT_STORE");
  expect(screen.getByText("Open agent").closest("a")!.pathname).toBe("/console/agents/one-3");
  expect(reload).toHaveBeenCalledTimes(2);
  expect(
    events()
      .filter((e) => e.type === "view")
      .map((e) => [e.target, e.progress]),
  ).toEqual([
    ["get_started", 0],
    ["website", 1],
    ["suggestions", 1],
    ["setup_done", 3],
  ]);
  expect(
    events()
      .filter((e) => e.type === "step_open")
      .map((e) => e.target),
  ).toEqual(["website", "suggestions"]);
  expect(track("action", "website_submitted")).toMatchObject([{ option: "website" }]);
  expect(track("action", "suggestion_picked")).toMatchObject([{ value: 1 }]);
  expect(track("action", "first_run_finished")).toMatchObject([{ option: "completed" }]);
  expect(track("step_done", "agent_arrived")).toMatchObject([{ option: "website", progress: 2 }]);
  expect(track("step_done", "first_job")).toMatchObject([{ option: "website", progress: 3 }]);
  expect(JSON.stringify(events())).not.toMatch(/example\.org|agt_|run_agt|One|DO_NOT_STORE/);
  await fill("Message One", "again");
  await click("Send");
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(3));
  expect(screen.getAllByText("Answer")).toHaveLength(2);
  expect(track("action", "first_run_finished")).toHaveLength(1);
  fireEvent.click(screen.getByRole("link", { name: "Open agent" }));
  expect(track("action", "next_link")).toMatchObject([{ option: "open_agent" }]);
});
it("resumes a rejected message on the same site reader", async () => {
  denied = true;
  const view = page("step=website");
  await fill("Your website", "example.org");
  await click("Suggest agents");
  await screen.findByText("Add credit");
  expect(isHelper("agt_site-reader")).toBe(true);
  expect(screen.getByDisplayValue("example.org")).toBeTruthy();
  denied = false;
  view.rerender(
    <StrictMode>
      <Harness money={{ ...billing, balanceUsd: 5 }} />
    </StrictMode>,
  );
  await click("Suggest agents");
  await screen.findByText("Pick one to build");
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  expect(new Set(calls.filter((c) => c.url.endsWith("messages")).map((c) => c.body.idempotencyKey)).size).toBe(1);
});
it("waits for settlement before one auto-build and does not repeat it after rejection", async () => {
  let resolve!: () => void;
  reload.mockImplementationOnce(() => new Promise<void>((res) => (resolve = res)));
  extra = (url) =>
    url === "/console/v3/sessions/agt_report/messages" ? json({ error: { message: "reject" } }, { status: 503 }) : undefined;
  const view = page("step=website&via=coding");
  await fill("Or say what you want in a sentence.", "a report");
  await click("Build it");
  await waitFor(() => expect(reload).toHaveBeenCalled());
  expect(calls.filter((c) => c.url.includes("definitions"))).toHaveLength(0);
  await act(async () => resolve());
  await screen.findByText(/reject/);
  view.rerender(
    <StrictMode>
      <Harness money={{ ...billing, balanceUsd: 5 }} />
    </StrictMode>,
  );
  expect(calls.filter((c) => c.url.endsWith("agt_report/messages"))).toHaveLength(1);
  expect(setupRuns().success).toBeUndefined();
});
it.each([
  ["failed", "Stopped"],
  ["cancelled", "Cancelled"],
  ["input_required", "Needs you"],
  ["queued", "Queued"],
])("no false reader success for %s", async (status, label) => {
  extra = (url) =>
    url.endsWith("/runs") ? json({ runs: [job("run_agt_site-reader0", "agt_site-reader", status)] }) : undefined;
  page("step=website");
  await fill("Your website", "example.org");
  await click("Suggest agents");
  await screen.findByText(label);
  if (status === "input_required") {
    const answer = screen.getByRole("link", { name: "Answer" });
    expect(answer.getAttribute("href")).toBe("/console/sessions/agt_site-reader");
    expect(answer.getAttribute("target")).toBe("_blank");
    expect(screen.getByText("Needs you").closest("a")).toBeNull();
    expect(screen.getByText("It has a question for you.")).toBeTruthy();
    expect(screen.queryByText(/15 seconds/)).toBeNull();
  } else if (status === "queued") {
    expect(screen.getByText("Starting in a moment").closest("section")?.children).toHaveLength(1);
  } else if (status === "cancelled") {
    const row = screen.getByText("This run was stopped before it finished.").closest('[role="status"]')!;
    expect(row.querySelector("svg")).toBeNull();
    expect(screen.queryByText("Stopped")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" }).hasAttribute("disabled")).toBe(false);
  } else {
    expect(screen.getByRole("alert").textContent).toContain("Couldn't finish reading example.org.");
  }
  expect(screen.queryByText("Pick one to build")).toBeNull();
  expect(setupRuns().success).toBeUndefined();
});
it.each([
  [{ question: "Which audience should I focus on?" }, "Which audience should I focus on?"],
  [{ question: "   ", message: "Which pages should I read?" }, "Which pages should I read?"],
])("shows the pending question with its full title for %j", async (prompt, question) => {
  const run = job("run_agt_site-reader0", "agt_site-reader", "input_required");
  const input = { kind: "question", runId: run.id, toolCallId: "call" };
  const inputs = [
    { ...input, id: "previous", status: "answered", prompt: { question: "Already answered?" } },
    { ...input, id: "current", status: "pending", prompt },
  ];
  extra = (url) => url.endsWith("/runs") ? json({ runs: [{ ...run, inputs }] }) : undefined;
  page("step=website");
  await fill("Your website", "example.org");
  await click("Suggest agents");
  const line = await screen.findByTitle(question);
  expect(line.textContent).toBe(question);
  expect(line.classList.contains("truncate")).toBe(true);
  expect(screen.queryByText("It has a question for you.")).toBeNull();
  expect(screen.queryByText("Already answered?")).toBeNull();
  expect(screen.getByRole("link", { name: "Answer" }).getAttribute("href")).toBe("/console/sessions/agt_site-reader");
  expect(JSON.stringify(events())).not.toContain(question);
});
it("does not credit a completed demo, keeps a failed question", async () => {
  page("step=demo");
  await fill("Website", "example.org");
  await click("Start");
  await fill("Message example-guide", "details?");
  const settlement = Promise.withResolvers<Response>();
  const row = job("run_denied", "agt_example-guide", "running", "");
  extra = (url) => {
    if (url.endsWith("/messages")) return json(row);
    if (url.endsWith("/runs")) return settlement.promise;
  };
  await click("Send");
  await waitFor(() => expect(setupRuns().pending).toMatchObject([{ run: row.id }]));
  expect(screen.queryByText("Add credit")).toBeNull();
  expect(reload).toHaveBeenCalledOnce();
  const failed = { ...row, status: "failed", error: { code: "monthly_cap_exceeded", message: "cap" } };
  data[row.sessionId].push(failed);
  extra = () => undefined;
  settlement.resolve(json({ runs: data[row.sessionId] }));
  await screen.findByText("Add credit");
  expect(screen.getByDisplayValue("details?")).toBeTruthy();
  expect(reload).toHaveBeenCalledTimes(2);
  expect(setupRuns().success).toBeUndefined();
});
it("checks scope, helpers and malformed records", () => {
  recordHelper("agt_h", true);
  const items = [agent("demo", { id: "agt_h", createdAt: 1, updatedAt: 4 })];
  expect(established(items)).toBe(false);
  expect(codeAgent(items)).toBeUndefined();
  setSetupAccount("next", "newScope");
  localStorage.setItem("camelrun:get-started:newScope", JSON.stringify({ step: "demo", starter: { agentId: "../../" } }));
  expect(isHelper("agt_h")).toBe(false);
  expect(readGetStarted()).toEqual({});
});
it("resolves existing target and opens curl", async () => {
  sessions = [{ key: "sample", id: "agt_real", agent: "user-built" }];
  page("start=code&agent=sample");
  await screen.findByRole("tab", { name: "curl", selected: true });
  expect(document.querySelector("pre")!.textContent).toContain("/v2/agents/sample/runs");
});
it.each(['a"; echo invalid', "../private", "$(echo test)", "a\\b", "\n'", "..", "a\u0000b"])(
  "never copies unresolved input %j",
  async (input) => {
    page("start=code&agent=" + encodeURIComponent(input));
    await screen.findByText("We couldn't find that agent. It may have been deleted.");
    expect(screen.getByRole("heading", { name: "Call an agent from code" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Get started" }).getAttribute("href")).toBe("/console/start");
    expect(screen.getByRole("link", { name: "See your agents" }).getAttribute("href")).toBe("/console/agents");
    expect(screen.queryByRole("tab", { name: "curl" })).toBeNull();
    expect(screen.queryByRole("button", { name: /copy/i })).toBeNull();
    expect(JSON.stringify(events())).not.toContain(JSON.stringify(input));
  },
);
it("waits for handoff, ignores helpers and handles 429", async () => {
  let polls = 0;
  extra = (url) =>
    url.startsWith("/console/v3/sessions?") && ++polls === 1
      ? json({}, { status: 429, headers: { "Retry-After": "9" } })
      : undefined;
  index.agents = [agent("existing", { id: "agt_existing", createdAt: Date.now() })];
  page("step=claude");
  const button = await screen.findByRole("button", { name: "I've connected it" });
  vi.useFakeTimers();
  recordHelper("agt_reader", false);
  await act(() => vi.advanceTimersByTimeAsync(4000));
  expect(polls).toBe(0);
  fireEvent.click(button);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(polls).toBe(1);
  expect(readGetStarted().handoff?.known).toEqual(["agt_existing"]);
  expect(calls.find((c) => c.url.startsWith("/console/v3/sessions?"))?.url).toContain("limit=12");
  sessions = [
    { id: "agt_existing", key: "existing", createdAt: Date.now() },
    { id: "agt_old", key: "old", createdAt: 1 },
    { id: "agt_reader", key: "site-reader", createdAt: Date.now() },
    { id: "agt_mcp", key: "mcp", createdAt: Date.now() + 2 },
  ];
  data.agt_mcp = [job("run_mcp", "agt_mcp")];
  await act(() => vi.advanceTimersByTimeAsync(8000));
  expect(polls).toBe(1);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(polls).toBe(2);
  expect(setupRuns().success?.run).toBe("run_mcp");
  expect(track("step_done", "agent_arrived")).toMatchObject([{ option: "claude" }]);
  expect(track("step_done", "first_job")).toMatchObject([{ option: "claude" }]);
  expect(track("view", "setup_done")).toMatchObject([{ option: "claude" }]);
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(polls).toBe(2);
});
it("gates an unfunded member even on enter", async () => {
  history.replaceState(null, "", "/console/start?step=website");
  render(<Harness money={{ ...billing, starterCreditUsd: 0 }} admin={false} />);
  await fill("Your website", "example.org");
  expect(screen.getByText(/until an admin adds more/)).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
  fireEvent.submit(screen.getByLabelText("Your website").closest("form")!);
  expect(calls.filter((c) => c.method === "PUT").length).toBe(0);
});
it("reports the new code target even when the run was refused before admission", async () => {
  sessions = [{ id: "agt_new", key: "my-first-agent", createdAt: Date.now() + 1000 }];
  page("start=code");
  await screen.findByText("Waiting for a run from your code…");
  await waitFor(() => expect(setupRuns().arrived).toBe("code"));
  expect(track("step_done", "agent_arrived")).toMatchObject([{ option: "code", progress: 2 }]);
  expect(track("step_done", "first_job")).toEqual([]);
  expect(setupRuns().success).toBeUndefined();
  expect(reload).not.toHaveBeenCalled();
});

it("accepts only the intended new code run", async () => {
  sessions = [
    { id: "agt_correct", key: "target" },
    { id: "agt_unrelated", key: "else" },
  ];
  data.agt_correct = [
    { ...job("run_old", "agt_correct"), startedAt: 1 },
    { ...job("run_right", "agt_correct"), startedAt: Date.now() + 200 },
  ];
  data.agt_unrelated = [{ ...job("run_other", "agt_unrelated"), startedAt: Date.now() + 100 }];
  page("start=code&agent=target");
  await waitFor(() => expect(setupRuns().success?.run).toBe("run_right"));
  expect(reload).toHaveBeenCalledOnce();
  expect(track("step_done", "first_job")).toMatchObject([{ option: "code" }]);
  expect(track("view", "setup_done")).toMatchObject([{ option: "code" }]);
  expect(screen.getByRole("link", { name: "Open agent" }).getAttribute("href")).toBe("/console/sessions/agt_correct");
});
it("pauses detection and slows down at 2 minutes, stops at 30", async () => {
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const polls = () => calls.filter((c) => c.url.startsWith("/console/v3/sessions?")).length;
  page("step=claude");
  const btn = await screen.findByRole("button", { name: "I've connected it" });
  vi.useFakeTimers();
  fireEvent.click(btn);
  await act(() => vi.advanceTimersByTimeAsync(6001));
  expect(polls()).toBe(3);
  visible.mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  await act(() => vi.advanceTimersByTimeAsync(119000));
  expect(polls()).toBe(3);
  visible.mockReturnValue("visible");
  fireEvent(document, new Event("visibilitychange"));
  await act(() => vi.advanceTimersByTimeAsync(9999));
  expect(polls()).toBe(4);
  await act(() => vi.advanceTimersByTimeAsync(5));
  expect(polls()).toBe(5);
  await act(() => vi.advanceTimersByTimeAsync(30 * 60000));
  const stopped = polls();
  expect(stopped).toBeGreaterThan(150);
  await act(() => vi.advanceTimersByTimeAsync(60000));
  expect(polls()).toBe(stopped);
  visible.mockRestore();
});
it.each([0, 1])("waits for billing, then defers a non-default model key to the server with %s infra credit", async (infraCreditUsd) => {
  history.replaceState(null, "", "/console/start?step=website");
  const view = render(<Harness money={null} />);
  await fill("Your website", "example.org");
  expect(screen.getByRole("button", { name: "Suggest agents" }).hasAttribute("disabled")).toBe(true);
  extra = (url) => (url === "/console/v2/providers" ? json({ providers: [{ provider: "openai" }] }) : undefined);
  const funded = { ...billing, starterCreditUsd: 0, infraCreditUsd, defaultModel: "azure/mock" };
  view.rerender(<Harness money={funded} />);
  denied = !infraCreditUsd;
  await click("Suggest agents");
  await screen.findByText(denied ? "Add credit" : "Pick one to build");
  expect(calls.filter(c => c.url.endsWith("/messages"))).toHaveLength(1);
  if (denied) expect(screen.getByDisplayValue("example.org")).toBeTruthy();
});
it("retries the same built session after a refused first run", async () => {
  page("step=website");
  await fill("Your website", "example.org");
  await click("Suggest agents");
  let rejected = false;
  extra = (url) => {
    if (rejected || !url.endsWith("/agt_one/messages")) return;
    rejected = true;
    const row = job("run_rejected", "agt_one", "failed");
    data["agt_one"] = [row];
    return json(row);
  };
  await click(/^One/);
  await screen.findByText("Stopped");
  expect(setupRuns().success).toBeUndefined();
  await click("Try again");
  await screen.findByText("First job done");
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(3);
  expect(setupRuns().success?.session).toBe("agt_one");
  expect(track("action", "first_run_finished").map((e) => e.option)).toEqual(["failed", "completed"]);
  expect(setupRuns().pending).toHaveLength(0);
});
it("shows a cancelled code call and recognizes the later retry on that target", async () => {
  sessions = [{ id: "agt_retry", key: "target" }];
  data.agt_retry = [{ ...job("run_cancelled", "agt_retry", "cancelled"), startedAt: Date.now() + 200 }];
  page("start=code&agent=target");
  await screen.findByText("Cancelled");
  expect(setupRuns().success).toBeUndefined();
  expect(screen.getByText("This run was stopped before it finished.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.getByRole("link", { name: "Open agent" }).getAttribute("href")).toBe("/console/sessions/agt_retry");
  expect(track("action", "first_run_finished")).toMatchObject([{ option: "cancelled" }]);
  data.agt_retry.push({ ...job("run_second", "agt_retry"), startedAt: Date.now() + 300 });
  await waitFor(() => expect(setupRuns().success?.run).toBe("run_second"), { timeout: 6800 });
  expect(setupRuns().pending).toHaveLength(0);
}, 9000);

it("resumes a lost build response after a different suggestion fails, with one paid run and no repeated creation", async () => {
  page("step=website");
  await fill("Your website", "example.org");
  await click("Suggest agents");
  const accepted = new Map<string, Row>();
  extra = (url, body) => {
    if (url.endsWith("/agt_two/messages")) return json({ error: { message: "Second refused" } }, { status: 400 });
    if (!url.endsWith("/agt_one/messages")) return;
    const replay = accepted.get(body.idempotencyKey);
    if (replay) return json(replay);
    const row = job("run_paid", "agt_one");
    (data.agt_one ??= []).push(row);
    accepted.set(body.idempotencyKey, row);
    throw new TypeError("lost response");
  };
  await click(/^One/);
  await waitFor(() => expect(accepted.size).toBe(1));
  expect(readGetStarted().attempts?.build?.[0]?.session).toEqual({ key: "one", id: "agt_one" });
  expect(setupRuns().success).toBeUndefined();
  await click(/^Two/);
  await screen.findByText(/Second refused/);
  await click(/^One/);
  await screen.findByText("First job done");
  expect(calls.filter((c) => c.url.endsWith("/agt_one/messages"))).toHaveLength(2);
  expect(calls.filter((c) => c.method === "PUT").map(c => c.url.split("/").pop())).toEqual(["site-reader", "one", "one", "two", "two"]);
  expect(readGetStarted().attempts?.build?.map(row => row.session?.key)).toEqual(["two"]);
  expect(accepted.size).toBe(1);
  expect([...accepted.keys()][0]).toBeTruthy();
  expect(setupRuns().success?.run).toBe("run_paid");
});

it.each([{ starterCreditUsd: 0 }, { starterCreditUsd: 0, monthSpendUsd: 20 }])(
  "blocks an admin before creating a paid demo with %j",
  async (limits) => {
    history.replaceState(null, "", "/console/start?step=demo");
    render(<Harness money={{ ...billing, ...limits }} />);
    await fill("Website", "example.org");
    await screen.findByRole("link", { name: "Add credit" });
    const models = screen.getByRole("link", { name: "use your own model key" });
    expect(models.parentElement!.textContent).toBe("or use your own model key");
    expect(models.getAttribute("href")).toBe("/console/models");
    fireEvent.submit(screen.getByLabelText("Website").closest("form")!);
    expect(screen.getByDisplayValue("example.org")).toBeTruthy();
    expect(calls.some((c) => c.method === "PUT" || c.url.endsWith("/messages"))).toBe(false);
  },
);

it("lets the server enforce a monthly cap on funded accounts and retains the sentence after a 402", async () => {
  extra = (url) =>
    url.endsWith("/messages")
      ? json({ error: { code: "monthly_cap_exceeded", message: "private_failure" } }, { status: 402 })
      : undefined;
  history.replaceState(null, "", "/console/start?step=website&via=coding");
  render(<Harness money={{ ...billing, monthSpendUsd: billing.monthlyCapUsd }} />);
  await fill("Or say what you want in a sentence.", "private_sentence");
  await click("Build it");
  await screen.findAllByText("Add credit");
  expect(screen.getByDisplayValue("private_sentence")).toBeTruthy();
  expect(reload).toHaveBeenCalledOnce();
  expect(track("text", "sentence_used")).toMatchObject([{ value: "private_sentence".length }]);
  expect(JSON.stringify(events())).not.toContain("private_");
  expect(setupRuns().success).toBeUndefined();
});

it("builds one agent from a sentence across billing changes and remounts", async () => {
  const view = page("step=website&via=chat");
  await fill("Or say what you want in a sentence.", "private_goal");
  await click("Build it");
  await screen.findByText("First job done");
  view.rerender(
    <StrictMode>
      <Harness money={{ ...billing, balanceUsd: 1 }} />
    </StrictMode>,
  );
  expect(setupRuns().helpers).toEqual(["agt_sentence-writer"]);
  expect(setupRuns().success).toMatchObject({ session: "agt_report", run: "run_agt_report0", origin: "sentence" });
  expect(track("step_done", "first_job")).toMatchObject([{ option: "sentence" }]);
  expect(track("view", "setup_done")).toMatchObject([{ option: "sentence" }]);
  view.unmount();
  page("step=website&via=chat");
  await screen.findByText("First job done");
  expect(calls.filter((c) => c.url.includes("definitions"))).toHaveLength(1);
  expect(calls.filter((c) => c.url.endsWith("/messages"))).toHaveLength(2);
  expect(track("step_done", "first_job")).toHaveLength(1);
  expect(track("action", "first_run_finished")).toHaveLength(1);
  expect(reload).toHaveBeenCalledTimes(2);
});

it("tracks a repo submission without recording the URL or counting the reader as setup", async () => {
  page("step=website&via=coding");
  await fill("A website or a public GitHub repo", "github.com/private_org/project");
  await click("Suggest agents");
  await screen.findByText("Pick one to build");
  expect(track("action", "website_submitted")).toMatchObject([{ option: "repo" }]);
  expect(JSON.stringify(events())).not.toMatch(/github|private_org|project/);
  expect(setupRuns().arrived).toBeUndefined();
  expect(setupRuns().success).toBeUndefined();
});

it("preserves the demo conversation and reports question source and ordinal, never the questions", async () => {
  const view = page("step=first");
  await click(/^Show me a demo/);
  await fill("Website", "example.org");
  await click("Start");
  await click("Where are the plans?");
  await screen.findByText("Answer");
  expect(screen.getByText("Opening").tagName).toBe("STRONG");
  expect(screen.getAllByText("$0.05").length).toBeGreaterThan(0);
  await fill("Message example-guide", "private_query");
  const box = screen.getByLabelText("Message example-guide");
  fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
  expect(calls.filter((c) => c.url.endsWith("/messages"))).toHaveLength(2);
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(3));
  expect(track("choice", "first_choice")).toMatchObject([{ option: "demo" }]);
  expect(track("action", "demo_started")).toMatchObject([{ option: "website" }]);
  expect(track("action", "demo_question")).toMatchObject([
    { option: "suggested", value: 1 },
    { option: "typed", value: 2 },
  ]);
  expect(track("view", "demo")).toHaveLength(1);
  expect(track("step_open", "demo")).toHaveLength(1);
  expect(track("step_done", "first_job")).toHaveLength(0);
  expect(track("action", "first_run_finished")).toHaveLength(0);
  expect(JSON.stringify(events())).not.toMatch(/private_query|plans|example/);
  expect(setupRuns().success).toBeUndefined();
  view.unmount();
  page("");
  await screen.findByText("private_query");
  await waitFor(() => expect(screen.getAllByText("Answer")).toHaveLength(2));
  expect(calls.filter((c) => c.url.endsWith("/messages"))).toHaveLength(3);
});

it("quotes the verified key and prompt independently of the canonical id", () => {
  const prompt = 'It\'s "ready".\n$(echo bad)';
  const code = snippets("https://example.org", undefined, { key: "id/'?#", id: "agt_canonical", prompt });
  for (const snippet of [code.curl, code.python, code.typescript]) {
    expect(snippet).toContain("/v2/agents/id%2F%27%3F%23/runs");
    expect(snippet).not.toContain("agt_canonical");
  }
  expect(code.curl).toContain("It'\\''s");
  expect(code.typescript).toContain(JSON.stringify(prompt));
  expect(code.python).toContain(JSON.stringify(prompt));
});

it("tracks the coding path, snapshots on copy and shows Nothing yet after four minutes", async () => {
  const user = userEvent.setup();
  const view = page("step=first");
  await click(/^Build my first agent/);
  await click(/^Claude Code/);
  await click("I've connected it");
  expect(readGetStarted().handoff?.since).toBeUndefined();
  index.agents = [agent("existing", { id: "agt_existing", createdAt: Date.now() })];
  view.rerender(
    <StrictMode>
      <Harness />
    </StrictMode>,
  );
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  await user.click(await screen.findByRole("button", { name: "Copy prompt" }));
  expect(readGetStarted().handoff?.known).toEqual(["agt_existing"]);
  expect(track("choice", "first_choice")).toMatchObject([{ option: "build" }]);
  expect(track("choice", "where_ai")).toMatchObject([{ option: "claude_code" }]);
  expect(
    events()
      .filter((e) => e.type === "view")
      .map((e) => [e.target, e.option]),
  ).toEqual([
    ["get_started", "start"],
    ["first", undefined],
    ["where", undefined],
    ["handoff", "claude_code"],
  ]);
  expect(
    events()
      .filter((e) => e.type === "step_open")
      .map((e) => e.target),
  ).toEqual(["connect", "prompt"]);
  for (const id of ["connected_clicked", "prompt_copied"])
    expect(track("action", id)).toMatchObject([{ option: "claude_code" }]);
  expect(setupRuns().success).toBeUndefined();
  expect(screen.queryByText(/Nothing yet/)).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(239000));
  expect(screen.queryByText(/Nothing yet/)).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.getByText(/Nothing yet/)).toBeTruthy();
});

it("tracks plan choices, opening ChatGPT and the switch to build here", async () => {
  page("step=chatgpt");
  await click("Free, Go, Plus or Pro");
  await click("Business, Enterprise or Edu");
  await click("I've connected it");
  const link = await screen.findByRole("link", { name: /Open ChatGPT/ });
  link.addEventListener("click", (e) => e.preventDefault());
  fireEvent.click(link);
  await click("Do it here instead");
  await screen.findByLabelText("Your website");
  expect(track("choice", "chatgpt_plan").map((e) => e.option)).toEqual(["personal", "business"]);
  expect(track("action", "open_ai")).toMatchObject([{ option: "chatgpt" }]);
  expect(track("action", "do_it_here")).toMatchObject([{ option: "chatgpt" }]);
  expect(setupRuns().success).toBeUndefined();
});

it("coalesces concurrent first submissions before either PUT returns", async () => {
  const funding = { ready: true, settled: async () => {}, submit: <T,>(work: (b: Billing) => Promise<T>) => work(billing) };
  const start = () => submit(funding, "site", { base: "site-reader", instructions: "Read the site." }, "Read it");
  const [first, second] = await Promise.all([start(), start()]);
  expect(first).toEqual(second);
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  expect(calls.filter((c) => c.url.endsWith("/messages"))).toHaveLength(1);
  expect(setupRuns().helpers).toEqual([first.id]);
});

it("does not mistake a code run against a demo guide for setup", async () => {
  recordHelper("agt_guide", true);
  sessions = [{ id: "agt_guide", key: "example-guide" }];
  data.agt_guide = [{ ...job("run_demo", "agt_guide"), startedAt: Date.now() + 500 }];
  page("start=code&agent=example-guide");
  await screen.findByRole("link", { name: "Open agent" });
  expect(setupRuns().success).toBeUndefined();
  expect(track("step_done", "agent_arrived")).toHaveLength(0);
  expect(track("action", "first_run_finished")).toHaveLength(0);
  expect(track("view", "setup_done")).toHaveLength(0);
});

it("pairs one entry and leave per visit when returning in the same tab", async () => {
  for (const step of ["first", "where"]) {
    const view = page("step=" + step);
    await act(async () => view.unmount());
  }
  const visits = new Map<string, string[]>();
  for (const { body } of calls.filter((c) => c.url.endsWith("/onboarding/events"))) {
    const id = body.visit!;
    const markers = body.events.map((e) => e.target).filter((name) => name === "get_started" || name === "leave");
    visits.set(id, [...(visits.get(id) ?? []), ...markers]);
  }
  expect([...visits.values()]).toEqual([
    ["get_started", "leave"],
    ["get_started", "leave"],
  ]);
});

it("stops handoff reads on navigation, including a scheduled retry", async () => {
  const view = page("step=claude");
  const button = await screen.findByRole("button", { name: "I've connected it" });
  vi.useFakeTimers();
  fireEvent.click(button);
  await act(() => vi.advanceTimersByTimeAsync(1));
  view.unmount();
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(calls.filter((c) => c.url.startsWith("/console/v3/sessions?"))).toHaveLength(1);
});

it("keeps both forms and one credit notice until billing refreshes on focus", async () => {
  history.replaceState(null, "", "/console/start?step=website&via=chat");
  const view = render(<Harness money={{ ...billing, starterCreditUsd: 0 }} />);
  await fill("Your website", "example.org");
  await fill("Or say what you want in a sentence.", "watch the news");
  expect(screen.getAllByText("You're out of credit.")).toHaveLength(1);
  const link = screen.getByRole("link", { name: "Add credit" });
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("href")).toBe("/console/settings/billing?add=credit");
  for (const name of ["Suggest agents", "Build it"]) {
    expect(screen.getByRole("button", { name }).hasAttribute("disabled")).toBe(true);
  }
  fireEvent(window, new Event("focus"));
  expect(reload).toHaveBeenCalledOnce();
  view.rerender(<Harness />);
  expect(screen.queryByText("Add credit")).toBeNull();
  expect(screen.getByDisplayValue("example.org")).toBeTruthy();
  expect(screen.getByDisplayValue("watch the news")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Build it" }).hasAttribute("disabled")).toBe(false);
});

function stopNext(session: string, code: string) {
  extra = (url) => {
    if (!url.endsWith("/" + session + "/messages")) return;
    extra = () => undefined;
    const row = { ...job("run_stopped", session, "failed"), error: { code, message: "internal detail" } };
    data[session] = [row];
    return json(row);
  };
}

it.each(["timeout", "other"])(
  "retries the original reader and schema after %s",
  async (code) => {
    stopNext("agt_site-reader", code);
    page("step=website");
    await fill("Your website", "example.org");
    await click("Suggest agents");
    await screen.findByText("Stopped before reading any pages");
    expect(screen.getByRole("alert").textContent).toContain("Couldn't finish reading example.org.");
    expect(screen.getByRole("alert").textContent!.includes("The site took too long to answer.")).toBe(
      code === "timeout",
    );
    expect(screen.queryByText(/internal detail|15 seconds/)).toBeNull();
    expect(screen.queryByLabelText("Your website")).toBeNull();
    expect(screen.getByRole("button", { name: "Use another site" })).toBeTruthy();
    await click("Try again");
    await screen.findByText("Pick one to build");
    const messages = calls.filter((c) => c.url.endsWith("/agt_site-reader/messages"));
    expect(messages).toHaveLength(2);
    expect(messages[1].body.prompt).toBe(messages[0].body.prompt);
    expect(messages[1].body.outputSchema).toEqual(messages[0].body.outputSchema);
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  },
);

it("opens one empty focused field and hides the failed reader's actions when switching sites", async () => {
  stopNext("agt_site-reader", "timeout");
  page("step=website");
  await fill("Your website", "example.org");
  await click("Suggest agents");
  await click("Use another site");
  const field = screen.getByLabelText("Your website") as HTMLInputElement;
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe("");
  expect(field.placeholder).toBe("yoursite.com");
  expect(screen.getByRole("alert").textContent).toBe("Couldn't finish reading example.org. The site took too long to answer.");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Use another site" })).toBeNull();
  await fill("Your website", "different.org");
  await click("Suggest agents");
  await screen.findByText("Pick one to build");
  const messages = calls.filter((c) => c.url.endsWith("/messages"));
  expect(messages).toHaveLength(2);
  expect(messages[1].body.prompt).toContain("https://different.org");
  expect(messages[1].body.prompt).not.toContain("example.org");
});

it("keeps punctuation flush with file names without trimming ordinary inline code", () => {
  const { container } = render(<AgentMarkdown text="See `pricing.csv` . Then `report.pdf`, or `npm run` ." />);
  expect(container.textContent).toBe("See pricing.csv. Then report.pdf, or npm run .");
});

it("opens an external handoff instead of replaying the prompt without its spending limit", async () => {
  const prompt = "Read this carefully. ".repeat(10) + "Then report.";
  const failed = { ...job("run_failed", "agt_replay", "failed"), title: prompt.slice(0, 120) };
  sessions = [{ id: "agt_replay", key: "replay", agent: "reporter" }];
  data.agt_replay = [failed];
  writeGetStarted(() => ({
    step: "claude",
    handoff: { tool: "claude", known: [], open: 0, agentId: "agt_replay", runId: failed.id },
  }));
  extra = (url) =>
    url.includes("/events?")
      ? json({
          events: [{ seq: 1, runId: failed.id, type: "run_started", createdAt: 1, data: { prompt, spendLimitUsd: 0.1 } }],
          nextAfter: 1,
        })
      : undefined;
  page("step=claude");
  await screen.findByText("It stopped before finishing.");
  await screen.findByText(prompt);
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.getByRole("link", { name: "Open agent" }).getAttribute("href")).toBe("/console/agents/reporter");
  expect(calls.some(c => c.method === "PUT" || c.url.endsWith("/messages"))).toBe(false);
});

it("keeps the suggested agent and its task, and never resubmits while unfunded", async () => {
  const view = page("step=website");
  await fill("Your website", "example.org");
  await click("Suggest agents");
  stopNext("agt_one", "insufficient_credits");
  await click(/^One/);
  await screen.findByText("You're out of credit. Your agent is saved.");
  view.rerender(
    <StrictMode>
      <Harness money={{ ...billing, starterCreditUsd: 0 }} />
    </StrictMode>,
  );
  expect(screen.queryByText("Pick another")).toBeNull();
  expect(screen.getByText("First task")).toBeTruthy();
  expect(screen.getByText(/Suggested from/)).toBeTruthy();
  expect(screen.queryByText(/real camelRun agent/)).toBeNull();
  const count = calls.length;
  await click("Try again");
  expect(calls).toHaveLength(count);
  view.rerender(
    <StrictMode>
      <Harness money={{ ...billing, balanceUsd: 4 }} />
    </StrictMode>,
  );
  await screen.findByText("Pick another");
  await click("Try again");
  await screen.findByText("First job done");
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(3);
  const bodies = calls.filter((c) => c.url.endsWith("/agt_one/messages")).map((c) => c.body);
  expect(bodies.map((b) => b.prompt)).toEqual(["Task", "Task"]);
  expect(bodies[0].idempotencyKey).not.toBe(bodies[1].idempotencyKey);
});

it("retries the same guide without losing its focus or minting a new helper", async () => {
  const view = page("step=demo");
  await fill("Website", "example.org");
  expect(screen.queryByText(/about a minute/)).toBeNull();
  await click(/Anything to focus on/);
  await fill("Anything to focus on", "shipping policy");
  stopNext("agt_example-guide", "monthly_cap_exceeded");
  await click("Start");
  await screen.findByText("Stopped before reading any pages");
  expect(screen.queryByText(/up to 40 pages|about a minute/)).toBeNull();
  await click("Try again");
  expect(calls.filter((c) => c.url.endsWith("/messages"))).toHaveLength(1);
  view.rerender(
    <StrictMode>
      <Harness money={{ ...billing, monthSpendUsd: billing.monthlyCapUsd }} />
    </StrictMode>,
  );
  // After the cap resets, the account can have exactly the original balance.
  view.rerender(
    <StrictMode>
      <Harness />
    </StrictMode>,
  );
  await click("Try again");
  await screen.findByLabelText("Message example-guide");
  expect(readGetStarted().demo?.focus).toBe("shipping policy");
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  const messages = calls.filter((c) => c.url.endsWith("/agt_example-guide/messages"));
  expect(messages).toHaveLength(2);
  expect(messages[1].body.prompt).toBe(messages[0].body.prompt);
  expect(setupRuns().success).toBeUndefined();
});

it("replays a failed sentence on the same writer and builds it just once", async () => {
  stopNext("agt_sentence-writer", "model_error");
  page("step=website&via=chat");
  await fill("Or say what you want in a sentence.", "Send news");
  await click("Build it");
  await screen.findByText("It stopped before finishing.");
  await click("Try again");
  await screen.findByText("First job done");
  expect(calls.filter((c) => c.url.endsWith("/agt_sentence-writer/messages"))).toHaveLength(2);
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(3);
  expect(calls.filter((c) => c.url.endsWith("/agt_report/messages"))).toHaveLength(1);
});

it("keeps the composer draft and disables Send without duplicate notices", async () => {
  const view = page("step=demo");
  await fill("Website", "example.org");
  await click("Start");
  await fill("Message example-guide", "what else?");
  view.rerender(
    <StrictMode>
      <Harness money={{ ...billing, starterCreditUsd: 0 }} />
    </StrictMode>,
  );
  expect(await screen.findAllByText("You're out of credit.")).toHaveLength(1);
  expect(screen.getByRole("alert").classList.contains("w-full")).toBe(true);
  expect(screen.getByRole("link", { name: "use your own model key" }).getAttribute("href")).toBe("/console/models");
  expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByDisplayValue("what else?")).toBeTruthy();
  fireEvent.keyDown(screen.getByDisplayValue("what else?"), { key: "Enter" });
  expect(calls.filter((c) => c.url.endsWith("/messages"))).toHaveLength(1);
});

it.each(["focus", "Check again"])(
  "restarts a stopped watch on %s without dropping arrivals in the gap",
  async (trigger) => {
    page("step=claude");
    const connect = await screen.findByRole("button", { name: "I've connected it" });
    vi.useFakeTimers();
    fireEvent.click(connect);
    await act(() => vi.advanceTimersByTimeAsync(1800000));
    expect(screen.getByText("Stopped checking")).toBeTruthy();
    expect(screen.getByText("Paused after 30 minutes.")).toBeTruthy();
    expect(screen.getByText(/Nothing yet\? Claude/)).toBeTruthy();
    const polls = () => calls.filter((c) => c.url.startsWith("/console/v3/sessions?")).length;
    const count = polls();
    const since = readGetStarted().handoff?.since;
    await act(() => vi.advanceTimersByTimeAsync(60000));
    expect(polls()).toBe(count);
    if (trigger === "focus") fireEvent(window, new Event("focus"));
    else fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(polls()).toBe(count + 1);
    expect(readGetStarted().handoff?.since).toBe(since);
    expect(screen.queryByText("Stopped checking")).toBeNull();
    sessions = [{ id: "agt_in_gap", key: "in-gap", createdAt: Date.now() - 5000 }];
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(polls()).toBe(count + 2);
    expect(readGetStarted().handoff?.agentId).toBe("agt_in_gap");
  },
);

it("uses the verified key even for an id lookup, and the id alone for a keyless session", async () => {
  sessions = [{ key: "author-event-scout", id: "agt_real" }];
  const view = page("start=code&agent=agt_real");
  await screen.findByRole("tab", { name: "curl" });
  expect(document.querySelector("pre")!.textContent).toContain("/v2/agents/author-event-scout/runs");
  view.unmount();
  sessions = [{ key: "", id: "agt_keyless" }];
  page("start=code&agent=agt_keyless");
  await screen.findByRole("tab", { name: "curl" });
  expect(document.querySelector("pre")!.textContent).toContain("/v2/agents/agt_keyless/runs");
});

it.each([
  ["website", "Your website", "Suggest agents"],
  ["demo", "Website", "Start"],
])("keeps the %s destination and drops signed URL data from every retry record", async (step, label, button) => {
  denied = true;
  const view = page("step=" + step);
  const site = "www.example.org:8443/docs";
  await fill(label, "https://" + site + "/?signature=private-signature#private-fragment");
  await click(button);
  await screen.findByText("Add credit");
  const message = calls.find(c => c.url.endsWith("/messages"))!;
  expect(message.body.prompt).toContain(step === "website" ? "https://" + site : site);
  expect(JSON.stringify(calls.filter(c => c.method === "PUT" || c.url.endsWith("/messages")))).not.toMatch(/private-signature|private-fragment/);
  expect(JSON.stringify(localStorage)).not.toMatch(/private-signature|private-fragment/);
  view.unmount();
  page("step=" + step);
  expect(await screen.findByDisplayValue(site)).toBeTruthy();
  denied = false;
  await click(button);
  expect(calls.filter(c => c.method === "PUT")).toHaveLength(1);
  expect(calls.filter(c => c.url.endsWith("/messages")).map(c => c.body)).toEqual([message.body, message.body]);
});

it.each(["demo", "sentence"] as const)("retains independent %s retries when alternating targets", async action => {
  const funding = { ready: true, settled: async () => {}, submit: <T,>(work: (b: Billing) => Promise<T>) => work(billing) };
  const start = (name: string) => submit(funding, action,
    { base: name, instructions: "Read " + name }, "Report on " + name);
  denied = true;
  await expect(start("one")).rejects.toMatchObject({ status: 402 });
  await expect(start("two")).rejects.toMatchObject({ status: 402 });
  denied = false;
  await start("one");
  await start("two");
  expect(calls.filter(c => c.method === "PUT")).toHaveLength(2);
  const messages = calls.filter(c => c.url.endsWith("/messages"));
  expect(messages.slice(2).map(c => [c.url, c.body])).toEqual(messages.slice(0, 2).map(c => [c.url, c.body]));
  expect(messages[0].body.idempotencyKey).not.toBe(messages[1].body.idempotencyKey);
  expect(readGetStarted().attempts?.[action]).toBeUndefined();
});

it("resyncs the writer on mount and focus without reviving a build claimed while away", async () => {
  const starter = { agentId: "writer", runId: "writer_run", sentence: { text: "Report", runId: "writer_run" } };
  data.writer = [job("writer_run", "writer", "completed", "NAME: Report\nINSTRUCTIONS: Write a report\nFIRST TASK: Report")];
  writeGetStarted(() => ({ step: "website", starter }));
  const away = page("step=demo");
  await screen.findByLabelText("Website");
  away.unmount();
  const key = "camelrun:get-started:acct" + account;
  const claimed = { ...starter, sentence: { ...starter.sentence, started: true, claim: "other_tab" } };
  localStorage.setItem(key, JSON.stringify({ step: "website", starter: claimed }));
  const view = page("step=where");
  await screen.findByText("Where do you use AI today?");
  view.unmount();
  page("step=website");
  await screen.findByDisplayValue("Report");
  const built = { agentId: "agt_built", key: "built", runId: "built_run", asked: [], draft: suggestions[0] };
  data.agt_built = [job("built_run", built.agentId)];
  localStorage.setItem(key, JSON.stringify({ step: "website", starter: { ...claimed, built } }));
  fireEvent(window, new Event("focus"));
  await screen.findByText("First job done");
  expect(calls.some(c => c.method === "PUT" || c.url.endsWith("/messages"))).toBe(false);
});

it("rechecks sentence ownership immediately before the paid request after provisioning", async () => {
  const provision = Promise.withResolvers<Response>();
  extra = url => url.endsWith("/agents/report") ? provision.promise : undefined;
  page("step=website&via=chat");
  await fill("Or say what you want in a sentence.", "Report");
  await click("Build it");
  await waitFor(() => expect(calls.some(c => c.url.endsWith("/agents/report"))).toBe(true));
  const state = readGetStarted();
  expect(state.starter!.sentence!.claim).toBeTruthy();
  state.starter!.sentence!.claim = "claimed_elsewhere";
  localStorage.setItem("camelrun:get-started:acct" + account, JSON.stringify(state));
  await act(async () => provision.resolve(json({ id: "agt_report" })));
  expect(readGetStarted().starter?.sentence?.claim).toBe("claimed_elsewhere");
  expect(calls.filter(c => c.url.endsWith("/messages")).map(c => c.url)).toEqual(["/console/v3/sessions/agt_sentence-writer/messages"]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["sentence", "suggestion"])("locks both build paths while the %s submission is pending", async path => {
  page("step=website");
  await fill("Your website", "example.org");
  await click("Suggest agents");
  const sentence = await screen.findByPlaceholderText("Tell me when local news mentions us");
  fireEvent.change(sentence, { target: { value: "Report" } });
  const form = sentence.closest("form")!;
  const pending = Promise.withResolvers<Response>();
  extra = url => url.endsWith("/messages") ? pending.promise : undefined;
  await click(path === "sentence" ? "Build it" : /^One/);
  await waitFor(() => expect(calls.filter(c => c.url.endsWith("/messages"))).toHaveLength(2));
  expect(form.querySelector("button")!.disabled).toBe(true);
  for (const name of [/^One/, /^Two/, /^Three/]) {
    const button = screen.getByRole("button", { name });
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
  }
  fireEvent.submit(form);
  await act(async () => pending.resolve(json({ error: { message: "declined" } }, { status: 400 })));
  expect(calls.filter(c => c.url.endsWith("/messages"))).toHaveLength(2);
  expect(calls.filter(c => c.url.includes("/definitions/"))).toHaveLength(path === "sentence" ? 0 : 1);
  expect(screen.getByRole("button", { name: /^Two/ }).hasAttribute("disabled")).toBe(false);
  expect(form.querySelector("button")!.disabled).toBe(false);
});

it.each(["tab", "key step"])("follows the MCP agent created after opening it from the code %s", async from => {
  index.agents = [agent("known", { id: "agt_known", createdAt: Date.now() })];
  recordHelper("agt_reader", false);
  page(from === "tab" ? "start=code" : "step=code");
  const trigger = from === "tab" ? await screen.findByRole("tab", { name: "MCP" })
    : await screen.findByRole("button", { name: "Connect MCP instead" });
  vi.useFakeTimers();
  const before = Date.now();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  fireEvent.click(trigger);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByText("Waiting for a run over MCP…")).toBeTruthy();
  sessions = [
    { id: "agt_early", key: "my-first-agent", createdAt: before + 500 },
    { id: "agt_known", key: "known", createdAt: Date.now() },
    { id: "agt_reader", key: "site-reader", createdAt: Date.now() },
    { id: "agt_hello", key: "hello-world", createdAt: Date.now() + 1 },
  ];
  for (const row of sessions) data[row.id] = [job("run_" + row.id, row.id)];
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(setupRuns().success).toMatchObject({ session: "agt_hello", run: "run_agt_hello", origin: "code" });
  expect(screen.getByRole("link", { name: "Open agent" }).getAttribute("href")).toBe("/console/sessions/agt_hello");
  expect(readGetStarted().handoff).toBeUndefined();
  expect(calls.filter(c => c.url.endsWith("/runs")).every(c => c.url.includes("/agt_hello/"))).toBe(true);
  expect(track("step_done", "first_job")).toMatchObject([{ option: "code" }]);
});

it.each(["queued", "running", "input_required"])("polls %s status every ten visible seconds after a silent SSE reconnect", async status => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const reads = () => calls.filter(c => c.url.endsWith("/runs")).length;
  const row = job("r", "agt_site-reader", status);
  data[row.sessionId] = [row];
  extra = url => {
    if (url.includes("follow=1")) return new Promise<Response>(() => {});
    if (url.endsWith("/messages")) return json(row);
  };
  page("step=website");
  await fill("Your website", "example.org");
  vi.useFakeTimers();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Suggest agents" })));
  await act(() => vi.advanceTimersByTimeAsync(5001));
  visibility.mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  const hiddenReads = reads();
  await act(() => vi.advanceTimersByTimeAsync(25000));
  expect(reads()).toBe(hiddenReads);
  visibility.mockReturnValue("visible");
  await act(async () => fireEvent(document, new Event("visibilitychange")));
  const resumed = reads();
  await act(() => vi.advanceTimersByTimeAsync(9999));
  expect(reads()).toBe(resumed);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(reads()).toBe(resumed + 1);
  data[row.sessionId] = [{ ...row, status: "completed", output: { suggestions } }];
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(screen.getByText("Pick one to build")).toBeTruthy();
  const completed = reads();
  await act(() => vi.advanceTimersByTimeAsync(20000));
  expect(reads()).toBe(completed);
});

it("uses the legacy agent page for answering and opening both bound and unbound sessions", async () => {
  const me = { tenantId: "legacy" };
  localStorage.setItem("camelrun.preview:legacy", "off");
  consumePreview(me);
  try {
    const demo = { site: "example.org", agentId: "agt_guide", key: "example-guide", runId: "demo", asked: [] };
    writeGetStarted(() => ({ demo }));
    data.agt_guide = [job("demo", "agt_guide", "input_required")];
    const waiting = page("step=demo");
    expect((await screen.findByRole("link", { name: "Answer" })).getAttribute("href")).toBe("/console/agents/agt_guide");
    waiting.unmount();
    data.agt_guide = [job("demo", "agt_guide")];
    const result = page("step=demo");
    expect((await screen.findByRole("link", { name: "Open agent" })).getAttribute("href")).toBe("/console/agents/agt_guide");
    result.unmount();
    sessions = [{ id: "agt_code", key: "verified", agent: "definition" }];
    data.agt_code = [{ ...job("run_code", "agt_code"), startedAt: Date.now() + 500 }];
    page("start=code&agent=verified");
    expect((await screen.findByRole("link", { name: "Open agent" })).getAttribute("href")).toBe("/console/agents/agt_code");
  } finally {
    localStorage.removeItem("camelrun.preview:legacy");
    consumePreview(me);
  }
});

it("stops discovery when leaving the code MCP tab", async () => {
  page("start=code");
  const mcp = await screen.findByRole("tab", { name: "MCP" });
  vi.useFakeTimers();
  fireEvent.click(mcp);
  await act(() => vi.advanceTimersByTimeAsync(1));
  const polls = () => calls.filter(c => c.url.startsWith("/console/v3/sessions?")).length;
  expect(polls()).toBe(1);
  fireEvent.click(screen.getByRole("tab", { name: "curl" }));
  sessions = [{ id: "agt_other", key: "other", createdAt: Date.now() + 1 }];
  data.agt_other = [job("other", "agt_other")];
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(polls()).toBe(1);
  expect(setupRuns().success).toBeUndefined();
});

it("leaves an externally submitted credit failure to Open agent with no primary action", async () => {
  sessions = [{ id: "agt_external", key: "external" }];
  data.agt_external = [{
    ...job("external_run", "agt_external", "failed"),
    startedAt: Date.now() + 500,
    error: { code: "insufficient_credits", message: "no" },
  }];
  page("start=code&agent=external");
  const row = (await screen.findByText("You're out of credit. Your agent is saved.")).closest('[role="alert"]')!;
  expect(row.querySelector("button")).toBeNull();
  expect([...row.querySelectorAll("a")].map(link => link.textContent)).toEqual(["Open agent"]);
  expect(row.querySelector("a")!.pathname).toBe("/console/sessions/agt_external");
});

it("checks for actual model keys and rechecks them on focus before a follow-up", async () => {
  let providers = [{ provider: "firecrawl" }, { provider: "context" }];
  extra = url => url === "/console/v2/providers" ? json({ providers }) : undefined;
  writeGetStarted(() => ({
    handoff: { tool: "claude", known: [], open: 0, agentId: "agt_openai", runId: "first" },
  }));
  sessions = [{ id: "agt_openai", key: "openai-agent" }];
  data.agt_openai = [job("first", "agt_openai")];
  history.replaceState(null, "", "/console/start?step=claude");
  render(<Harness money={{ ...billing, starterCreditUsd: 0, infraCreditUsd: 1, defaultModel: "azure/mock" }} />);
  await fill("Message openai-agent", "Tell me more");
  await screen.findByText("Add credit");
  expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
  providers = [...providers, { provider: "openai" }];
  fireEvent(window, new Event("focus"));
  await click("Send");
  expect(calls.filter(c => c.url.endsWith("/agt_openai/messages")).map(c => c.body.prompt)).toEqual(["Tell me more"]);
});
