import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BillingContext } from "@/lib/billing-context";
import { ApiError } from "@/lib/client/request";
import type { Message, PersonDetail, Run, SessionDetail, SessionRun, SessionSchedule } from "@/lib/client/types";
import { navigate } from "@/lib/router";
import { SentRunScope, sentRunScope } from "@/pages/sessions/session/sent-runs";
import { sessionRunHref } from "@/pages/sessions/links";
import type { SessionConversationProps } from "@/pages/sessions/session/conversation";

const scope = sentRunScope({ tenantId: "team", accountId: "me" });
const storageKey = `camelrun.sent-runs.v2:${scope}:s1`;
const state = vi.hoisted(() => ({
  history: {} as { messages: Message[]; loading: boolean; hasEarlier: boolean; error?: { message: string } },
  runs: [] as Run[],
  records: [] as SessionRun[],
  person: undefined as PersonDetail | undefined,
  sessions: undefined as number | undefined,
  last7: undefined as { runs: number; spend: number } | undefined,
  calls: { loadEarlier: 0, reloadHistory: 0, reloadRuns: 0, person: [] as (string | undefined)[] },
}));
const setSessionModel = vi.hoisted(() => vi.fn());
const getSession = vi.hoisted(() => vi.fn());
const sendMessage = vi.hoisted(() => vi.fn());
const openDrawer = vi.hoisted(() => vi.fn());

vi.mock("@/lib/client/api", () => import("./finish-sessions-api"));
vi.mock("@/lib/client/sessions", () => ({
  sendMessage, setSessionModel, getSession,
  useSessionHistory: () => ({
    messages: state.history.messages, loading: state.history.loading, hasEarlier: state.history.hasEarlier,
    error: state.history.error,
    loadEarlier: async () => { state.calls.loadEarlier++; },
    reload: async () => { state.calls.reloadHistory++; },
  }),
  useSessionRuns: () => ({
    runs: state.runs, byId: new Map(state.runs.map(run => [run.id, run])), truncated: false, loading: false,
    reload: async () => { state.calls.reloadRuns++; },
  }),
  useSessionTotals: () => ({ ...(state.last7 && { last7: state.last7 }) }),
  usePersonSessions: () => state.sessions,
}));
vi.mock("@/pages/sessions/session/conversation/reads", () => ({
  usePersonDetail: (id?: string) => {
    state.calls.person.push(id);
    return { data: id ? state.person : undefined, loading: false };
  },
}));
vi.mock("@/lib/drawers", () => ({ openDrawer }));

const { SessionConversation } = await import("@/pages/sessions/session/conversation");

const dec12 = new Date(2026, 11, 12, 16, 2).getTime();
const today = new Date(2026, 11, 14, 15, 3).getTime();
const decisionTime = new Date(2026, 11, 14, 15, 6).getTime();
const msg = (seq: number, runId: string | null, role: Message["role"], at: number, fields: Partial<Message> = {}): Message =>
  ({ seq, runId, role, at, ...fields });

const messages: Message[] = [
  msg(1, "r1", "user", dec12, { text: "Has the refund gone through?" }),
  msg(2, "r1", "assistant", dec12 + 300, { toolCalls: [{ id: "c1", name: "get_order_status", args: { order_id: "48213" } }] }),
  msg(3, "r1", "tool", dec12 + 700, { toolResult: { callId: "c1", ok: true, text: "ok · order #48213" } }),
  msg(4, "r1", "assistant", dec12 + 800, { toolCalls: [{ id: "c2", name: "create_refund", args: { order_id: "48213" } }] }),
  msg(5, "r1", "tool", dec12 + 30_800, { toolResult: { callId: "c2", ok: false, text: "Timed out after 30s\nstack" } }),
  msg(6, "r1", "assistant", dec12 + 65_000, { text: "Your return arrived on **Dec 5**." }),
  msg(7, "r2", "user", today, { text: "Any news?" }),
  msg(8, "r2", "assistant", today + 1, { toolCalls: [{ id: "c3", name: "ask_human", args: { question: "Which order?" } }] }),
  msg(9, "r2", "tool", today + 60_000, { toolResult: { callId: "c3", ok: true, text: "#48213" } }),
  msg(10, "r2", "assistant", today + 61_000, { toolCalls: [{ id: "c4", name: "create_refund" }] }),
  msg(11, "r2", "tool", decisionTime, { toolResult: { callId: "c4", ok: false, text: "Denied" } }),
];
const run = (id: string, fields: Partial<Run>): Run => ({
  id, sessionId: "s1", sessionKey: "Ben Walsh", sessionDeleted: false, agent: "support-agent", actor: "Ben Walsh",
  personId: "usr_8812", goals: [], status: "completed", startedAt: dec12, endedAt: null, durationMs: null, model: "m",
  configHash: "c", billingMode: "platform", errorCode: null, providerError: null, failedTools: [], vmMs: 0, activeMs: 0,
  firstTokenMs: null, firstToolMs: null, toolStepCount: 0, toolErrorCount: 0, filesChangedCount: 0, experimentId: null,
  experimentArm: null, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ...fields,
});
const runs = [
  run("r1", { status: "failed", errorCode: "tool_error", durationMs: 65_000, costUsd: 0.0544 }),
  run("r2", { status: "cancelled", startedAt: today, durationMs: 200_000, toolStepCount: 2, costUsd: 0.01 }),
];
const records: SessionRun[] = [{
  id: "r2", sessionId: "s1", status: "cancelled", startedAt: today, endedAt: today + 45_000, actor: "Ben Walsh",
  idempotencyKey: null, text: "", output: null, batchedInto: null, toolSteps: [], filesChanged: [], error: null,
  usage: { inputTokens: 14, outputTokens: 6, costUsd: 0.0123, vmMs: 0 },
  inputs: [{ id: "i1", runId: "r2", stepId: "c4", kind: "approval", prompt: { tool: "create_refund" }, status: "denied", expiresAt: today }],
}];
const session = {
  id: "s1", key: "Ben Walsh", agent: "support-agent", createdAt: dec12 - 86_400_000, channel: { id: "ch", kind: "slack" },
  lastRun: { id: "r2", status: "cancelled", actor: "Ben Walsh", inputs: [] },
} as unknown as SessionDetail;

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("scrollBy", vi.fn());
  vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 11, 14, 15, 10).getTime());
  Object.assign(state, {
    history: { messages, loading: false, hasEarlier: false }, runs, records, sessions: 1, last7: { runs: 9, spend: 0.7 },
    person: { id: "usr_8812", aliases: ["Ben Walsh", "ben@example.com"], firstSeen: dec12 - 4 * 86_400_000, lastSeen: today,
      runsCount: 9, failedRunsCount: 1, goalHitsCount: 0, consoleUrl: null },
    calls: { loadEarlier: 0, reloadHistory: 0, reloadRuns: 0, person: [] },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sendMessage.mockReset();
  setSessionModel.mockReset();
  getSession.mockReset();
  localStorage.removeItem(storageKey);
  openDrawer.mockReset();
  history.replaceState(null, "", "/console/");
});

const conversation = (props: Partial<SessionConversationProps> = {}) => (
  <SessionConversation
    session={session} job={false} schedules={[]} refreshKey={0} waiting={false}
    records={{ data: state.records, loading: false }} sent={new Set()} onSent={vi.fn()} {...props}
  />
);
const show = (props?: Partial<SessionConversationProps>) => render(conversation(props), {
  wrapper: ({ children }) => <SentRunScope value={scope}>{children}</SentRunScope>,
});
const runSection = (id: string) => document.getElementById(id)!;

it("reads each run inline: what they asked, the steps, the reply, and how it ended", async () => {
  show();
  const first = within(runSection("r1"));
  expect(first.getByText("Ben")).toBeTruthy();
  expect(first.getByText("4:02 PM")).toBeTruthy();
  expect(first.getByText("Has the refund gone through?")).toBeTruthy();
  expect(first.getByText("get_order_status").parentElement!.textContent).toBe("get_order_statusok");
  expect(first.getByText("timed out after 30s").className).toContain("text-destructive");
  expect(first.getByText("Dec 5").tagName).toBe("STRONG");
  for (const part of ["Failed", "Tool error", "65s", "$0.0544"]) expect(first.getByText(part)).toBeTruthy();
  expect(first.queryByText(/No reply/)).toBeNull();
  await userEvent.click(first.getByRole("button", { name: "Open run" }));
  expect(openDrawer).toHaveBeenCalledWith("run", "r1");

  const second = within(runSection("r2"));
  expect(second.getByText("Asked “Which order?”")).toBeTruthy();
  expect(second.getByText(/^Answered/).textContent).toBe("Answered “#48213” · 3:04 PM");
  expect(second.getByText(/^Denied/).textContent).toBe("Denied create_refund · 3:06 PM");
  expect(second.getByText("No reply: the run was stopped.")).toBeTruthy();
  expect(second.getByText("Stopped")).toBeTruthy();
  expect(second.getByText("3 min")).toBeTruthy();
});

it("shows the denial and note once in place of a failed refund step", () => {
  state.history.messages = [
    ...messages.slice(0, -1),
    msg(11, "r2", "tool", decisionTime, {
      toolResult: { callId: "c4", ok: false, text: "Tool 'create_refund' was denied by human: Already refunded." },
    }),
  ];
  show();
  const steps = within(runSection("r2")).getByRole("list", { name: "Steps" });
  expect(within(steps).getByText(/^Answered/).textContent).toBe("Answered “#48213” · 3:04 PM");
  expect(within(steps).getByText("create_refund").closest("li")!.textContent).toBe("Denied create_refund · 3:06 PM “Already refunded.”");
  expect(steps.querySelector(".text-destructive, .bg-destructive")).toBeNull();
  expect(steps.textContent).not.toContain("was denied by human");
});

it("puts the approval before the successful refund step", () => {
  state.records = [{ ...records[0], status: "completed", inputs: [{ ...records[0].inputs[0], status: "answered" }] }];
  state.runs = [run("r2", { startedAt: today })];
  state.history.messages = [
    msg(1, "r2", "assistant", today, { toolCalls: [{ id: "c4", name: "create_refund" }] }),
    msg(2, "r2", "tool", decisionTime, { toolResult: { callId: "c4", ok: true, text: "Refunded" } }),
  ];
  show();
  const steps = within(runSection("r2")).getAllByRole("listitem");
  expect(steps).toHaveLength(2);
  expect(steps[0].textContent).toBe("Approved create_refund · 3:06 PM");
  expect(within(steps[1]).getByRole("button", { name: "create_refund ok" })).toBeTruthy();
});

it("divides one run at the answer's local day and anchors only the question", () => {
  state.history.messages = [
    msg(1, "r1", "assistant", dec12, { toolCalls: [{ id: "q", name: "ask_human", args: { question: "Which order?" } }] }),
    msg(2, "r1", "tool", today, { toolResult: { callId: "q", ok: true, text: "#48213" } }),
    msg(3, "r1", "assistant", today + 1, { text: "I found the order." }),
  ];
  state.runs = [run("r1", {})];
  show();
  const divider = screen.getByRole("heading", { name: "Today · Slack" });
  const first = divider.previousElementSibling!;
  const last = divider.nextElementSibling!;
  expect(first.textContent).toContain("Asked “Which order?”");
  expect(first.id).toBe("r1");
  expect(document.querySelectorAll('[id="r1"]')).toHaveLength(1);
  expect(last.hasAttribute("id")).toBe(false);
  expect(last.textContent).toContain("Answered “#48213” · 3:03 PM");
  expect(last.textContent).toContain("I found the order.");
  expect(last.contains(screen.getByRole("button", { name: "Open run" }))).toBe(true);
});

it("uses the ended record for the footer until the index has figures for that run", () => {
  state.runs = [runs[0]];
  const { rerender } = show();
  const footer = () => within(runSection("r2")).getByRole("button", { name: "Open run" }).parentElement!;
  for (const part of ["Stopped", "45s", "$0.0123"]) expect(within(footer()).getByText(part)).toBeTruthy();
  state.runs = [runs[0], run("r2", { status: "completed", startedAt: today, durationMs: 51_000, costUsd: 0.02 })];
  rerender(conversation());
  for (const part of ["Completed", "51s", "$0.0200"]) expect(within(footer()).getByText(part)).toBeTruthy();
  expect(footer().textContent).not.toMatch(/Stopped|45s|\$0\.0123/);
});

it.each(["index", "record"])("distinguishes unstarted cancellations from stopped runs using the %s", source => {
  const cases = [
    { id: "unstarted", toolStepCount: 0, inputTokens: 0, outputTokens: 0 },
    { id: "tools", toolStepCount: 1, inputTokens: 0, outputTokens: 0 },
    { id: "input", toolStepCount: 0, inputTokens: 1, outputTokens: 0 },
    { id: "output", toolStepCount: 0, inputTokens: 0, outputTokens: 1 },
  ];
  state.history.messages = cases.map(({ id }, i) => msg(i + 1, id, "user", today, { text: "Check the refund" }));
  state.runs = source === "index" ? cases.map(fields => run(fields.id, {
    ...fields, status: "cancelled", startedAt: today, durationMs: 45_000, costUsd: 0.0123,
  })) : [];
  state.records = source === "record" ? cases.map(({ id, toolStepCount, inputTokens, outputTokens }) => ({
    ...records[0], id, inputs: [], usage: { ...records[0].usage, inputTokens, outputTokens },
    toolSteps: toolStepCount ? [{ id: "c", name: "lookup", ok: true }] : [],
  })) : [];
  show();
  const cancelled = within(runSection("unstarted"));
  expect(cancelled.getByText("No reply: the run was cancelled before it started.")).toBeTruthy();
  const footer = cancelled.getByRole("button", { name: "Open run" }).parentElement!;
  expect(within(footer).getByText("Cancelled")).toBeTruthy();
  expect(footer.textContent).not.toMatch(/45s|\$/);
  for (const id of ["tools", "input", "output"]) {
    const stopped = within(runSection(id));
    expect(stopped.getByText("No reply: the run was stopped.")).toBeTruthy();
    for (const part of ["Stopped", "45s", "$0.0123"]) expect(stopped.getByText(part)).toBeTruthy();
  }
});

it("counts only failed steps and splits working time from the wait using the record until the index arrives", () => {
  const durationMs = 2 * 86_400_000 + 4_000;
  state.history.messages = [msg(1, "r2", "user", dec12, { text: "Any news?" })];
  state.runs = [];
  state.records = [{
    ...records[0], status: "completed", startedAt: dec12, endedAt: dec12 + durationMs,
    inputs: [{ ...records[0].inputs[0], kind: "question", status: "answered" }],
    usage: { ...records[0].usage, activeMs: 4_000, costUsd: 0 },
    toolSteps: [{ id: "a", name: "lookup", ok: false }, { id: "b", name: "lookup", ok: true }],
  }];
  const { rerender } = show();
  const footer = () => within(runSection("r2")).getByRole("button", { name: "Open run" }).parentElement!;
  for (const part of ["Completed after 1 failed step", "4s working", "waited 2 days for an answer"]) {
    expect(within(footer()).getByText(part)).toBeTruthy();
  }
  expect(footer().textContent).not.toContain("$");
  expect(within(footer()).queryByText("2 days")).toBeNull();
  state.runs = [run("r2", { toolErrorCount: 2, toolStepCount: 3, activeMs: 8_000, durationMs: 18_000 })];
  rerender(conversation());
  for (const part of ["Completed after 2 failed steps", "8s working", "waited 10s for an answer"]) {
    expect(within(footer()).getByText(part)).toBeTruthy();
  }
  expect(footer().textContent).not.toContain("$");
  expect(within(footer()).queryByText("18s")).toBeNull();
});

it("splits the duration for a question in history without a record, only with a positive wait and working time", () => {
  state.records = [];
  state.runs = [run("r1", { durationMs: 20_000, activeMs: 4_000 }), run("r2", { durationMs: 20_000, activeMs: 4_000 })];
  const { rerender } = show();
  expect(within(runSection("r1")).getByText("20s")).toBeTruthy();
  expect(within(runSection("r2")).getByText("4s working")).toBeTruthy();
  expect(within(runSection("r2")).getByText("waited 16s for an answer")).toBeTruthy();
  for (const activeMs of [0, 20_000, 21_000]) {
    state.runs = [run("r2", { durationMs: 20_000, activeMs })];
    rerender(conversation());
    expect(within(runSection("r2")).getByText("20s")).toBeTruthy();
    expect(runSection("r2").textContent).not.toMatch(/working|waited|\$/);
  }
});

it("opens a tool step to its arguments and result", async () => {
  show();
  await userEvent.click(within(runSection("r1")).getByRole("button", { name: /create_refund/ }));
  expect(screen.getByText(/"order_id": "48213"/)).toBeTruthy();
  expect(screen.getByText("Timed out after 30s stack", { normalizer: text => text.replace(/\s+/g, " ").trim() })).toBeTruthy();
});

it("divides days with the channel, and says a failed run never replied", () => {
  state.runs = [runs[0], run("r2", { status: "failed", startedAt: today })];
  state.records = [];
  show();
  expect(screen.getAllByRole("heading", { level: 3 }).map(heading => heading.textContent)).toEqual(["Dec 12 · Slack", "Today · Slack"]);
  expect(within(runSection("r2")).getByText("No reply: the run failed before support-agent answered.")).toBeTruthy();
});

it("leaves the live run to the panel above and says where it is", () => {
  const live = [...messages, msg(12, "r3", "user", today + 9, { text: "Still there?" })];
  state.history = { messages: live, loading: false, hasEarlier: false };
  const { rerender } = show({ liveRunId: "r3" });
  expect(screen.queryByText("Still there?")).toBeNull();
  expect(screen.getByText("Its newest run is live above.")).toBeTruthy();

  state.history = { messages: live.slice(-1), loading: false, hasEarlier: false };
  rerender(conversation({ liveRunId: "r3" }));
  expect(screen.getByText("This is the session's first run. It's live above.")).toBeTruthy();
  expect(screen.queryByText(/No messages yet/)).toBeNull();
});

it("keeps a sent message through queueing, work and a pause until the post-run history brings its reply", () => {
  const sent = new Set(["mine"]);
  const live = { sent, liveRunId: "mine", onSeeLive: vi.fn() };
  state.history.messages = [msg(1, "mine", "user", today, { text: "Check the refund" })];
  const { rerender } = show({ ...live, liveKind: "queued" });
  const mine = () => within(runSection("mine"));
  expect(mine().getByText("support-agent starts on it when a slot frees up")).toBeTruthy();
  expect(mine().getByText("You, to the agent")).toBeTruthy();
  expect(screen.queryByText(/live above/)).toBeNull();
  rerender(conversation({ ...live, liveKind: "running" }));
  expect(mine().getByText("support-agent is working on it")).toBeTruthy();
  rerender(conversation({ ...live, liveKind: "waiting", waiting: true }));
  expect(mine().getByText("support-agent is waiting for an answer")).toBeTruthy();
  expect(mine().getByRole("button", { name: "See it live" })).toBeTruthy();

  state.runs = [run("mine", {})];
  rerender(conversation({ sent, refreshKey: 1 }));
  expect(state.calls.reloadHistory).toBe(1);
  expect(mine().getByText("support-agent is working on it")).toBeTruthy();
  expect(mine().queryByText("Completed")).toBeNull();
  state.history.messages = [...state.history.messages, msg(2, "mine", "assistant", today + 1, { text: "It's approved." })];
  rerender(conversation({ sent, refreshKey: 1 }));
  expect(runSection("mine").textContent).toMatch(/Check the refund.*support-agent, to you.*It's approved\./);
  expect(mine().getByText("Completed")).toBeTruthy();
  expect(mine().queryByText(/working on it|See it live/)).toBeNull();
});

it("gives a slow history read three seconds after a sent run ends", () => {
  vi.useFakeTimers();
  const sent = new Set(["mine"]);
  state.history.messages = [msg(1, "mine", "user", today, { text: "Check the refund" })];
  const { rerender } = show({ sent, liveRunId: "mine" });
  state.runs = [run("mine", {})];
  rerender(conversation({ sent, refreshKey: 1 }));
  act(() => vi.advanceTimersByTime(2_999));
  expect(screen.getByText("support-agent is working on it")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByText("support-agent is working on it")).toBeNull();
  expect(screen.getByText("Completed")).toBeTruthy();
});

it("shows an empty session, a loading one and one that failed to load", () => {
  state.history = { messages: [], loading: false, hasEarlier: false };
  const { rerender } = show();
  expect(screen.getByText("No messages yet. A message from your code, a channel or the box below starts the first run.")).toBeTruthy();

  state.history = { messages: [], loading: true, hasEarlier: false };
  rerender(conversation());
  expect(screen.getByLabelText("Loading the conversation").getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByText(/No messages yet/)).toBeNull();

  state.history = { messages: [], loading: false, hasEarlier: false, error: { message: "Server error (500)" } };
  rerender(conversation());
  expect(screen.getByText("Couldn't load the conversation")).toBeTruthy();
  expect(screen.queryByText(/No messages yet/)).toBeNull();
});

it("shows earlier messages on request, starting at a run's first message", async () => {
  state.history = { messages: messages.slice(3), loading: false, hasEarlier: true };
  show();
  // The run cut by the page boundary waits until its start is read.
  expect(screen.queryByText("timed out after 30s")).toBeNull();
  expect(screen.getByText("Any news?")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
  expect(state.calls.loadEarlier).toBe(1);
});

it("reads the history and index again when the page says something changed", () => {
  const { rerender } = show();
  expect(state.calls.reloadHistory).toBe(0);
  rerender(conversation({ refreshKey: 1 }));
  expect(state.calls).toMatchObject({ reloadHistory: 1, reloadRuns: 1 });
});

it("opens at the newest run, unless a run is live and the panel above shows it", async () => {
  const { unmount } = show();
  await waitFor(() => expect(scrollTo).toHaveBeenCalledOnce());
  unmount();
  vi.mocked(scrollTo).mockClear();
  show({ liveRunId: "r3" });
  await act(async () => {});
  expect(scrollTo).not.toHaveBeenCalled();
});

it("opens at the bare run id and follows a second link in the same conversation", async () => {
  const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
  expect(sessionRunHref("s1", "r1")).toBe("sessions/s1#r1");
  history.replaceState(null, "", "/console/sessions/s1#r1");
  show();
  await waitFor(() => expect(scrolled).toHaveBeenCalled());
  expect(scrolled.mock.contexts[0]).toBe(runSection("r1"));
  expect(runSection("r1").className).toContain("bg-accent");
  act(() => navigate("sessions/s1?run=r2#r1"));
  expect(scrolled).toHaveBeenCalledOnce();
  act(() => navigate(sessionRunHref("s1", "r2")));
  expect(scrolled.mock.contexts[1]).toBe(runSection("r2"));
  expect(runSection("r2").className).toContain("bg-accent");
  expect(runSection("r1").className).not.toContain("bg-accent");
});

it("scrolls to the start of a resumed run and highlights all its blocks", () => {
  const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
  state.history.messages = [...messages, msg(12, "r1", "assistant", today + 5, { text: "Done" })];
  history.replaceState(null, "", "/console/sessions/s1#r1");
  show();
  const blocks = document.querySelectorAll('[data-run="r1"]');
  expect(blocks).toHaveLength(2);
  expect(scrolled.mock.contexts[0]).toBe(blocks[0]);
  for (const block of blocks) expect(block.className).toContain("bg-accent");
  expect(runSection("r2").className).not.toContain("bg-accent");
});

it("sends from the composer with Enter and keeps Shift+Enter for new lines", async () => {
  let finish!: (value: unknown) => void;
  sendMessage.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const onSent = vi.fn();
  show({ onSent });
  expect(screen.getByText("Talk to this agent. Ben won't see this.")).toBeTruthy();
  const box = screen.getByLabelText("Talk to this agent. Ben won't see this.");
  await userEvent.type(box, "Why did it fail?{Shift>}{Enter}{/Shift}Try again");
  expect(sendMessage).not.toHaveBeenCalled();
  await userEvent.type(box, "{Enter}");
  expect(sendMessage).toHaveBeenCalledWith("s1", "Why did it fail?\nTry again");
  expect(box.closest("form")!.getAttribute("aria-busy")).toBe("true");
  await act(async () => finish({ id: "r9", startedAt: Date.now() }));
  expect(onSent).toHaveBeenCalledOnce();
  expect(onSent).toHaveBeenCalledWith("r9");
  expect(localStorage.getItem(storageKey)).toBe('["r9"]');
  expect((box as HTMLTextAreaElement).value).toBe("");
  expect(screen.getByText("Why did it fail? Try again").closest("section")).toBe(runSection("r9"));
  expect([...document.querySelectorAll("[data-run]")].at(-1)).toBe(runSection("r9"));
  expect(screen.queryByText("Its newest run is live above.")).toBeNull();
});

it("hides the composer only while waiting for an answer", () => {
  const { rerender } = show({ liveRunId: "r2", waiting: true });
  expect(screen.queryByLabelText(/^Talk to this agent/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Send to the agent" })).toBeNull();

  for (const status of ["running", "queued", "completed"] as const) {
    const lastRun = { ...records[0], status };
    rerender(conversation({ session: { ...session, lastRun }, liveRunId: status === "completed" ? undefined : "r2" }));
    expect(screen.getByLabelText(/^Talk to this agent/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send to the agent" })).toBeTruthy();
  }
});

it("keeps the message when sending fails", async () => {
  sendMessage.mockRejectedValue(new Error("Out of credit"));
  show();
  const box = screen.getByRole("textbox");
  await userEvent.type(box, "Hold on");
  fireEvent.submit(box.closest("form")!);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Your message wasn't sent: Out of credit");
  expect((box as HTMLTextAreaElement).value).toBe("Hold on");
});

it("marks both sides of a console exchange as yours and leaves another actor-less run unnamed", () => {
  state.runs = [runs[0], run("mine", { actor: "" }), run("other", { actor: "" })];
  state.records = [];
  state.history.messages = [
    msg(1, "mine", "user", today, { text: "Check the ledger" }),
    msg(2, "mine", "assistant", today + 1, { text: "Checked." }),
    msg(3, "other", "user", today + 2, { text: "Send an update" }),
    msg(4, "other", "assistant", today + 3, { text: "Sent." }),
  ];
  show({ sent: new Set(["mine"]) });
  const mine = within(runSection("mine"));
  const ask = mine.getByText("You, to the agent").closest(".border-dashed")!;
  expect(ask.contains(mine.getByText("Check the ledger"))).toBe(true);
  expect(ask.classList.contains("bg-card")).toBe(false);
  const reply = mine.getByText("support-agent, to you").closest(".border-dashed")!;
  expect(reply.contains(mine.getByText("Checked."))).toBe(true);
  expect(reply).not.toBe(ask);

  const other = within(runSection("other"));
  expect(other.queryByText(/Ben|You, to the agent|to you/)).toBeNull();
  expect(other.getByText("Send an update").closest(".bg-card")).not.toBeNull();
  expect(other.getByText("support-agent")).toBeTruthy();
  expect(runSection("other").querySelector(".border-dashed")).toBeNull();
});

it("names no one when the session has no person, and leaves the actor-less runs unnamed", () => {
  const anon = { ...session, key: "usr_8812", lastRun: { ...session.lastRun, actor: undefined } } as unknown as SessionDetail;
  state.runs = [runs[0], run("r2", { status: "completed", startedAt: today, actor: "" })];
  state.records = [];
  show({ session: anon });
  expect(screen.getByLabelText("Talk to this agent. Only your team sees this.")).toBeTruthy();
  expect(screen.getByRole("complementary", { name: "usr_8812" })).toBeTruthy();
  expect(within(runSection("r2")).queryByText("Ben")).toBeNull();
});

it("sums up the person in the rail", async () => {
  state.sessions = 2;
  show();
  const rail = within(screen.getByRole("complementary", { name: "Ben Walsh" }));
  expect(rail.getByRole("heading", { name: "Ben Walsh" })).toBeTruthy();
  const rows = Object.fromEntries(rail.getAllByRole("term").map(term => [term.textContent, term.nextElementSibling!.textContent]));
  expect(rows).toEqual({
    "Person ID": "usr_8812", "Also known as": "ben@example.com", "First seen": "Dec 8", "Session ID": "s1",
    Started: "Dec 11", "Last 7 days": "9 runs · $0.70",
  });
  await userEvent.click(rail.getByRole("button", { name: "usr_8812" }));
  await userEvent.click(rail.getByRole("button", { name: "All of Ben's sessions" }));
  expect(openDrawer.mock.calls).toEqual([["person", "usr_8812"], ["person", "usr_8812"]]);
});

it("omits the rail entirely when it would repeat just the session ID and start", () => {
  state.runs = [];
  state.sessions = undefined;
  state.last7 = { runs: 0, spend: 0 };
  const { container } = show();
  expect(screen.getByText("Talk to this agent. Ben won't see this.")).toBeTruthy();
  expect(container.querySelector("aside")).toBeNull();
});

it("describes a job's schedule instead of a person", () => {
  const schedule: SessionSchedule = { id: "sc", cron: "0 2 * * *", intervalSeconds: null, timeZone: "UTC", nextDueAt: today + 86_400_000, enabled: true, prompt: "Nightly" };
  show({ job: true, schedules: [schedule] });
  expect(screen.getByLabelText("Talk to this agent.")).toBeTruthy();
  const rail = within(screen.getByRole("complementary", { name: "Schedule" }));
  expect(rail.getAllByRole("term").map(term => term.textContent)).toEqual(["Runs", "Next run", "Session ID", "Last 7 days"]);
  expect(rail.getByText("Every day at 2:00 AM UTC")).toBeTruthy();
  expect(within(runSection("r1")).queryByText("Ben")).toBeNull();
  expect(state.calls.person.every(id => id === undefined)).toBe(true);
});

const starterModel = "azure/gpt-6-luna";
const starter = {
  balanceUsd: 0, starterCreditUsd: 1, starterCreditModel: starterModel,
  monthlyCapUsd: 10, busyAgents: { busy: 0, limit: 2 }, usage: [],
};
const creditError = { code: "insufficient_credits", message: "Tenant needs BYOK or a provider key." };
const failedCreditRun: SessionRun = { ...records[0], status: "failed", error: creditError };

function showCredit({ model = "anthropic/claude-fable-5-2", billing = starter, canAddCredit = true } = {}) {
  const onSent = vi.fn(), onModelSwitched = vi.fn(), reloadBilling = vi.fn();
  render(
    <BillingContext value={{ billing, canAddCredit, reloadBilling }}>
      <SentRunScope value={scope}>
        {conversation({ session: { ...session, model }, onSent, onModelSwitched })}
      </SentRunScope>
    </BillingContext>,
  );
  const box = screen.getByRole<HTMLTextAreaElement>("textbox");
  return { box, onSent, onModelSwitched, reloadBilling };
}

it("switches a rejected message to the starter model and resends it once, remembering its new run", async () => {
  sendMessage.mockRejectedValueOnce(new ApiError(402, creditError.message, creditError.code))
    .mockResolvedValueOnce({ id: "r3", startedAt: today });
  setSessionModel.mockResolvedValue({ model: starterModel, changed: true });
  const { box, onSent, onModelSwitched, reloadBilling } = showCredit();
  const prompt = "Check my order.\nThen tell me when it arrives.";
  fireEvent.change(box, { target: { value: prompt } });
  fireEvent.submit(box.closest("form")!);
  const alert = await screen.findByRole("alert");
  expect(box.value).toBe(prompt);
  expect(alert.textContent).toContain("anthropic/claude-fable-5-2 needs paid credit or your own model key");
  expect(alert.textContent).toContain("Switch this session to it, add credit, or add an Anthropic key.");
  expect(within(alert).getByRole("link", { name: "add an Anthropic key" }).getAttribute("href")).toBe("/console/models?addKey=anthropic");
  expect(within(alert).getByRole("link", { name: "Add credit" }).getAttribute("href")).toBe("/console/settings/billing?add=credit");
  expect(within(alert).queryByRole("link", { name: "Open run" })).toBeNull();
  fireEvent.click(within(alert).getByRole("button", { name: "Switch & retry" }));
  await waitFor(() => expect(onSent).toHaveBeenCalledWith("r3"));
  expect(setSessionModel.mock.calls).toEqual([["s1", starterModel, "anthropic/claude-fable-5-2"]]);
  expect(sendMessage.mock.calls).toEqual([["s1", prompt], ["s1", prompt]]);
  expect(setSessionModel.mock.invocationCallOrder[0]).toBeLessThan(sendMessage.mock.invocationCallOrder[1]);
  expect(localStorage.getItem(storageKey)).toBe('["r3"]');
  expect(box.value).toBe("");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(onModelSwitched).toHaveBeenCalledOnce();
  expect(reloadBilling).toHaveBeenCalledOnce();
});

it("retries the persisted failed run's prompt for a member, leaving a different draft alone", async () => {
  state.records = [failedCreditRun];
  state.history.messages = [...messages, msg(12, "other", "user", today + 70_000, { text: "Later question" })];
  const { box, onSent } = showCredit({ model: "google/gemini-3.5-pro", canAddCredit: false });
  const alert = screen.getByRole("alert");
  // The v3 turn footer above the alert already renders "Open run", so the alert omits a duplicate button.
  expect(within(alert).queryByRole("link", { name: "Open run" })).toBeNull();
  expect(within(alert).getByRole("link", { name: "add a Google Gemini key" }).getAttribute("href")).toBe("/console/models?addKey=gemini");
  expect(within(alert).queryByRole("link", { name: "Add credit" })).toBeNull();
  expect(alert.textContent).toContain("ask an admin to add credit");
  fireEvent.change(box, { target: { value: "A new draft" } });
  sendMessage.mockResolvedValue({ id: "r3", startedAt: today });
  fireEvent.click(within(alert).getByRole("button", { name: "Switch & retry" }));
  await waitFor(() => expect(onSent).toHaveBeenCalledWith("r3"));
  expect(setSessionModel).toHaveBeenCalledWith("s1", starterModel, "google/gemini-3.5-pro");
  expect(sendMessage.mock.calls).toEqual([["s1", "Any news?"]]);
  expect(box.value).toBe("A new draft");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("prioritizes a synchronous 402 and its starter hint over the previous failed run", async () => {
  state.records = [failedCreditRun];
  sendMessage.mockRejectedValueOnce(new ApiError(402, "Out of credit", undefined, undefined, undefined, "azure/custom"))
    .mockResolvedValueOnce({ id: "retry", startedAt: today });
  const { box, onSent } = showCredit({ model: "camelrun/default" });
  fireEvent.change(box, { target: { value: "New prompt" } });
  fireEvent.submit(box.closest("form")!);
  await screen.findByText("azure/custom");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Switch & retry" }));
  await waitFor(() => expect(onSent).toHaveBeenCalledWith("retry"));
  expect(setSessionModel).toHaveBeenCalledWith("s1", "azure/custom", "camelrun/default");
  expect(sendMessage).toHaveBeenLastCalledWith("s1", "New prompt");
});

it.each([starterModel, "openai/gpt-5"])("checks the model after a conflict before resending on %s", async current => {
  state.records = [failedCreditRun];
  setSessionModel.mockRejectedValueOnce(new ApiError(409, "Changed", "model_changed"));
  getSession.mockResolvedValueOnce({ model: current });
  sendMessage.mockResolvedValueOnce({ id: "new", startedAt: today });
  const { onModelSwitched } = showCredit();
  fireEvent.click(screen.getByRole("button", { name: "Switch & retry" }));
  await waitFor(() => expect(onModelSwitched).toHaveBeenCalledOnce());
  expect(getSession).toHaveBeenCalledWith("s1");
  if (current === starterModel) {
    expect(sendMessage).toHaveBeenCalledWith("s1", "Any news?");
  } else {
    expect(screen.getByText(/The session changed/)).toBeTruthy();
    expect(sendMessage).not.toHaveBeenCalled();
  }
});

it("keeps the draft on a generic 402 and replaces duplicate checkout instructions for a member", async () => {
  sendMessage.mockRejectedValueOnce(new ApiError(402, "Out of credit. Please add credit to continue."));
  const { box } = showCredit({ model: "openai-responses/gpt-5", billing: { ...starter, balanceUsd: 1 }, canAddCredit: false });
  fireEvent.change(box, { target: { value: "Do not lose this" } });
  fireEvent.submit(box.closest("form")!);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("Out of creditAsk an admin to add credit, or add an OpenAI key to keep running.");
  expect(within(alert).getByRole("link").getAttribute("href")).toBe("/console/models?addKey=openai");
  expect(box.value).toBe("Do not lose this");
  expect(setSessionModel).not.toHaveBeenCalled();
});

it("sanitizes the summary without a switch when starter credit cannot help", () => {
  state.records = [failedCreditRun];
  showCredit({ model: starterModel, canAddCredit: false });
  const alert = screen.getByRole("alert");
  expect(within(alert).getByText("Out of credit")).toBeTruthy();
  expect(alert.textContent).toContain("Account needs your own model key or a model key.");
  expect(alert.textContent).toContain("Ask an admin to add credit, or add an Azure key to keep running.");
  expect(within(alert).queryByRole("button")).toBeNull();
  expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
});
