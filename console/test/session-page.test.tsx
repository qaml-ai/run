import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import type {
  InputAnswer, Message, PendingInput, Run, RunsSummary, SessionDetail, SessionEvent, SessionHistory, SessionRun,
} from "@/lib/client/types";
import * as drawers from "@/lib/drawers";
import { Link, navigate } from "@/lib/router";
import { formatDayLabel } from "@/lib/time-words";
import { SessionPage } from "@/pages/sessions/session";
import { SentRunScope, sentRunScope } from "@/pages/sessions/session/sent-runs";

const scope = sentRunScope({ tenantId: "tenant_1", accountId: "me" });
const storageKey = `camelrun.sent-runs.v2:${scope}:agt_1`;

vi.mock("@/lib/client/api", () => import("./finish-sessions-api"));

const now = +new Date(2026, 11, 14, 15, 5);
const minute = 60_000;
const day = 86_400_000;
const pausedAt = now - 14 * minute;
const approval: PendingInput = {
  id: "inp_1", runId: "run_1", actor: "Clara Moss", kind: "approval", runStartedAt: pausedAt, expiresAt: now + 14 * day,
  prompt: {
    tool: "create_refund", args: { order_id: "51302", amount: "240.00" },
    message: "Approve execution of tool 'create_refund'?",
  },
};
const paused: SessionRun = {
  id: "run_1", sessionId: "agt_1", status: "input_required", actor: "Clara Moss", startedAt: pausedAt,
  idempotencyKey: null, text: "", output: null, batchedInto: null, inputs: [], toolSteps: [], filesChanged: [],
  usage: { inputTokens: 10, outputTokens: 5, costUsd: 0, vmMs: 0 }, error: null,
};
const session: SessionDetail = {
  id: "agt_1", key: "Clara Moss", agent: "returns-agent", status: "idle", activeRunId: null, lastRun: paused,
  tenantId: "tenant_1", configHash: "config", engine: "pi", model: "azure/gpt-6-luna", keyScope: null,
  instructions: "", language: null, tools: [], mcpServers: [], builtins: [], approvalRequired: [], skills: [],
  queue: { mode: "each", windowMs: 0 }, repoId: null, branch: "main", spendLimitUsd: 10, idleTtlSeconds: 60,
  dreaming: { enabled: false, idleSeconds: 600 }, history: { enabled: true }, sandbox: { instanceType: "standard-1" },
  lineage: null, messageCount: 1, createdAt: now - day, updatedAt: pausedAt,
};
const request: Message = {
  seq: 1, at: pausedAt, role: "user", runId: "run_1",
  text: "I sent the boots back late because I was traveling. Can I still get my $240 back?",
};
const resumed: SessionRun = {
  ...paused, status: "running", inputs: [{ ...approval, stepId: "refund", status: "answered" }],
};
const approved = { approved: true, actor: "Clara Moss" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.mocked(api.getSession).mockResolvedValue(session);
  vi.mocked(api.listPendingInputs).mockResolvedValue([approval]);
  vi.mocked(api.getSessionHistory).mockResolvedValue({ messages: [request], earlier: null });
  vi.mocked(api.listSessionSchedules).mockResolvedValue([]);
  vi.mocked(api.listSessionRuns).mockResolvedValue([]);
  vi.mocked(api.listRuns).mockResolvedValue({
    count: 0, runs: [], truncated: false, nextCursor: null,
    scope: { filters: {}, timeRange: { since: session.createdAt, untilExclusive: now } },
  });
  vi.mocked(api.listSessionEvents).mockResolvedValue([
    { seq: 1, runId: "run_1", type: "input_required", at: pausedAt, data: {} },
  ]);
  vi.mocked(api.followSession).mockImplementation(() => new Promise(() => {}));
  vi.mocked(api.answerInput).mockResolvedValue(resumed);
  vi.mocked(api.summarizeRuns).mockResolvedValue({
    totals: { runs: 1, costUsd: 0.12, durationMs: { p50: 90_000 } }, truncated: false, cut: false,
  } as RunsSummary);
  // Leave the older agent record loading on tabs that still use it.
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(storageKey);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  history.replaceState(null, "", "/console/");
});

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const toast = () => within(screen.getByRole("status"));
const livePanel = () => within(screen.getByRole("region", { name: /^(returns|support)-agent/ }));
const panelUndo = () => livePanel().getByRole("button", { name: "Undo" });

async function renderPage(tab?: string) {
  const page = render(<SessionPage id="agt_1" tab={tab} />, {
    wrapper: ({ children }) => <SentRunScope value={scope}>{children}</SentRunScope>,
  });
  await tick(0);
  return page;
}

function expectSent(body: InputAnswer, keepalive = false) {
  expect(vi.mocked(api.answerInput).mock.calls).toStrictEqual([["agt_1", "inp_1", body, { keepalive }]]);
}

function expectControlsEnabled(names = ["Approve", "Deny"]) {
  for (const name of names) {
    expect(button(name).disabled).toBe(false);
    expect(button(name).getAttribute("aria-disabled")).not.toBe("true");
  }
}

function expectCountdown(words: string) {
  const undo = livePanel().getByRole("button", { name: "Undo", description: words });
  expect(document.activeElement).toBe(undo);
  expect(undo.getAttribute("data-variant")).toBe("outline");
  expect(livePanel().queryByRole("button", { name: /^(Approve|Deny|Deny with a note|Cancel|Send)$/ })).toBeNull();
}

function failNextSend() {
  const error = new ApiError(500, "Server unavailable");
  vi.mocked(api.answerInput).mockRejectedValueOnce(error);
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

async function expectRetry(words: string, body: InputAnswer, log: ReturnType<typeof failNextSend>) {
  expectSent(body);
  const alert = livePanel().getByRole("alert");
  expect(alert.textContent).toBe(`${words} Try again`);
  expect(document.body.textContent).not.toContain("Server unavailable");
  expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: "Server unavailable" }));
  fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  const call = ["agt_1", "inp_1", body, { keepalive: false }];
  expect(vi.mocked(api.answerInput).mock.calls).toStrictEqual([call, call]);
  await tick(5_000);
  expect(api.answerInput).toHaveBeenCalledTimes(2);
}

const note = "Please check the return window first.";
function addNote() {
  fireEvent.click(button("Deny with a note"));
  const field = screen.getByPlaceholderText<HTMLTextAreaElement>("Tell the agent why. It reads this before it goes on.");
  fireEvent.change(field, { target: { value: note } });
  return field;
}

it.each(["503", "truncated", "missing a run"] as const)("uses only indexed spend when the run list is %s", async problem => {
  const run = { ...paused, status: "completed" as const, usage: { ...paused.usage, costUsd: 10 } };
  vi.mocked(api.getSession).mockResolvedValue({ ...session, lastRun: run });
  vi.mocked(api.listSessionRuns).mockResolvedValue([run]);
  vi.mocked(api.listPendingInputs).mockResolvedValue([]);
  vi.mocked(api.summarizeRuns).mockResolvedValue({
    totals: { runs: 1, costUsd: 10, durationMs: { p50: null } }, truncated: false,
  } as RunsSummary);
  if (problem === "503") vi.mocked(api.listRuns).mockRejectedValue(new ApiError(503, "Unavailable"));
  else vi.mocked(api.listRuns).mockResolvedValue({
    count: 0, runs: [], truncated: problem === "truncated", nextCursor: null,
    scope: { filters: {}, timeRange: { since: session.createdAt, untilExclusive: now } },
  });
  await renderPage();
  expect(screen.getByText("$10.00 so far")).toBeTruthy();
  expect(screen.queryByText("$20.00 so far")).toBeNull();
});

describe("Approval", () => {
  it("shows the summary alongside the actual arguments", async () => {
    const summary = "$240.00 refund on order #51302";
    vi.mocked(api.listPendingInputs).mockResolvedValue([{ ...approval, prompt: { ...approval.prompt, summary, person: { id: "42", name: "Ada Lovelace" } } }]);
    await renderPage();
    expect(screen.getByText("Ada Lovelace").parentElement?.textContent).toBe("Requested by Ada Lovelace (42)");
    // The summary is the headline; the tool and its arguments sit under it.
    expect(screen.getByRole("heading", { name: summary })).toBeTruthy();
    expect(screen.getByText("returns-agent wants to run")).toBeTruthy();
    expect(screen.getByLabelText("Arguments for create_refund", { selector: "dl" })).toBeTruthy();
  });

  it("shows the tool, arguments, time to answer and Clara's request", async () => {
    await renderPage();
    expect(screen.getByRole("heading", { name: "returns-agent wants to run create_refund" })).toBeTruthy();
    expect(screen.getByText("paused 14 min ago")).toBeTruthy();
    expect(screen.getByText(`expires ${formatDayLabel(approval.expiresAt, now)} if no one answers`)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "What it wants to run" })).toBeTruthy();
    const args = screen.getByLabelText("Arguments for create_refund", { selector: "dl" });
    expect(within(args).getByText("order_id").nextElementSibling!.textContent).toBe("51302");
    expect(within(args).getByText("amount").nextElementSibling!.textContent).toBe("240.00");
    expect(screen.getByRole("heading", { name: "From the conversation" })).toBeTruthy();
    const quote = within(screen.getByRole("blockquote"));
    expect(quote.getByText("Clara Moss")).toBeTruthy();
    expect(quote.getByText(`“${request.text}”`)).toBeTruthy();
    expect(screen.getByText("Approve or deny. The agent continues with your decision.")).toBeTruthy();
    expect(livePanel().queryByRole("button", { name: "Stop run" })).toBeNull();
  });

  it("pairs eight plain argument names with their displayed values", async () => {
    const args = { order_id: "005", amount: 240.5, restock: true, notify: false, address: null, note: "", fee: 0, currency: "USD" };
    vi.mocked(api.listPendingInputs).mockResolvedValue([{ ...approval, prompt: { ...approval.prompt, args } }]);
    await renderPage();
    const list = screen.getByLabelText("Arguments for create_refund", { selector: "dl" });
    expect([...list.querySelectorAll("dt")].map(term => [term.textContent, term.nextElementSibling!.textContent])).toEqual([
      ["order_id", "005"], ["amount", "240.5"], ["restock", "true"], ["notify", "false"],
      ["address", "null"], ["note", '""'], ["fee", "0"], ["currency", "USD"],
    ]);
    expect(list.querySelectorAll("dd")).toHaveLength(8);
    expect(screen.queryByLabelText("Arguments for create_refund", { selector: "pre" })).toBeNull();
  });

  it.each([
    ["nine values", { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9 }],
    ["a nested value", { order: { id: "51302" } }],
    ["a line break", { reason: "Late return\nDamaged" }],
  ] as const)("shows intact JSON for %s", async (_, args) => {
    vi.mocked(api.listPendingInputs).mockResolvedValue([{ ...approval, prompt: { ...approval.prompt, args } }]);
    await renderPage();
    const json = screen.getByLabelText("Arguments for create_refund", { selector: "pre" });
    expect(JSON.parse(json.textContent!)).toEqual(args);
    expect(screen.queryByLabelText("Arguments for create_refund", { selector: "dl" })).toBeNull();
  });

  it("holds approval for exactly five seconds and refreshes only after the agent gets it", async () => {
    const sent = Promise.withResolvers<SessionRun>();
    vi.mocked(api.answerInput).mockReturnValueOnce(sent.promise);
    await renderPage();
    fireEvent.click(button("Approve"));

    expect(api.answerInput).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Approving create_refund. It reaches returns-agent in 5 sec.");
    expect(toast().getByRole("button", { name: "Undo" })).toBeTruthy();
    expectCountdown("Approving create_refund in 5 sec");
    await tick(1_000);
    expectCountdown("Approving create_refund in 4 sec");
    await tick(3_999);
    expectCountdown("Approving create_refund in 1 sec");
    expect(api.answerInput).not.toHaveBeenCalled();
    expect(toast().getByText("Approving create_refund. It reaches returns-agent in 1 sec.")).toBeTruthy();

    await tick(1);
    expectSent(approved);
    expect(toast().queryByRole("button", { name: "Undo" })).toBeNull();
    expect(toast().getByText("Approving create_refund…")).toBeTruthy();
    expect(api.getSession).toHaveBeenCalledTimes(1);

    expect(livePanel().queryByRole("button", { name: "Undo" })).toBeNull();
    expect(livePanel().getByText(/^Approving/).textContent).toBe("Approving create_refund…");
    const refresh = Promise.withResolvers<PendingInput[]>();
    const refreshedSession = Promise.withResolvers<SessionDetail>();
    vi.mocked(api.getSession).mockReturnValueOnce(refreshedSession.promise);
    vi.mocked(api.listPendingInputs).mockReturnValueOnce(refresh.promise);
    await act(async () => { sent.resolve(resumed); });
    expect(toast().getByText("Approved. returns-agent is running create_refund.")).toBeTruthy();
    expect(livePanel().getByText(/^Approved/).textContent).toBe("Approved. returns-agent is running create_refund.");
    expect(livePanel().queryByRole("button", { name: "Approve" })).toBeNull();
    await act(async () => {
      refreshedSession.resolve({ ...session, status: "running", activeRunId: resumed.id, lastRun: resumed });
      refresh.resolve([]);
    });
    expect(livePanel().queryByText(/^Approved/)).toBeNull();
    expect(api.getSession).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Running")).toBeTruthy();
    expect(api.listSessionRuns).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.getSessionHistory).mock.calls.filter(([query]) => query.limit === 100)).toHaveLength(2);
    expect(screen.getByLabelText(/^Talk to this agent/)).toBeTruthy();
    expectSent(approved);
  });

  it("keeps the answered run's spend after it leaves the live panel and before it reaches the index", async () => {
    const usage = { ...paused.usage, costUsd: 0.34 };
    vi.mocked(api.summarizeRuns).mockResolvedValue({
      totals: { runs: 0, costUsd: 0, durationMs: { p50: null } }, truncated: false, cut: false,
    } as RunsSummary);
    vi.mocked(api.getSession).mockResolvedValueOnce({ ...session, lastRun: { ...paused, usage } })
      .mockResolvedValue({ ...session, lastRun: null });
    vi.mocked(api.listSessionRuns).mockResolvedValueOnce([{ ...paused, usage }])
      .mockResolvedValue([{ ...resumed, status: "completed", endedAt: now + 5_000, usage }]);
    vi.mocked(api.listPendingInputs).mockResolvedValueOnce([approval]).mockResolvedValue([]);
    await renderPage();
    expect(screen.getByText("$0.34 so far")).toBeTruthy();
    fireEvent.click(button("Approve"));
    await tick(5_000);
    expectSent(approved);
    expect(screen.getByText("Idle")).toBeTruthy();
    expect(screen.getByText("$0.34 so far")).toBeTruthy();
    expect(screen.queryByText("$0.00 so far")).toBeNull();
  });

  it("reads events again after an answer and waits for the new resume before showing working time", async () => {
    const refresh = Promise.withResolvers<SessionEvent[]>();
    await renderPage();
    expect(api.listSessionEvents).toHaveBeenCalledTimes(1);
    vi.mocked(api.listSessionEvents).mockReturnValue(refresh.promise);
    vi.mocked(api.getSession).mockResolvedValue({ ...session, status: "running", activeRunId: resumed.id, lastRun: resumed });
    vi.mocked(api.listPendingInputs).mockResolvedValue([]);
    fireEvent.click(button("Approve"));
    await tick(5_000);
    expect(api.listSessionEvents).toHaveBeenCalledTimes(2);
    expect(api.listSessionEvents).toHaveBeenLastCalledWith({ id: session.id, runId: resumed.id, after: 1 }, expect.any(AbortSignal));
    expect(screen.getByText("returns-agent is working")).toBeTruthy();
    expect(screen.queryByText(/^Working for/)).toBeNull();
    await act(async () => refresh.resolve([
      { seq: 2, runId: resumed.id, type: "input_resolved", at: now + 5_000, data: {} },
    ]));
    await tick(3_000);
    expect(screen.getByText("Working for 3 sec")).toBeTruthy();
  });

  it("refreshes stale events if the session shows running before the answer request returns", async () => {
    const sent = Promise.withResolvers<SessionRun>();
    vi.mocked(api.answerInput).mockReturnValueOnce(sent.promise);
    await renderPage();
    fireEvent.click(button("Approve"));
    await tick(5_000);
    expectSent(approved);

    // The stream wins the race, but the events read still ends at the latest pause.
    vi.mocked(api.getSession).mockResolvedValue({ ...session, status: "running", activeRunId: resumed.id, lastRun: resumed });
    vi.mocked(api.listPendingInputs).mockResolvedValue([]);
    const stale = [
      { seq: 2, runId: resumed.id, type: "input_required", at: pausedAt + minute, data: {} },
    ];
    vi.mocked(api.listSessionEvents).mockResolvedValue(stale);
    const resolution = { seq: 3, runId: resumed.id, type: "input_resolved", at: Date.now(), data: {} };
    const [, notify] = vi.mocked(api.followSession).mock.calls[0];
    act(() => notify(resolution));
    await tick(300);
    expect(screen.getByText("returns-agent is working")).toBeTruthy();
    expect(screen.queryByText(/^Working for/)).toBeNull();

    vi.mocked(api.listSessionEvents).mockClear().mockResolvedValue([resolution]);
    await act(async () => sent.resolve(resumed));
    expect(api.listSessionEvents).toHaveBeenCalledWith({ id: session.id, runId: resumed.id, after: 2 }, expect.any(AbortSignal));
    await tick(2_000);
    expect(screen.getByText("Working for 2 sec")).toBeTruthy();
  });

  it.each(["Undo", "Panel Undo", "Escape on body", "Escape on button"])("%s cancels even at the last millisecond and restores both choices", async action => {
    const page = await renderPage();
    button("Approve").focus();
    fireEvent.click(button("Approve"));
    await tick(4_999);
    expect(document.activeElement).toBe(panelUndo());
    if (action === "Undo") {
      const undo = toast().getByRole("button", { name: "Undo" });
      undo.focus();
      fireEvent.click(undo);
    } else if (action === "Panel Undo") fireEvent.click(panelUndo());
    else {
      if (action === "Escape on body") panelUndo().blur();
      const target = action === "Escape on button" ? panelUndo() : document.body;
      expect(document.activeElement).toBe(target);
      fireEvent.keyDown(target, { key: "Escape" });
    }
    expect(document.activeElement).toBe(button("Approve"));
    expect(toast().getByText("Undone. Nothing was sent, and it's still waiting for an answer.")).toBeTruthy();
    expectControlsEnabled();
    await tick(10_000);
    page.unmount();
    expect(api.answerInput).not.toHaveBeenCalled();
  });

  it("keeps focus where the developer moved it before undoing with Escape", async () => {
    await renderPage();
    fireEvent.click(button("Deny"));
    const link = screen.getByRole("link", { name: "Runs" });
    link.focus();
    fireEvent.keyDown(link, { key: "Escape" });
    expectControlsEnabled();
    expect(document.activeElement).toBe(link);
    await tick(5_000);
    expect(api.answerInput).not.toHaveBeenCalled();
  });

  it("sends the note with a denial after the hold", async () => {
    await renderPage();
    const field = addNote();
    expect(document.activeElement).toBe(field);
    expectControlsEnabled(["Deny", "Cancel"]);
    expect(screen.queryByText("Approve")).toBeNull();
    fireEvent.click(button("Deny"));
    expectCountdown("Denying create_refund in 5 sec");
    expect(field.readOnly).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("Denying create_refund. It reaches returns-agent in 5 sec.");
    await tick(1_000);
    expectCountdown("Denying create_refund in 4 sec");
    await tick(3_999);
    expect(api.answerInput).not.toHaveBeenCalled();
    await tick(1);
    expectSent({ approved: false, message: note, actor: "Clara Moss" });
    expect(toast().getByText("Denied. returns-agent carries on without create_refund.")).toBeTruthy();
  });

  it("forgets a cancelled note, restores the original controls and allows approval without the note", async () => {
    await renderPage();
    const opener = button("Deny with a note").parentElement!;
    expect(opener.previousElementSibling).toBe(button("Deny"));
    expect(opener.classList.contains("ml-auto")).toBe(false);
    const explainer = "Approve or deny. The agent continues with your decision.";
    expect(screen.getByText(explainer).closest("[hidden]")).toBeNull();
    addNote();
    await tick(200);
    const collapsed = screen.queryByText(explainer);
    if (collapsed) expect(collapsed.closest("[hidden]")).not.toBeNull();
    fireEvent.click(button("Cancel"));
    expect(screen.getByText(explainer).closest("[hidden]")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "A note for the agent" })).toBeNull();
    expectControlsEnabled();
    fireEvent.click(button("Deny with a note"));
    expect(screen.getByLabelText<HTMLTextAreaElement>("A note for the agent").value).toBe("");
    fireEvent.click(button("Cancel"));
    fireEvent.click(button("Approve"));
    await tick(5_000);
    expectSent(approved);
  });

  it("holds plain Deny without a message and removes both alternatives", async () => {
    await renderPage();
    fireEvent.click(button("Deny"));
    expectCountdown("Denying create_refund in 5 sec");
    await tick(4_999);
    expect(api.answerInput).not.toHaveBeenCalled();
    await tick(1);
    expectSent({ approved: false, actor: "Clara Moss" });
  });

  it.each(["pagehide", "unmount"])("sends once with keepalive on %s during the hold", async reason => {
    const page = await renderPage();
    fireEvent.click(button("Approve"));
    await tick(1_000);
    expect(api.answerInput).not.toHaveBeenCalled();
    if (reason === "pagehide") {
      await act(async () => { window.dispatchEvent(new Event("pagehide")); });
      expectSent(approved, true);
    }
    page.unmount();
    expectSent(approved, true);
    await tick(5_000);
    expectSent(approved, true);
  });

  it("reports another person's answer and reloads the session on conflict", async () => {
    vi.mocked(api.answerInput).mockRejectedValueOnce(new ApiError(409, "Conflict", "input_already_resolved"));
    await renderPage();
    const pending = Promise.withResolvers<PendingInput[]>();
    vi.mocked(api.listPendingInputs).mockReturnValueOnce(pending.promise);
    fireEvent.click(button("Approve"));
    expect(api.getSession).toHaveBeenCalledTimes(1);
    await tick(5_000);
    expect(toast().getByText("Someone already answered this.")).toBeTruthy();
    expect(api.getSession).toHaveBeenCalledTimes(2);
    expect(api.listPendingInputs).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: /^(Approve|Deny)$/ })).toBeNull();
    await act(async () => pending.resolve([approval]));
    expect(screen.queryByRole("button", { name: /^(Approve|Deny)$/ })).toBeNull();
  });

  it("offers the next question while stale reads still include the resolved approval", async () => {
    const next: PendingInput = {
      ...approval, id: "inp_2", runId: "run_2", runStartedAt: now, kind: "question", prompt: { question: "Which order?" },
    };
    vi.mocked(api.listPendingInputs).mockResolvedValue([approval, next]);
    vi.mocked(api.answerInput).mockRejectedValueOnce(new ApiError(409, "Conflict", "input_already_resolved"));
    await renderPage();
    fireEvent.click(button("Approve"));
    await tick(5_000);
    expect(toast().getByText("Someone already answered this.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^(Approve|Deny)$/ })).toBeNull();
    expect(screen.getByText("“Which order?”")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "#51302" } });
    fireEvent.click(button("Send"));
    await tick(5_000);
    expect(api.answerInput).toHaveBeenLastCalledWith("agt_1", "inp_2",
      { approved: true, actor: "Clara Moss", answer: "#51302" }, { keepalive: false });
  });

  it("reports expiry inline and prevents another answer", async () => {
    vi.mocked(api.answerInput).mockRejectedValueOnce(new ApiError(410, "Gone", "input_expired"));
    await renderPage();
    fireEvent.click(button("Approve"));
    await tick(5_000);
    expect(screen.getByRole("alert").textContent).toBe("This expired before your answer arrived.");
    expect(button("Approve").getAttribute("aria-disabled")).toBe("true");
    expect(button("Deny").getAttribute("aria-disabled")).toBe("true");
  });

  it("says nothing ran and retries a failed approval immediately, once", async () => {
    const log = failNextSend();
    await renderPage();
    button("Approve").focus();
    fireEvent.click(button("Approve"));
    await tick(5_000);
    expectControlsEnabled();
    expect(document.activeElement).toBe(button("Approve"));
    await expectRetry("Your approval didn't reach returns-agent. Nothing ran.", approved, log);
  });

  it("preserves a typed note and lets the developer retry after a failed send", async () => {
    const log = failNextSend();
    await renderPage();
    addNote();
    fireEvent.click(button("Deny"));
    await tick(5_000);
    expectControlsEnabled(["Deny", "Cancel"]);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "A note for the agent" }).value).toBe(note);
    await expectRetry("Your denial didn't reach returns-agent.", { approved: false, message: note, actor: "Clara Moss" }, log);
  });
});

describe("Question", () => {
  const question = "Which order is this about: #50977 or #51012?";

  function renderQuestion(actor = "Ben Walsh", agent = "returns-agent") {
    vi.mocked(api.getSession).mockResolvedValue({ ...session, agent, key: actor, lastRun: { ...paused, actor } });
    vi.mocked(api.listPendingInputs).mockResolvedValue([{
      ...approval, kind: "question", actor, prompt: { question, options: ["#50977", "#51012"] },
    }]);
    return renderPage();
  }

  it("quotes the question, offers both suggestions and needs an answer before Send", async () => {
    await renderQuestion();
    expect(screen.getByRole("heading", { name: "returns-agent asked a question" })).toBeTruthy();
    expect(screen.getByText(`“${question}”`)).toBeTruthy();
    const options = within(screen.getByRole("group", { name: "Suggested answers" }));
    expect(options.getAllByRole("button").map(b => b.textContent)).toEqual(["#50977", "#51012"]);
    expect(screen.getByText("Your answer is sent to the agent as Ben's reply.")).toBeTruthy();
    expect(button("Send").disabled).toBe(true);
    const field = screen.getByRole("textbox", { name: "Your answer" });
    fireEvent.change(field, { target: { value: "   " } });
    expect(button("Send").disabled).toBe(true);
    fireEvent.change(field, { target: { value: "Both" } });
    expect(button("Send").disabled).toBe(false);
  });

  it("describes the reply without treating an opaque actor id as a name", async () => {
    await renderQuestion("usr_8812");
    expect(screen.getByText("Your answer is sent to the agent as the reply to its question.")).toBeTruthy();
  });

  it("removes a question on conflict even when it is still listed as pending", async () => {
    vi.mocked(api.answerInput).mockRejectedValueOnce(new ApiError(409, "Conflict", "input_already_resolved"));
    await renderQuestion();
    fireEvent.click(button("#50977"));
    await tick(5_000);
    expect(toast().getByText("Someone already answered this.")).toBeTruthy();
    expect(screen.queryByLabelText("Your answer")).toBeNull();
    expect(screen.queryByRole("group", { name: "Suggested answers" })).toBeNull();
  });

  it("retries a failed answer immediately, once, as the same person", async () => {
    const log = failNextSend();
    await renderQuestion("Ben Walsh", "support-agent");
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "  Both  " } });
    fireEvent.click(button("Send"));
    await tick(5_000);
    await expectRetry("Your answer didn't reach support-agent.", { approved: true, answer: "Both", actor: "Ben Walsh" }, log);
  });

  it("returns focus to the pressed suggestion after Undo", async () => {
    await renderQuestion();
    button("#51012").focus();
    fireEvent.click(button("#51012"));
    expectCountdown("Sending your answer in 5 sec");
    fireEvent.click(panelUndo());
    expect(document.activeElement).toBe(button("#51012"));
    await tick(5_000);
    expect(api.answerInput).not.toHaveBeenCalled();
  });

  it("keeps the draft on Undo and gives a corrected answer its own full five seconds", async () => {
    await renderQuestion();
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your answer" });
    fireEvent.change(field, { target: { value: "The first order" } });
    button("Send").focus();
    fireEvent.click(button("Send"));
    await tick(4_000);
    fireEvent.click(panelUndo());
    expect(document.activeElement).toBe(button("Send"));
    expect(field.value).toBe("The first order");
    expect(field.readOnly).toBe(false);

    fireEvent.change(field, { target: { value: "The second order" } });
    fireEvent.click(button("Send"));
    await tick(4_999);
    expect(api.answerInput).not.toHaveBeenCalled();
    await tick(1);
    expectSent({ approved: true, answer: "The second order", actor: "Ben Walsh" });
  });

  it.each(["Ctrl+Enter", "⌘+Enter", "Send", "suggestion"])("holds Ben's answer for five seconds via %s", async method => {
    await renderQuestion();
    const field = screen.getByRole("textbox", { name: "Your answer" });
    const typed = "It's the second order.";
    fireEvent.change(field, { target: { value: typed } });
    if (method === "suggestion") fireEvent.click(button("#50977"));
    else if (method === "Send") fireEvent.click(button("Send"));
    else fireEvent.keyDown(field, { key: "Enter", ctrlKey: method === "Ctrl+Enter", metaKey: method === "⌘+Enter" });

    expect(screen.getByRole("status").textContent).toContain("Sending your answer. It reaches returns-agent in 5 sec.");
    expect(toast().getByRole("button", { name: "Undo" })).toBeTruthy();
    expectCountdown("Sending your answer in 5 sec");
    for (const name of ["#50977", "#51012"]) {
      const pressed = method === "suggestion" && name === "#50977";
      expect(button(name).getAttribute("aria-disabled")).toBe("true");
      expect(button(name).classList.contains("border-foreground")).toBe(pressed);
      expect(button(name).classList.contains("opacity-50")).toBe(!pressed);
    }
    fireEvent.click(button("#51012"));
    await tick(1_000);
    expectCountdown("Sending your answer in 4 sec");
    await tick(3_999);
    expect(api.answerInput).not.toHaveBeenCalled();
    await tick(1);
    expectSent({ approved: true, answer: method === "suggestion" ? "#50977" : typed, actor: "Ben Walsh" });
    expect(toast().getByText("Sent. returns-agent has your answer and is working again.")).toBeTruthy();
  });
});

async function pressStrayKeys(target: HTMLElement, hold: string) {
  const keys = [
    { key: "Tab" }, { key: "Tab", shiftKey: true }, { key: "Enter" }, { key: " ", code: "Space" }, { key: "a" },
    { key: "z", metaKey: true }, { key: "z", ctrlKey: true }, { key: "Backspace" },
  ];
  if (!target.matches("button")) keys.push({ key: "Escape" });
  for (const event of keys) {
    target.focus();
    expect(document.activeElement).toBe(target);
    fireEvent.keyDown(target, event);
    fireEvent.keyUp(target, event);
    await tick(200); // Longer than the toast's exit animation.
    const countdown = screen.getByRole("status").querySelector('[aria-hidden="true"]');
    expect(countdown?.textContent, JSON.stringify(event)).toContain(hold);
    expect(toast().getByRole("button", { name: "Undo" }).closest(".opacity-0")).toBeNull();
  }
  await tick(now + 4_999 - Date.now());
  expect(api.answerInput).not.toHaveBeenCalled();
  expect(toast().getByText(hold + " It reaches returns-agent in 1 sec.")).toBeTruthy();
  expect(toast().getByRole("button", { name: "Undo" })).toBeTruthy();
  await tick(1);
}

it("keeps Undo visible through stray keys on a held approval", async () => {
  await renderPage();
  fireEvent.click(button("Approve"));
  await pressStrayKeys(button("Copy ID"), "Approving create_refund.");
  expectSent(approved);
});

it("keeps Undo visible through stray keys including Escape in the note field", async () => {
  await renderPage();
  const field = addNote();
  fireEvent.click(button("Deny"));
  await pressStrayKeys(field, "Denying create_refund.");
  expectSent({ approved: false, message: note, actor: "Clara Moss" });
});

it("keeps Undo visible through stray keys including Escape in the answer field", async () => {
  vi.mocked(api.listPendingInputs).mockResolvedValue([{ ...approval, kind: "question", prompt: { question: "Which order?" } }]);
  await renderPage();
  const field = screen.getByLabelText("Your answer");
  fireEvent.change(field, { target: { value: "#51302" } });
  fireEvent.click(button("Send"));
  await pressStrayKeys(field, "Sending your answer.");
  expectSent({ approved: true, answer: "#51302", actor: "Clara Moss" });
});

it("keeps Undo visible if a live update brings back the composer and it receives Escape", async () => {
  await renderPage();
  fireEvent.click(button("Approve"));
  vi.mocked(api.listPendingInputs).mockResolvedValue([]);
  vi.mocked(api.getSession).mockResolvedValue({ ...session, lastRun: resumed, status: "running", activeRunId: resumed.id });
  const [, notify] = vi.mocked(api.followSession).mock.calls[0];
  act(() => notify({ seq: 2, runId: resumed.id, type: "input_resolved", at: now, data: {} }));
  await tick(300);
  await pressStrayKeys(screen.getByLabelText(/^Talk to this agent/), "Approving create_refund.");
  expect(api.sendMessage).not.toHaveBeenCalled();
  expectSent(approved);
});

it("leaves client tools to the app but lets the operator stop the waiting run after confirmation", async () => {
  const input = { ...approval, runId: "run_client", prompt: { clientTool: true, tool: "lookup_order", args: {} } };
  vi.mocked(api.listPendingInputs).mockResolvedValue([input]);
  vi.mocked(api.cancelRun).mockResolvedValue({ ...paused, id: input.runId, status: "cancelled" });
  await renderPage();
  expect(screen.getByText("Your app answers this one through the API, so it can't be answered here.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^(Approve|Deny|Send)$/ })).toBeNull();

  fireEvent.click(livePanel().getByRole("button", { name: "Stop run" }));
  const confirm = () => within(livePanel().getByRole("group", { name: "Stop this run" }));
  expect(confirm().getByText(/^Stop this run now\?/)).toBeTruthy();
  fireEvent.click(confirm().getByRole("button", { name: "Keep waiting" }));
  expect(livePanel().queryByRole("group", { name: "Stop this run" })).toBeNull();
  expect(api.cancelRun).not.toHaveBeenCalled();

  fireEvent.click(button("Stop run"));
  expect(api.cancelRun).not.toHaveBeenCalled();
  fireEvent.click(confirm().getByRole("button", { name: "Stop run" }));
  await tick(0);
  expect(api.cancelRun).toHaveBeenCalledExactlyOnceWith(session.id, input.runId);
  expect(api.answerInput).not.toHaveBeenCalled();
});

it("shows the oldest pause first and moves to the next one after an answer", async () => {
  const newer: PendingInput = {
    ...approval, id: "inp_2", runId: "run_2", runStartedAt: now - minute, actor: "Ben Walsh", prompt: { tool: "send_receipt" },
  };
  // listPendingInputs returns inputs in ascending runStartedAt order.
  vi.mocked(api.listPendingInputs).mockResolvedValueOnce([approval, newer]).mockResolvedValue([newer]);
  await renderPage();
  expect(screen.getByText("1 more is waiting after this one.")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "returns-agent wants to run create_refund" })).toBeTruthy();
  expect(screen.queryByText("send_receipt")).toBeNull();
  fireEvent.click(button("Approve"));
  await tick(5_000);
  expectSent(approved);
  expect(screen.getByRole("heading", { name: "returns-agent wants to run send_receipt" })).toBeTruthy();
  expect(screen.queryByText("1 more is waiting after this one.")).toBeNull();
  expectControlsEnabled();
  fireEvent.click(button("Deny"));
  await tick(5_000);
  expect(api.answerInput).toHaveBeenCalledTimes(2);
  expect(api.answerInput).toHaveBeenLastCalledWith("agt_1", "inp_2",
    { approved: false, actor: "Ben Walsh" }, { keepalive: false });
});

it("keeps the next pause answerable when the previous answer expires after the panel moved on", async () => {
  const newer: PendingInput = {
    ...approval, id: "inp_2", runId: "run_2", runStartedAt: now - minute, actor: "Ben Walsh", prompt: { tool: "send_receipt" },
  };
  let notify: (() => void) | undefined;
  vi.mocked(api.followSession).mockImplementation((_id, onEvent) => {
    notify = () => onEvent({ seq: 2, runId: "run_1", type: "input_resolved", at: now, data: {} });
    return new Promise(() => {});
  });
  const expired = Promise.withResolvers<SessionRun>();
  vi.mocked(api.answerInput).mockReturnValueOnce(expired.promise);
  vi.mocked(api.listPendingInputs).mockResolvedValueOnce([approval, newer]).mockResolvedValue([newer]);
  await renderPage();
  fireEvent.click(button("Approve"));
  await tick(5_000);
  act(() => notify?.());
  await tick(300);
  expect(screen.getByRole("heading", { name: "returns-agent wants to run send_receipt" })).toBeTruthy();
  await act(async () => expired.reject(new ApiError(410, "Gone", "input_expired")));
  await tick(0);
  expect(screen.queryByRole("alert")).toBeNull();
  expectControlsEnabled();
});

describe("Running and queued runs", () => {
  const running: SessionRun = {
    ...paused, id: "run_2", status: "running", startedAt: now - 6 * minute, usage: { ...paused.usage, costUsd: 0.12 },
  };
  const boots = "Do the Fjell boots run small?";

  beforeEach(() => {
    vi.mocked(api.listPendingInputs).mockResolvedValue([]);
    vi.mocked(api.listSessionEvents).mockResolvedValue([]);
    vi.mocked(api.getSession).mockResolvedValue({ ...session, status: "running", activeRunId: "run_2", lastRun: running });
    vi.mocked(api.getSessionHistory).mockResolvedValue({
      messages: [{ ...request, at: running.startedAt, runId: "run_2", text: boots }], earlier: null,
    });
    vi.mocked(api.cancelRun).mockResolvedValue({ ...running, status: "cancelled" });
  });

  it("shows Just started for the first second, then the elapsed working time", async () => {
    vi.mocked(api.getSession).mockResolvedValue({
      ...session, status: "running", activeRunId: running.id, lastRun: { ...running, startedAt: now },
    });
    await renderPage();
    expect(livePanel().getByText("Just started")).toBeTruthy();
    expect(screen.queryByText("Working for 0 sec")).toBeNull();
    await tick(999);
    expect(livePanel().getByText("Just started")).toBeTruthy();
    await tick(1);
    expect(livePanel().getByText("Working for 1 sec")).toBeTruthy();
    expect(screen.queryByText("Just started")).toBeNull();
  });

  it("leaves the schedule's message unmarked in Steps so far", async () => {
    vi.mocked(api.listSessionSchedules).mockResolvedValue([{
      id: "sch", cron: "0 2 * * *", intervalSeconds: null, timeZone: "UTC", enabled: true, prompt: boots, nextDueAt: now + day,
    }]);
    await renderPage();
    const row = livePanel().getByText(`“${boots}”`).closest("li")!;
    expect(within(row).getByText("Schedule").querySelector(".invisible")).not.toBeNull();
  });

  it("shows time, spend, Clara's message and what is working now", async () => {
    await renderPage();
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "returns-agent is working" })).toBeTruthy();
    expect(screen.getByText("Working for 6 min")).toBeTruthy();
    expect(screen.getByText("$0.1200 on this run so far")).toBeTruthy();
    const steps = within(screen.getByRole("region", { name: "returns-agent is working" })).getAllByRole("listitem");
    expect(steps).toHaveLength(2);
    expect(within(steps[0]).getByText("Person").querySelector(".invisible")).not.toBeNull();
    expect(within(steps[0]).getByText(`“${boots}”`)).toBeTruthy();
    expect(within(steps[1]).getByText("Working now")).toBeTruthy();
  });

  it("shows a denial note in Steps so far without marking the tool as failed", async () => {
    vi.mocked(api.getSessionHistory).mockResolvedValue({ earlier: null, messages: [
      { seq: 1, runId: running.id, at: running.startedAt, role: "assistant", toolCalls: [{ id: "c", name: "create_refund" }] },
      { seq: 2, runId: running.id, at: now, role: "tool", toolResult: {
        callId: "c", ok: false, text: "Tool 'create_refund' was denied by human: Already refunded.",
      } },
    ] });
    await renderPage();
    const steps = within(screen.getByRole("region", { name: "returns-agent is working" }));
    const row = steps.getByText("create_refund").closest("li")!;
    expect(within(row).getByText("Denied “Already refunded.”")).toBeTruthy();
    expect(row.querySelector(".text-destructive, .bg-destructive")).toBeNull();
  });

  it("keeps a long run's steps short: the person's message, the latest four, and the rest on request", async () => {
    const calls: Message[] = Array.from({ length: 10 }, (_, i) => [
      { seq: 2 + 2 * i, at: running.startedAt, role: "assistant" as const, runId: "run_2", toolCalls: [{ id: `c${i}`, name: `tool_${i}` }] },
      { seq: 3 + 2 * i, at: running.startedAt, role: "tool" as const, runId: "run_2", toolResult: { callId: `c${i}`, ok: true } },
    ]).flat();
    vi.mocked(api.getSessionHistory).mockResolvedValue({
      messages: [{ ...request, at: running.startedAt, runId: "run_2", text: boots }, ...calls], earlier: null,
    });
    await renderPage();
    const panel = () => within(screen.getByRole("region", { name: "returns-agent is working" }));
    expect(panel().getAllByRole("listitem").map(item => item.textContent)).toEqual([
      expect.stringContaining(boots), "Show 6 more steps", ...[6, 7, 8, 9].map(i => expect.stringContaining(`tool_${i}`)),
      expect.stringContaining("Working now"),
    ]);
    fireEvent.click(panel().getByRole("button", { name: "Show 6 more steps" }));
    expect(panel().getAllByRole("listitem")).toHaveLength(12);
  });

  it("allows backing out and stops only after confirmation", async () => {
    await renderPage();
    fireEvent.click(button("Stop run"));
    const confirm = within(screen.getByRole("group", { name: "Stop this run" }));
    expect(confirm.getByText(
      "Stop this run now? Clara won't get a reply to this message. The session stays open, so a new message starts a new run.",
    )).toBeTruthy();
    expect(confirm.getByRole("button", { name: "Stop run" }).getAttribute("data-variant")).toBe("default");
    fireEvent.click(confirm.getByRole("button", { name: "Keep it running" }));
    expect(screen.queryByRole("group", { name: "Stop this run" })).toBeNull();
    expect(api.cancelRun).not.toHaveBeenCalled();

    fireEvent.click(button("Stop run"));
    expect(api.cancelRun).not.toHaveBeenCalled();
    fireEvent.click(button("Stop run"));
    await tick(0);
    expect(api.cancelRun).toHaveBeenCalledTimes(1);
    expect(api.cancelRun).toHaveBeenCalledWith("agt_1", "run_2");
    expect(toast().getByText("Stopped. The run stays in this session, with its steps so far.")).toBeTruthy();
  });

  const queuedBecause = (detail?: string) => vi.mocked(api.listAdmissionEvents).mockResolvedValue({
    events: detail ? [{ id: 1, at: now, tenantId: "t", kind: "queued", origin: "api", runId: running.id, detail }] : [],
  } as never);
  const queuedBehind: SessionDetail = {
    ...session, key: "ticket-123", status: "running", activeRunId: "run_live",
    lastRun: { ...running, status: "queued", actor: "usr_8812" },
  };

  it("opens the run a queued message is waiting for when there is no admission cause", async () => {
    history.replaceState(null, "", "/console/sessions/agt_1");
    const open = vi.spyOn(drawers, "openDrawer");
    vi.mocked(api.getSession).mockResolvedValue(queuedBehind);
    queuedBecause();
    await renderPage();
    await tick(0);
    const current = livePanel().getByRole("button", { name: "the current run" });
    expect(current.closest("p")!.textContent).toBe("It starts when the current run finishes.");
    fireEvent.click(current);
    expect(open).toHaveBeenCalledExactlyOnceWith("run", "run_live");
    expect(location.search).toBe("?run=run_live");
  });

  it.each([
    [10, "All 10 slots are busy. It starts when one frees up."],
    [null, "Every slot is busy. It starts when one frees up."],
  ] as const)("says every slot is busy and offers a higher limit when it waited for a slot (limit %s)", async (limit, sentence) => {
    vi.mocked(api.getSession).mockResolvedValue(queuedBehind);
    vi.mocked(api.getLimits).mockResolvedValue({
      concurrentSessions: { limit, busy: 10, queued: 1 }, tier: "x", rateLimitRpm: 1,
    });
    queuedBecause("concurrency");
    await renderPage();
    await tick(0);
    expect(screen.getByText(sentence).textContent).toBe(sentence);
    const panel = screen.getByRole("region", { name: "returns-agent is queued" });
    expect(panel.textContent).not.toContain("It starts when the current run finishes.");
    expect(livePanel().queryByRole("button", { name: "the current run" })).toBeNull();
    expect(screen.getByRole("link", { name: "Raise your limit" }).getAttribute("href")).toContain("settings/billing?from=limit");
  });

  it("names a rate-limit wait and offers no higher limit", async () => {
    vi.mocked(api.getSession).mockResolvedValue({ ...session, key: "ticket-123", lastRun: { ...running, status: "queued", actor: "usr_8812" } });
    queuedBecause("rate_limit");
    await renderPage();
    await tick(0);
    expect(screen.getByText("Waiting out a rate limit. It starts on its own in a moment.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Raise your limit" })).toBeNull();
  });

  it("gives no reason when the cause is unknown and no other run is active", async () => {
    vi.mocked(api.getSession).mockResolvedValue({ ...session, key: "ticket-123", lastRun: { ...running, status: "queued", actor: "usr_8812" } });
    queuedBecause();
    await renderPage();
    await tick(0);
    expect(screen.getByText("It starts on its own.")).toBeTruthy();
    expect(livePanel().queryByRole("button", { name: "the current run" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Raise your limit" })).toBeNull();
  });

  const stopped = "Stopped. The run stays in this session, with its steps so far.";
  it.each([
    { evidence: "no work", inputTokens: 0, toolSteps: [], toastText: "Cancelled. The run never started." },
    { evidence: "input tokens", inputTokens: 1, toolSteps: [], toastText: stopped },
    { evidence: "a tool step", inputTokens: 0, toolSteps: [{ id: "t", name: "read", ok: true }], toastText: stopped },
  ])("cancels a queued run and reports $evidence from the returned record", async ({ inputTokens, toolSteps, toastText }) => {
    const queued: SessionRun = { ...running, status: "queued", usage: { ...running.usage, inputTokens: 0, outputTokens: 0, costUsd: 0 } };
    vi.mocked(api.getSession).mockResolvedValue({ ...session, lastRun: queued });
    vi.mocked(api.cancelRun).mockResolvedValue({ ...queued, status: "cancelled", usage: { ...queued.usage, inputTokens }, toolSteps });
    await renderPage();
    fireEvent.click(button("Cancel run"));
    const confirm = within(screen.getByRole("group", { name: "Cancel this run" }));
    expect(api.cancelRun).not.toHaveBeenCalled();
    fireEvent.click(confirm.getByRole("button", { name: "Cancel run" }));
    await tick(0);
    expect(api.cancelRun).toHaveBeenCalledOnce();
    expect(api.cancelRun).toHaveBeenCalledWith(session.id, queued.id);
    expect(toast().getByText(toastText)).toBeTruthy();
  });

  it("explains the queue position and slot limit, and lets Clara keep her place", async () => {
    vi.mocked(api.getSession).mockResolvedValue({
      ...session, lastRun: { ...running, status: "queued", queuedAt: now - 2 * minute, queuePosition: 3 },
    });
    vi.mocked(api.getLimits).mockResolvedValue({
      concurrentSessions: { limit: 10, busy: 10, queued: 1 }, tier: "x", rateLimitRpm: 1,
    });
    queuedBecause("concurrency");
    await renderPage();
    expect(screen.getByText("Queued")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "returns-agent is queued" })).toBeTruthy();
    expect(screen.getByText("Queued 2 min")).toBeTruthy();
    expect(screen.getByText("3rd in line")).toBeTruthy();
    await tick(0);
    expect(screen.getByText(
      "All 10 slots are busy. It starts when one frees up. Clara sees a slower first reply, not an error.",
    )).toBeTruthy();
    expect(screen.getByLabelText(/^Talk to this agent/)).toBeTruthy();
    fireEvent.click(button("Cancel run"));
    const confirm = within(screen.getByRole("group", { name: "Cancel this run" }));
    expect(confirm.getByRole("button", { name: "Cancel run" })).toBeTruthy();
    expect(confirm.getByText(
      "Take this run out of the queue? It won't run. The session stays open, so a new message starts a new run.",
    )).toBeTruthy();
    fireEvent.click(confirm.getByRole("button", { name: "Keep it queued" }));
    expect(screen.queryByRole("group", { name: "Cancel this run" })).toBeNull();
    expect(api.cancelRun).not.toHaveBeenCalled();
  });
});

it.each([
  { reduce: false, behavior: "smooth" },
  { reduce: true, behavior: "instant" },
])("shows the sent message immediately and scrolls with $behavior motion only on See it live", async ({ reduce, behavior }) => {
  const media = window.matchMedia;
  const preference = "(prefers-reduced-motion: reduce)";
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ ...media(query), matches: reduce && query === preference })));
  const live = Promise.withResolvers<SessionDetail>();
  const run: SessionRun = { ...paused, id: `sent_${behavior}`, status: "running", actor: undefined, startedAt: now };
  const text = "Check the refund status";
  // The old panel stays live until the session read catches up with the new run.
  vi.mocked(api.getSession).mockResolvedValueOnce({ ...session, status: "running", activeRunId: resumed.id, lastRun: resumed })
    .mockReturnValue(live.promise);
  vi.mocked(api.listPendingInputs).mockResolvedValue([]);
  vi.mocked(api.getSessionHistory).mockResolvedValue({ messages: [], earlier: null });
  vi.mocked(api.sendMessage).mockResolvedValue(run);
  await renderPage();
  const historyRead = Promise.withResolvers<SessionHistory>();
  vi.mocked(api.getSessionHistory).mockReturnValue(historyRead.promise);
  fireEvent.change(screen.getByLabelText(/^Talk to this agent/), { target: { value: text } });
  fireEvent.click(button("Send to the agent"));
  await tick(0);
  expect(api.sendMessage).toHaveBeenCalledWith(session.id, text, undefined, { whileRunning: "queue" });
  expect(JSON.parse(localStorage.getItem(storageKey)!)[0]).toBe(run.id);
  const exchange = () => within(document.getElementById(run.id)!);
  expect(exchange().getByText("You, to the agent")).toBeTruthy();
  expect(exchange().getByText(text)).toBeTruthy();
  expect(exchange().getByText("returns-agent is working on it")).toBeTruthy();
  expect(window.scrollTo).not.toHaveBeenCalled();
  await act(async () => live.resolve({ ...session, status: "running", activeRunId: run.id, lastRun: run }));
  expect(exchange().getByRole("button", { name: "See it live" })).toBeTruthy();
  await act(async () => historyRead.resolve({ messages: [{ ...request, at: now, text, runId: run.id }], earlier: null }));
  expect(screen.getAllByText(text)).toHaveLength(1);
  expect(exchange().getByText("You, to the agent")).toBeTruthy();
  expect(screen.queryByText(/live above/)).toBeNull();
  const panel = within(screen.getByRole("region", { name: "returns-agent is working" }));
  expect(panel.getByRole("heading", { name: "Steps so far" })).toBeTruthy();
  const row = panel.getByText(`“${text}”`).closest("li")!;
  expect(within(row).getByText("You").querySelector(".invisible")).not.toBeNull();
  expect(window.scrollTo).not.toHaveBeenCalled();
  fireEvent.click(exchange().getByRole("button", { name: "See it live" }));
  expect(document.activeElement).toBe(panel.getByRole("heading", { name: "returns-agent is working" }));
  expect(window.matchMedia).toHaveBeenCalledWith(preference);
  expect(window.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior });
});

it("stops saying the agent is working three seconds after completion even if history still lacks the sent message", async () => {
  const run: SessionRun = { ...paused, id: "sent", status: "running", actor: undefined, startedAt: now };
  vi.mocked(api.getSession).mockResolvedValueOnce({ ...session, lastRun: null })
    .mockResolvedValue({ ...session, status: "running", activeRunId: run.id, lastRun: run });
  vi.mocked(api.listPendingInputs).mockResolvedValue([]);
  vi.mocked(api.getSessionHistory).mockResolvedValue({ messages: [], earlier: null });
  vi.mocked(api.sendMessage).mockResolvedValue(run);
  await renderPage();
  const historyRead = Promise.withResolvers<SessionHistory>();
  vi.mocked(api.getSessionHistory).mockReturnValue(historyRead.promise);
  fireEvent.change(screen.getByLabelText(/^Talk to this agent/), { target: { value: "Check the refund" } });
  fireEvent.click(button("Send to the agent"));
  await tick(0);
  expect(screen.getByRole("heading", { name: "returns-agent is working" })).toBeTruthy();
  expect(screen.getByText("Check the refund")).toBeTruthy();

  await tick(100);
  const ended: SessionRun = { ...run, status: "completed", endedAt: Date.now() };
  vi.mocked(api.getSession).mockResolvedValue({ ...session, lastRun: ended });
  vi.mocked(api.listSessionRuns).mockResolvedValue([ended]);
  const [, notify] = vi.mocked(api.followSession).mock.calls[0];
  act(() => notify({ seq: 2, runId: run.id, type: "run_completed", at: Date.now(), data: {} }));
  await tick(300);
  expect(screen.getByText("Idle")).toBeTruthy();
  await tick(2_999);
  expect(screen.getByText("returns-agent is working on it")).toBeTruthy();
  await tick(1);
  expect(screen.queryByText("returns-agent is working on it")).toBeNull();
  expect(screen.queryByRole("button", { name: "See it live" })).toBeNull();
  expect(screen.getByText("Completed")).toBeTruthy();
});

describe("Leaving with a decision on hold", () => {
  const here = "/console/sessions/agt_1";
  beforeEach(() => {
    navigate("sessions/agt_1", { replace: true });
  });

  function prompt(description: string) {
    return within(screen.getByRole("alertdialog", { name: "Send your decision now?", description }));
  }

  it("asks on navigate and Stay keeps the original approval deadline", async () => {
    await renderPage();
    fireEvent.click(button("Approve"));
    await tick(1_000);
    act(() => navigate("sessions"));
    const dialog = prompt("Approving create_refund is still in its 5-second hold. Leaving sends it now.");
    expect(location.pathname).toBe(here);
    expect(dialog.getByRole("button", { name: "Send and leave" })).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Stay" }));
    await tick(200);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(panelUndo()).toBeTruthy();
    await tick(3_799);
    expect(api.answerInput).not.toHaveBeenCalled();
    await tick(1);
    expectSent(approved);
    expect(location.pathname).toBe(here);
  });

  it("waits for a denial before following a link and sends only once without keepalive", async () => {
    const sent = Promise.withResolvers<SessionRun>();
    vi.mocked(api.answerInput).mockReturnValueOnce(sent.promise);
    await renderPage();
    addNote();
    fireEvent.click(button("Deny"));
    fireEvent.click(screen.getByRole("link", { name: "returns-agent" }));
    const dialog = prompt("Denying create_refund is still in its 5-second hold. Leaving sends it now.");
    expect(api.answerInput).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Send and leave" }));
    const denial = { approved: false, message: note, actor: "Clara Moss" };
    expectSent(denial);
    expect(location.pathname).toBe(here);
    await tick(5_000);
    expect(location.pathname).toBe(here);
    await act(async () => sent.resolve(resumed));
    expect(location.pathname).toBe("/console/agents/returns-agent");
    expectSent(denial);
  });

  it("stays on the session with an inline retry when Send and leave fails", async () => {
    const log = failNextSend();
    vi.mocked(api.getSession).mockResolvedValue({ ...session, agent: "support-agent" });
    vi.mocked(api.listPendingInputs).mockResolvedValue([{ ...approval, kind: "question", prompt: { question: "Which order?" } }]);
    await renderPage();
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "#51302" } });
    fireEvent.click(button("Send"));
    act(() => navigate("sessions/agt_2"));
    const dialog = prompt("Your answer is still in its 5-second hold. Leaving sends it now.");
    fireEvent.click(dialog.getByRole("button", { name: "Send and leave" }));
    await tick(200);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(location.pathname).toBe(here);
    await expectRetry("Your answer didn't reach support-agent.", { ...approved, answer: "#51302" }, log);
    expect(location.pathname).toBe(here);
  });

  it("lets this session's Runs tab open without a prompt or an early send", async () => {
    const page = await renderPage();
    fireEvent.click(button("Approve"));
    act(() => navigate("sessions/agt_1/runs"));
    expect(location.pathname).toBe(here + "/runs");
    page.rerender(<SessionPage id="agt_1" tab="runs" />);
    await tick(4_999);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.answerInput).not.toHaveBeenCalled();
    await tick(1);
    expectSent(approved);
  });

  it("keeps a clicked link's filter when the hold expires while the leave dialog is open", async () => {
    const sent = Promise.withResolvers<SessionRun>();
    vi.mocked(api.answerInput).mockReturnValueOnce(sent.promise);
    await renderPage();
    render(<Link to="sessions?show=waiting">Waiting sessions</Link>);
    fireEvent.click(button("Approve"));
    fireEvent.click(screen.getByRole("link", { name: "Waiting sessions" }));
    const dialog = prompt("Approving create_refund is still in its 5-second hold. Leaving sends it now.");
    await tick(5_000);
    expectSent(approved);
    fireEvent.click(dialog.getByRole("button", { name: "Send and leave" }));
    await tick(100);
    expect(location.pathname).toBe(here);
    await act(async () => sent.resolve(resumed));
    expectSent(approved);
    expect(location.pathname + location.search).toBe("/console/sessions?show=waiting");
  });

  it("holds Back at the session until Send and leave succeeds", async () => {
    navigate("sessions?show=waiting", { replace: true });
    navigate("sessions/agt_1");
    await renderPage();
    fireEvent.click(button("Approve"));
    history.back();
    await tick(100);
    const dialog = prompt("Approving create_refund is still in its 5-second hold. Leaving sends it now.");
    expect(location.pathname).toBe(here);
    expect(api.answerInput).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Send and leave" }));
    await tick(100);
    expectSent(approved);
    expect(location.pathname + location.search).toBe("/console/sessions?show=waiting");
  });
});

describe("Session header and tabs", () => {
  function expectTabs(names: string[], current: string) {
    const tabs = within(screen.getByRole("navigation", { name: "Session" }));
    expect(tabs.getAllByRole("link").map(link => link.textContent)).toEqual(names);
    expect(tabs.getByRole("link", { current: "page" }).textContent).toBe(current);
  }

  it("opens a person's Conversation and tells it which run the live panel already shows", async () => {
    await renderPage();
    expect(screen.getByRole("heading", { name: "Clara Moss", level: 1 })).toBeTruthy();
    const rail = within(screen.getByRole("complementary", { name: "Clara Moss" }));
    expect(rail.getByRole("heading", { name: "Clara Moss" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "returns-agent" }).getAttribute("href")).toBe("/console/agents/returns-agent");
    const status = screen.getByText("Waiting for an answer");
    expect(status.querySelector('[aria-hidden="true"].bg-foreground')).not.toBeNull();
    expectTabs(["Conversation", "Runs", "Evals", "Files", "Schedules", "Settings"], "Conversation");
    expect(screen.getByText("This is the session's first run. It's live above.")).toBeTruthy();
    expect(screen.queryByText(request.text!)).toBeNull();
    expect(screen.queryByLabelText(/^Talk to this agent/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Send to the agent" })).toBeNull();
  });

  it("opens a person's explicit Conversation tab without a summary when history has none", async () => {
    vi.mocked(api.getSession).mockResolvedValue({ ...session, lastRun: { ...paused, status: "completed" } });
    vi.mocked(api.listPendingInputs).mockResolvedValue([]);
    await renderPage("conversation");
    expectTabs(["Conversation", "Runs", "Evals", "Files", "Schedules", "Settings"], "Conversation");
    expect(screen.getByText(request.text!)).toBeTruthy();
    expect(screen.getByRole("textbox", { name: /^Talk to this agent/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Earlier messages were summarized" })).toBeNull();
  });

  it("keeps the earlier conversation summary collapsed until requested", async () => {
    const summary = "Clara returned the boots after the deadline.";
    vi.mocked(api.getSessionHistory).mockResolvedValue({
      messages: [{ ...request, seq: 12 }], earlier: null, compaction: { id: "cmp_11", upToSeq: 10, summary },
    });
    await renderPage();
    const name = "Earlier messages were summarized";
    const trigger = screen.getByRole("button", { name, expanded: false });
    expect(screen.queryByText(summary)).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name, expanded: true })).toBe(trigger);
    expect(screen.getByText(summary).closest("[hidden]")).toBeNull();
  });

  it("marks a completed handoff with a half-filled square after Idle in the header", async () => {
    vi.mocked(api.getSession).mockResolvedValue({
      ...session, state: "idle", handedOff: true, lastRun: { ...paused, status: "completed", endedAt: now - minute },
    });
    vi.mocked(api.listPendingInputs).mockResolvedValue([]);
    await renderPage();
    const meta = document.querySelector<HTMLElement>('[data-slot="detail-meta"]')!;
    expect(meta.textContent).toContain("Idle·Latest run handed off");
    const handoff = within(meta).getByText("Latest run handed off");
    expect(handoff.querySelector('[aria-hidden="true"]')!.className).toContain("transparent_50%");
  });

  it.each([
    { status: "failed", handedOff: true, waiting: false },
    { status: "completed", handedOff: false, waiting: false },
    { status: "completed", handedOff: true, waiting: true },
  ] as const)("omits the header handoff for $status, handedOff=$handedOff, waiting=$waiting", async ({ status, handedOff, waiting }) => {
    vi.mocked(api.getSession).mockResolvedValue({ ...session, handedOff, lastRun: { ...paused, status } });
    vi.mocked(api.listPendingInputs).mockResolvedValue(waiting ? [{ ...approval, runId: "another-run" }] : []);
    await renderPage();
    expect(screen.getByText(waiting ? "Waiting for an answer" : "Idle")).toBeTruthy();
    expect(screen.queryByText("Latest run handed off")).toBeNull();
  });

  it("marks Runs current when opened directly on an idle person's session", async () => {
    vi.mocked(api.getSession).mockResolvedValue({ ...session, lastRun: null });
    vi.mocked(api.listPendingInputs).mockResolvedValue([]);
    await renderPage("runs");
    expect(screen.getByText("Idle")).toBeTruthy();
    expectTabs(["Conversation", "Runs", "Evals", "Files", "Schedules", "Settings"], "Runs");
    expect(screen.queryByLabelText(/^Talk to this agent/)).toBeNull();
  });

  it.each([
    { speaker: "returns-agent", words: "I found two returns.", spoke: true },
    { speaker: "Schedule", words: "Review returns", spoke: false },
  ])("opens a job on Runs, shows its next run and attributes the quote to $speaker", async ({ speaker, words, spoke }) => {
    const prompt = { ...request, text: "Review returns" };
    const reply: Message = { ...request, seq: 2, role: "assistant", text: "I found two returns." };
    vi.mocked(api.getSessionHistory).mockResolvedValue({
      messages: spoke ? [prompt, reply, { ...prompt, seq: 3 }] : [prompt], earlier: null,
    });
    vi.mocked(api.listSessionSchedules).mockResolvedValue([{
      id: "sch", cron: "0 2 * * *", intervalSeconds: null, timeZone: "UTC", enabled: true,
      nextDueAt: +new Date(2026, 11, 15, 2), prompt: "Review returns",
    }]);
    vi.mocked(api.listRuns).mockResolvedValue({
      count: 1, truncated: false, nextCursor: null,
      runs: [{ id: "run_1", personId: "", startedAt: pausedAt, status: "input_required", costUsd: 0 } as Run],
      scope: { filters: {}, timeRange: { since: session.createdAt, untilExclusive: now } },
    });
    await renderPage();
    expectTabs(["Runs", "Conversation", "Evals", "Files", "Schedules", "Settings"], "Runs");
    expect(screen.queryByLabelText(/^Talk to this agent/)).toBeNull();
    expect(screen.getByText("Scheduled")).toBeTruthy();
    expect(screen.getByText("Every day at 2:00 AM UTC")).toBeTruthy();
    expect(screen.getByText("next run tomorrow at 2:00 AM")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "From the session" })).toBeTruthy();
    const quote = within(screen.getByRole("blockquote"));
    expect(quote.getByText(speaker)).toBeTruthy();
    expect(quote.getByText(`“${words}”`)).toBeTruthy();
  });

  it("copies the session id and acknowledges the clipboard write", async () => {
    await renderPage();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    fireEvent.click(button("Copy ID"));
    await tick(0);
    expect(writeText).toHaveBeenCalledWith("agt_1");
    expect(screen.getByRole("button", { name: /^Copied/ })).toBeTruthy();
  });

  it.each([403, 404])("stops the live session after access is lost (%i)", async status => {
    await renderPage();
    const [, notify, signal] = vi.mocked(api.followSession).mock.calls[0];
    vi.mocked(api.getSession).mockRejectedValue(new ApiError(status, "Unavailable"));
    notify({ seq: 2, runId: paused.id, type: "input_resolved", at: now, data: {} });
    await tick(300);
    expect(signal.aborted).toBe(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await tick(60_000);
    expect(api.followSession).toHaveBeenCalledTimes(1);
    expect(api.getSession).toHaveBeenCalledTimes(2);
  });

  it("keeps an agent slug beginning with agt_ on the agent page", async () => {
    vi.mocked(api.getSession).mockResolvedValue({ ...session, agent: "agt_support" });
    await renderPage();
    expect(screen.getByRole("link", { name: "agt_support" }).getAttribute("href")).toBe("/console/agents/agt_support?definition=1");
  });

  it("offers a way back to sessions when the session no longer exists", async () => {
    vi.mocked(api.getSession).mockRejectedValue(new ApiError(404, "nope", "agent_not_found"));
    await renderPage();
    await tick(60_000);
    expect(api.followSession).not.toHaveBeenCalled();
    expect(api.getSession).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { name: "Session not found" })).toBeTruthy();
    expect(screen.getByText("This session doesn't exist, or it was deleted.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to sessions" }).getAttribute("href")).toBe("/console/sessions");
  });
});

it("remembers both sides of a console exchange after a reload at the session's name", async () => {
  const run: SessionRun = { ...paused, id: "mine", status: "running", actor: undefined, startedAt: now };
  const text = "Check the ledger";
  vi.mocked(api.getSession).mockResolvedValue({ ...session, lastRun: null });
  vi.mocked(api.listPendingInputs).mockResolvedValue([]);
  vi.mocked(api.getSessionHistory).mockResolvedValue({ messages: [], earlier: null });
  vi.mocked(api.sendMessage).mockResolvedValue(run);
  const page = await renderPage();
  fireEvent.change(screen.getByLabelText(/^Talk to this agent/), { target: { value: text } });
  fireEvent.click(button("Send to the agent"));
  await tick(0);
  expect(screen.getByText("You, to the agent")).toBeTruthy();
  page.unmount();

  // Keep storage, but recreate the page and its sent-runs cache. The address uses the name, the record uses the ID.
  vi.resetModules();
  const { SessionPage: ReloadedPage } = await import("@/pages/sessions/session");
  const ended: SessionRun = { ...run, status: "completed", endedAt: now + 1_000 };
  vi.mocked(api.getSession).mockResolvedValue({ ...session, lastRun: ended });
  vi.mocked(api.listSessionRuns).mockResolvedValue([ended]);
  vi.mocked(api.getSessionHistory).mockResolvedValue({ earlier: null, messages: [
    { seq: 1, at: now, role: "user", runId: run.id, text },
    { seq: 2, at: now + 1_000, role: "assistant", runId: run.id, text: "Refund confirmed." },
  ] });
  const { readSentRuns, SentRunScope: ReloadedScope } = await import("@/pages/sessions/session/sent-runs");
  const reopened = render(<ReloadedScope value={scope}><ReloadedPage id={session.key} /></ReloadedScope>);
  await tick(0);
  const exchange = within(document.getElementById(run.id)!);
  const ask = exchange.getByText("You, to the agent").closest(".border-dashed")!;
  const reply = exchange.getByText("returns-agent, to you").closest(".border-dashed")!;
  expect(ask.contains(exchange.getByText(text))).toBe(true);
  expect(reply.contains(exchange.getByText("Refund confirmed."))).toBe(true);
  expect([...readSentRuns(scope, session.id)]).toEqual([run.id]);
  expect(readSentRuns(scope, session.key).size).toBe(0);

  reopened.unmount();
  const teammate = sentRunScope({ tenantId: "tenant_1", accountId: "teammate" });
  render(<ReloadedScope value={teammate}><ReloadedPage id={session.key} /></ReloadedScope>);
  await tick(0);
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getByText("Refund confirmed.")).toBeTruthy();
  expect(screen.queryByText("You, to the agent")).toBeNull();
  expect(screen.queryByText("returns-agent, to you")).toBeNull();
});
