import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DrawerHost } from "@/components/obs/drawer-host";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import type { HistoryMessage, Replay, SessionRun } from "@/lib/client/types";
import { readSentRuns, SentRunScope, sentRunScope } from "@/pages/sessions/session/sent-runs";
import { waitForDrawerFocus } from "./drawer-fixtures";
import { now, session } from "./finish-sessions-fixtures";

// Keep the real reads, polling and known-run map. A v3 run link can be read with or without its session.
vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  const { api, columns } = selectApi(true);
  return { columns, api: {
    ...api, getRun: vi.fn(), getSession: vi.fn(), listHistory: vi.fn(), sendMessage: vi.fn(),
    listReplayPoints: vi.fn(), startReplay: vi.fn(), getReplay: vi.fn(), cancelReplay: vi.fn(),
    getMe: async () => ({ name: "Maya" }),
    listSteps: async () => ({ steps: [], coverage: { truncated: false } }),
    listRunErrors: async () => [],
    modelCatalog: async () => [
      { id: "openai/gpt-6.2-sol", provider: "openai", modelId: "gpt-6.2-sol", input: [], cost: null, available: true },
    ],
  } };
});

const client = vi.mocked(api, true);
const scope = sentRunScope({ tenantId: session.tenantId, accountId: "me" });
const run: SessionRun = {
  id: "run_order", sessionId: session.id, status: "completed", title: "Order status", startedAt: now - 1000, endedAt: now,
  idempotencyKey: null, text: "", output: null, batchedInto: null, inputs: [], toolSteps: [], filesChanged: [], error: null,
  usage: { inputTokens: 10, outputTokens: 5, costUsd: .01, vmMs: 0 },
};
const prompt: HistoryMessage = { runId: run.id, seq: 1, at: now, role: "user", text: "Check order 482." };
const replay: Replay = {
  id: "evr_order", sessionId: session.id, runId: run.id, status: "completed", turn: 2,
  original: { calls: ["lookup", "track"], text: "Your order shipped." }, trials: [],
};
const points = [{ turn: 2, atSeq: 8, after: "lookup" }, { turn: 4, atSeq: 15, after: "track" }];
const query = { session: session.id, run: run.id };
const more = "More actions for this run";
const missingPrompt = "This run's prompt is no longer in the conversation's recent messages, so it can't be sent again from here.";
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

function historyMessages(...messages: HistoryMessage[]) {
  client.listHistory.mockResolvedValue({ messages, nextAfter: null, nextBefore: null });
}

beforeEach(() => {
  client.getRun.mockResolvedValue(run);
  client.getSession.mockResolvedValue({ ...session, builtins: ["files"], lastRun: run });
  historyMessages(prompt);
  client.listReplayPoints.mockResolvedValue(points);
  client.startReplay.mockResolvedValue({ id: replay.id });
  client.getReplay.mockResolvedValue(replay);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
  localStorage.clear();
  history.replaceState(null, "", "/console/");
});
afterAll(waitForDrawerFocus);

function open(search = "?run=" + run.id) {
  history.replaceState({ consoleIndex: 0 }, "", "/console/issues" + search);
  render(<SentRunScope value={scope}><DrawerHost /></SentRunScope>);
}

async function followRun(label: string, target: SessionRun) {
  client.getRun.mockResolvedValue(target);
  await userEvent.click(button(label));
  await screen.findByText(target.id);
  expect(location.search).toBe("?run=" + target.id);
  const reads = client.getRun.mock.calls.map(([q]) => q).filter(q => q.run === target.id);
  expect(reads).toContainEqual({ run: target.id, session: target.sessionId });
  expect(reads).not.toContainEqual({ run: target.id });
}

async function replayItem() {
  // Let the drawer take focus before opening the menu.
  await waitFor(() => expect(document.activeElement?.getAttribute("data-slot")).toBe("sheet-body"), { timeout: 3000 });
  await userEvent.click(await screen.findByRole("button", { name: more }));
  return screen.findByRole("menuitem", { name: /^Replay from a turn/ });
}

describe("Run drawer actions", () => {
  const order = { path: "uploads/order.csv", commit: "c1", contentType: "text/csv" };

  it.each(["completed", "failed", "cancelled"] as const)("offers Run again and Replay for a %s run", async status => {
    client.getRun.mockResolvedValue({ ...run, status });
    open();
    const again = await screen.findByRole<HTMLButtonElement>("button", { name: "Run again" });
    expect(again.disabled).toBe(false);
    await replayItem();
  });

  it.each(["running", "queued", "input_required"] as const)("offers neither action when the run is %s", async status => {
    client.getRun.mockResolvedValue({ ...run, status, endedAt: undefined });
    open();
    await screen.findByRole("region", { name: "Steps" });
    expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
    expect(screen.queryByRole("button", { name: more })).toBeNull();
  });

  it.each([
    { what: "prompt", files: undefined },
    { what: "prompt and its files", files: [order] },
  ])("explains the cost of resending the $what on hover", async ({ what, files }) => {
    historyMessages({ ...prompt, files });
    open();
    const again = await screen.findByRole("button", { name: "Run again" });
    const tip = `Sends this ${what} to ${session.key} again. The agent runs for real, tools included, and it's billed.`;
    expect(screen.queryByText(tip)).toBeNull();
    await userEvent.hover(again);
    await screen.findByText(tip, { selector: '[data-slot="tooltip-content"]' });
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it("explains why Run again is missing when only the title, a reply and another run's prompt remain", async () => {
    historyMessages({ ...prompt, runId: "run_earlier" }, { ...prompt, seq: 2, role: "assistant", text: "Shipped." });
    open();
    await screen.findByRole("dialog", { name: "Order status" });
    await screen.findByText(missingPrompt);
    expect(button(more)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
  });

  it("offers neither action when the conversation is gone", async () => {
    client.getRun.mockResolvedValue({ ...run, indexedOnly: true, sessionDeleted: true });
    open();
    await screen.findByText("Its conversation is gone");
    expect(screen.queryByText(missingPrompt)).toBeNull();
    expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
    expect(screen.queryByRole("button", { name: more })).toBeNull();
    expect(client.listHistory).not.toHaveBeenCalled();
  });

  it("protects a later question waiting for a reply in the same session", async () => {
    client.getSession.mockResolvedValue({ ...session, lastRun: { ...run, id: "run_next", status: "input_required", endedAt: undefined } });
    open();
    const again = await screen.findByRole<HTMLButtonElement>("button", { name: "Run again" });
    expect(again.disabled).toBe(true);
    const note = screen.getByRole("status");
    expect(again.getAttribute("aria-describedby")).toBe(note.id);
    expect(note.textContent).toBe(
      `${session.key} is waiting for a reply. Sending a message ends that wait without one, so reply to it first.`,
    );
    await userEvent.click(again);
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it("resends the user messages and their files once, then opens the queued run through its session", async () => {
    const receipt = { path: "uploads/receipt.png", commit: "c2", contentType: "image/png" };
    historyMessages(
      { ...prompt, files: [order] },
      { ...prompt, seq: 2, text: "  Here is the receipt.  ", files: [receipt] },
      { ...prompt, seq: 3, role: "assistant", text: "Checking now." },
      { ...prompt, seq: 4, runId: "run_later", text: "Another order" },
    );
    const queued: SessionRun = { ...run, id: "run_queued", status: "queued", endedAt: undefined };
    const send = Promise.withResolvers<SessionRun>();
    client.sendMessage.mockReturnValue(send.promise);
    open();
    const again = await screen.findByRole<HTMLButtonElement>("button", { name: "Run again" });
    await userEvent.dblClick(again);
    expect(again.disabled).toBe(true);
    await act(async () => send.resolve(queued));
    expect(button("Sent again").disabled).toBe(true);
    expect(client.sendMessage.mock.calls).toEqual([[session.id, "Check order 482.\n\nHere is the receipt.", [order, receipt]]]);
    expect(screen.getByRole("status").textContent).toContain(`Sent to ${session.key}. It starts when the current run ends.`);
    expect(readSentRuns(scope, session.id).has(queued.id)).toBe(true);
    await followRun("See the new run", queued);
  });

  it("shows a send failure and lets the user retry a prompt without files", async () => {
    client.sendMessage.mockRejectedValueOnce(new Error("Session busy"))
      .mockResolvedValueOnce({ ...run, id: "run_retry", status: "running", endedAt: undefined });
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Run again" }));
    expect((await screen.findByRole("alert")).textContent).toBe("It wasn't sent: Session busy");
    expect(button("Run again").disabled).toBe(false);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    await userEvent.click(button("Run again"));
    expect((await screen.findByRole("status")).textContent).toContain(`Sent to ${session.key}. It's running now.`);
    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    expect(client.sendMessage).toHaveBeenLastCalledWith(session.id, prompt.text, undefined);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("Sent again").disabled).toBe(true);
  });
});

describe("Replay sheet", () => {
  async function openSheet() {
    open();
    await userEvent.click(await replayItem());
    return within(await screen.findByRole("dialog", { name: "Replay from a turn" }));
  }

  it.each(["", "0", "-1"])('keeps Start replay enabled and rejects a spend limit of "%s" on submit', async value => {
    const sheet = await openSheet();
    const limit = await sheet.findByLabelText<HTMLInputElement>("Spend limit (USD)");
    if (value) fireEvent.change(limit, { target: { value } });
    expect(limit.value).toBe(value);
    const start = sheet.getByRole<HTMLButtonElement>("button", { name: "Start replay" });
    expect(start.disabled).toBe(false);
    await userEvent.click(start);
    const alert = within(sheet.getByRole("alert"));
    expect(alert.getByText("Enter a spend limit above $0, so the replay knows when to stop.")).toBeTruthy();
    expect(document.activeElement).toBe(limit);
    expect(client.startReplay).not.toHaveBeenCalled();
  });

  it("loads the run's turns and starts at the first with no overrides", async () => {
    const turns = Promise.withResolvers<typeof points>();
    client.getSession.mockResolvedValue({ ...session, model: "openai/gpt-5-mini", builtins: ["files"], lastRun: run });
    client.listReplayPoints.mockReturnValue(turns.promise);
    const sheet = await openSheet();
    expect(client.listReplayPoints).toHaveBeenCalledWith(query, expect.any(AbortSignal));
    expect(sheet.getByText("Loading turns…")).toBeTruthy();
    const start = sheet.getByRole<HTMLButtonElement>("button", { name: "Start replay" });
    expect(start.disabled).toBe(true);
    await act(async () => turns.resolve(points));
    expect(sheet.getByLabelText("Start at").textContent).toBe("Turn 2 · after lookup");
    expect(sheet.getByLabelText("Model").textContent).toBe("openai/gpt-6.1-terra");
    fireEvent.change(sheet.getByLabelText("Spend limit (USD)"), { target: { value: "0.25" } });
    expect(start.disabled).toBe(false);
    await userEvent.click(start);
    await screen.findByRole("dialog", { name: "Replay from turn 2" });
    expect(location.search).toBe("?replay=" + replay.id);
    expect(client.startReplay.mock.calls).toStrictEqual([[query, { turn: 2, overrides: {}, trials: 1, maxSpendUsd: .25 }]]);
  });

  it("rejects invalid JSON, then merges extras with the changed model, instructions and tools", async () => {
    client.getReplay.mockResolvedValue({ ...replay, turn: 4 });
    const sheet = await openSheet();
    await userEvent.click(await sheet.findByLabelText("Start at"));
    await userEvent.click(await screen.findByRole("option", { name: "Turn 4 · after track" }));
    fireEvent.click(sheet.getByLabelText("Model"));
    fireEvent.click(await screen.findByRole("option", { name: /gpt-6\.2-sol/ }));
    fireEvent.click(sheet.getByLabelText("Replace the recorded instructions"));
    fireEvent.change(sheet.getByLabelText("Instructions"), { target: { value: "Include the tracking number." } });
    fireEvent.change(sheet.getByLabelText("Trials"), { target: { value: "3" } });
    fireEvent.change(sheet.getByLabelText("Spend limit (USD)"), { target: { value: "1.50" } });
    fireEvent.click(sheet.getByRole("button", { name: /Tools and skills/ }));
    fireEvent.click(sheet.getByRole("checkbox", { name: /^bash/ }));
    const extra = sheet.getByLabelText(/More changes as JSON/);
    const start = sheet.getByRole("button", { name: "Start replay" });
    fireEvent.change(extra, { target: { value: "{bad" } });
    await userEvent.click(start);
    expect(sheet.getByRole("alert").textContent).toContain("Enter a JSON object with builtins, builtinTools, skills, tools or thinkingLevel.");
    expect(client.startReplay).not.toHaveBeenCalled();
    fireEvent.change(extra, { target: { value: '{"skills":["shipping"],"tools":[],"thinkingLevel":"high"}' } });
    await userEvent.click(start);
    await screen.findByRole("dialog", { name: "Replay from turn 4" });
    expect(location.search).toBe("?replay=" + replay.id);
    expect(client.startReplay.mock.calls).toStrictEqual([[query, {
      turn: 4, trials: 3, maxSpendUsd: 1.5,
      overrides: {
        model: "openai/gpt-6.2-sol", instructions: "Include the tracking number.", builtins: ["files", "bash"],
        skills: ["shipping"], tools: [], thinkingLevel: "high",
      },
    }]]);
  });

  it("keeps the sheet and its edits after a start error", async () => {
    client.startReplay.mockRejectedValue(new ApiError(409, "A replay is already running."));
    const sheet = await openSheet();
    const limit = await sheet.findByLabelText<HTMLInputElement>("Spend limit (USD)");
    fireEvent.change(limit, { target: { value: "2" } });
    fireEvent.click(sheet.getByLabelText("Replace the recorded instructions"));
    fireEvent.change(sheet.getByLabelText("Instructions"), { target: { value: "Answer in Spanish." } });
    await userEvent.click(sheet.getByRole("button", { name: "Start replay" }));
    expect((await sheet.findByRole("alert")).textContent).toContain("A replay is already running.");
    expect(client.startReplay).toHaveBeenCalledWith(query, {
      turn: 2, trials: 1, maxSpendUsd: 2, overrides: { instructions: "Answer in Spanish." },
    });
    expect(location.search).toBe("?run=" + run.id);
    expect(limit.value).toBe("2");
    expect(sheet.getByLabelText<HTMLTextAreaElement>("Instructions").value).toBe("Answer in Spanish.");
    expect(sheet.getByRole<HTMLButtonElement>("button", { name: "Start replay" }).disabled).toBe(false);
  });

  it("explains why a run with no turns cannot be replayed", async () => {
    client.listReplayPoints.mockResolvedValue([]);
    const sheet = await openSheet();
    await sheet.findByText("This run has no turn to replay from.");
    expect(sheet.getByRole<HTMLButtonElement>("button", { name: "Start replay" }).disabled).toBe(true);
  });
});

describe("Replay drawer", () => {
  const search = "?replay=" + replay.id;
  const trial = { trial: 1, status: "completed", costUsd: .01, costPending: false };

  it("compares the original with each trial, including costs, a divergence and a later failure", async () => {
    client.getReplay.mockResolvedValue({
      ...replay, status: "completed_with_errors", error: "One trial failed.",
      trials: [
        { ...trial, calls: ["lookup"], outputExcerpt: "It arrives Friday." },
        {
          ...trial, trial: 2, status: "diverged", costUsd: .02, failedTurn: 3,
          divergence: { turn: 3, expected: ["track"], actual: ["search"], reason: "Different tool calls." },
        },
        { ...trial, trial: 3, status: "run_error", costUsd: .03, failedTurn: 5, error: "Tracking timed out." },
      ],
    });
    open(search);
    const drawer = within(await screen.findByRole("dialog", { name: "Replay from turn 2" }));
    expect(drawer.getByText("Finished with errors")).toBeTruthy();
    expect(drawer.getByText("3 trials")).toBeTruthy();
    expect(drawer.getByText("$0.0600")).toBeTruthy();
    expect(drawer.getByRole("alert").textContent).toContain("One trial failed.");
    const headings = drawer.getAllByRole("heading", { level: 3 });
    expect(headings.map(h => h.textContent)).toEqual([
      "Original", "Trial 1·Finished·$0.0100", "Trial 2·Stopped, no recorded match·$0.0200", "Trial 3·Run failed·$0.0300",
    ]);
    for (const heading of headings.slice(1)) {
      const square = heading.querySelector('.size-2[aria-hidden="true"]');
      expect(square).toBeTruthy();
      expect(square?.classList.contains("rounded-full")).toBe(false);
    }
    const [original, first, second, third] = headings.map(h => within(h.closest("section")!));
    expect(original.getByText("lookup → track")).toBeTruthy();
    expect(original.getByText("Your order shipped.")).toBeTruthy();
    expect(first.getByText("lookup")).toBeTruthy();
    expect(first.getByText("It arrives Friday.")).toBeTruthy();
    const mismatch = second.getByText("Turn 3 had no recorded match. Different tool calls.");
    expect(mismatch.textContent).toContain("Recorded: track");
    expect(mismatch.textContent).toContain("This trial: search");
    expect(second.queryByText(/It went wrong/)).toBeNull();
    expect(third.getByText("It went wrong at turn 5.")).toBeTruthy();
    expect(third.getByText("Tracking timed out.")).toBeTruthy();
  });

  it("polls every two seconds while queued and running, then stops", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    client.getReplay.mockResolvedValue({ ...replay, status: "queued" });
    open(search);
    await screen.findByText("Queued");
    expect(screen.getByText("The first trial starts in a moment.")).toBeTruthy();
    // Enabling polling can cause an immediate read.
    const initial = client.getReplay.mock.calls.length;
    client.getReplay.mockResolvedValue({ ...replay, status: "running" });
    await tick(1999);
    expect(client.getReplay).toHaveBeenCalledTimes(initial);
    await tick(1);
    expect(client.getReplay).toHaveBeenCalledTimes(initial + 1);
    expect(screen.getByText("Running")).toBeTruthy();
    client.getReplay.mockResolvedValue(replay);
    await tick(2000);
    expect(screen.getByText("Finished")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop replay" })).toBeNull();
    const finished = client.getReplay.mock.calls.length;
    await tick(6000);
    expect(client.getReplay).toHaveBeenCalledTimes(finished);
  });

  it("disables Stop while cancelling and reloads the replay", async () => {
    const cancel = Promise.withResolvers<void>();
    client.cancelReplay.mockReturnValue(cancel.promise);
    client.getReplay.mockResolvedValue({ ...replay, status: "running" });
    open(search);
    await userEvent.click(await screen.findByRole("button", { name: "Stop replay" }));
    expect(client.cancelReplay.mock.calls).toEqual([[replay.id]]);
    expect(button("Stopping…").disabled).toBe(true);
    client.getReplay.mockResolvedValue({ ...replay, status: "cancelled" });
    await act(async () => cancel.resolve());
    expect(screen.getByText("Stopped")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stopping…" })).toBeNull();
  });

  it("keeps Stop disabled when reopening a replay that is already stopping", async () => {
    client.getReplay.mockResolvedValue({ ...replay, status: "running", cancelling: true });
    open(search);
    const stopping = await screen.findByRole<HTMLButtonElement>("button", { name: "Stopping…" });
    expect(stopping.disabled).toBe(true);
    await userEvent.click(stopping);
    expect(client.cancelReplay).not.toHaveBeenCalled();
  });

  it("refreshes pending trial costs and the total after the replay finishes", async () => {
    client.getReplay.mockResolvedValue({ ...replay, trials: [{ ...trial, costPending: true }] });
    open(search);
    const refresh = await screen.findByRole("button", { name: "Refresh costs" });
    expect(screen.getAllByText("Cost pending")).toHaveLength(2);
    client.getReplay.mockResolvedValue({ ...replay, trials: [trial] });
    await userEvent.click(refresh);
    expect(screen.getAllByText("$0.0100")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Refresh costs" })).toBeNull();
  });

  it.each([400, 404])("shows Replay not found without a retry for %i", async status => {
    client.getReplay.mockRejectedValue(new ApiError(status, "Missing"));
    open(search);
    const drawer = await screen.findByRole("dialog", { name: "Replay not found" });
    expect(drawer.textContent).toContain(replay.id);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("retries the same replay after a server error", async () => {
    client.getReplay.mockRejectedValueOnce(new ApiError(500, "Unavailable"));
    open(search);
    await screen.findByRole("dialog", { name: "Couldn't load this replay" });
    await userEvent.click(button("Try again"));
    await screen.findByRole("dialog", { name: "Replay from turn 2" });
    expect(client.getReplay.mock.calls.map(([id]) => id)).toEqual([replay.id, replay.id]);
  });

  it("opens the original run through the session supplied by the replay", async () => {
    const original = { ...run, id: "run_original" };
    client.getReplay.mockResolvedValue({ ...replay, runId: original.id });
    open(search);
    await screen.findByRole("dialog", { name: "Replay from turn 2" });
    await followRun("The original run", original);
  });
});
