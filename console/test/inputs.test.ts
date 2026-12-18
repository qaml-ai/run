import { describe, expect, it } from "vitest";
import { answerableHere, inputOptions, inputText, newestInput, replyFrom, replyFromShort } from "@/lib/inputs";
import { agentStatus, byAttention, byLastRun, isWaiting, latestRunFailed, runStatus, STATUS } from "@/lib/status";
import { agent, failed, pendingRun, waiting } from "./agent-fixtures";

describe("who replies", () => {
  const question = { prompt: { question: "Which queue?" } };

  it.each([
    [undefined, { kind: "anyone" }, "You or your app replies", true],
    ["channel:slack:U123", { kind: "channel", platform: "Slack" }, "Sender replies in Slack", true],
    ["channel:telegram:123", { kind: "channel", platform: "Telegram" }, "Sender replies in Telegram", true],
    ["channel:email:team@example.com", { kind: "channel", platform: "Email" }, "Sender replies by email", true],
    ["channel:http:user:42", { kind: "server", user: "user:42" }, "Your server replies", true],
    ["user:42", { kind: "actor", actor: "user:42" }, "Your app's user replies", false],
  ] as const)("identifies the reply source and console access for actor %s", (actor, expected, label, here) => {
    const from = replyFrom({ actor }, question);
    expect(from).toEqual(expected);
    expect(replyFromShort(from, "question")).toBe(label);
    expect(answerableHere(from, question)).toBe(here);
  });

  it("waits for the app to return a client tool result even on a channel run", () => {
    const input = { kind: "question", prompt: { clientTool: true, tool: "lookup" } } as const;
    const from = replyFrom({ actor: "channel:slack:U123" }, input);
    expect(from).toEqual({ kind: "code", tool: "lookup" });
    expect(replyFromShort(from, input.kind)).toBe("Your app replies");
    expect(answerableHere(from, input)).toBe(false);
    expect(inputText(input)).toBe("Waiting for the result of lookup");
  });

  it("shows the MCP elicitation message but cannot answer a form in the console", () => {
    const input = { kind: "question", prompt: { elicitation: { mode: "form" }, message: " Enter a date. " } } as const;
    const from = replyFrom(undefined, input);
    expect(from).toEqual({ kind: "anyone" });
    expect(answerableHere(from, input)).toBe(false);
    expect(inputText(input)).toBe("Enter a date.");
    expect(inputOptions(input)).toEqual([]);
  });
});

describe("pending input previews", () => {
  it("prefers the question and keeps only nonblank suggested replies, in order", () => {
    const prompt = { question: " Which queue? ", message: "Pick one", options: ["Support", "", 3, null, "  ", "Billing"] };
    expect(inputText({ kind: "question", prompt })).toBe("Which queue?");
    expect(inputOptions({ kind: "question", prompt })).toEqual(["Support", "Billing"]);
    expect(inputOptions({ kind: "question", prompt: { options: "Support" } })).toEqual([]);
  });

  it("names the tool for an approval and never offers suggested replies", () => {
    const input = { kind: "approval", prompt: { tool: "merge", options: ["Yes"] } } as const;
    expect(inputText(input)).toBe("Wants to run merge");
    expect(inputText({ ...input, prompt: { ...input.prompt, summary: "Merge #42" } })).toBe("Merge #42");
    const by = (id: string, name?: string) => inputText({ ...input, prompt: { ...input.prompt, person: { id, name } } });
    expect(by("42", "Ada")).toBe("Wants to run merge · Requested by Ada (42)");
    expect(by("43", "Ada")).toContain("Ada (43)");
    for (const name of [undefined, "", "   ", "42", "Bad\u202e"]) expect(by("42", name)).toMatch(/Requested by 42$/);
    expect(by("bad\u202e", "Ada")).toBe("Wants to run merge");
    expect(inputOptions(input)).toEqual([]);
    expect(inputText({ kind: "approval", prompt: {} })).toBe("Wants an approval to go on");
    expect(inputText({ kind: "question", prompt: { question: " " } })).toBe("Asked a question");
  });

  it("selects the newest run with pending input, keeps its actor and counts only other pending inputs", () => {
    const old = pendingRun("old", { question: "Old?" }, { startedAt: 1 });
    const current = pendingRun("current", { question: "Current?" }, { startedAt: 2, actor: "user:42" });
    const resolved = pendingRun("resolved", { question: "Resolved?" }, { startedAt: 3 });
    resolved.inputs[0].status = "answered";
    expect(newestInput([old, current, resolved])).toEqual({ input: current.inputs[0], run: current, more: 1 });
    expect(newestInput([resolved])).toBeUndefined();
    expect(newestInput([])).toBeUndefined();
  });
});

describe("agent and run status", () => {
  it("uses muted Waiting for an input_required run and its agent", () => {
    expect(STATUS.waiting).toEqual({ label: "Waiting", tone: null });
    expect(runStatus("input_required")).toEqual(STATUS.waiting);
    expect(agentStatus(waiting("asking", 1))).toEqual(STATUS.waiting);
  });

  it.each([
    [waiting("asking", 1), STATUS.waiting, true, false],
    [failed("broken", 1), STATUS.failed, false, true],
    [{ ...waiting("queued-behind-question", 1), running: true }, STATUS.waiting, true, false],
    [{ ...failed("retrying", 1), running: true }, STATUS.running, false, false],
    [agent("active", { latestRun: { id: "run_1", status: "running", at: 1 } }), STATUS.running, false, false],
    [agent("recovered", { failedRuns24h: 1 }), STATUS.idle, false, false],
    [agent("new", { latestRun: null }), STATUS.idle, false, false],
  ] as const)("classifies $key by current activity and latest run", (row, status, waits, failedLatest) => {
    expect(agentStatus(row)).toEqual(status);
    expect(isWaiting(row)).toBe(waits);
    expect(latestRunFailed(row)).toBe(failedLatest);
  });

  it("keeps the same Waiting status on the agent page when a queued run holds a slot", () => {
    const lastRun = pendingRun("asking", { question: "Which queue?" });
    expect(agentStatus({ status: "running", lastRun })).toEqual(STATUS.waiting);
  });

  it("puts running then failed agents first, interleaves waiting with idle by last run, and leaves unreported runs last", () => {
    const rows = [
      agent("new", { latestRun: null }), waiting("older", 3), failed("broken", 2),
      agent("done", { latestRun: { id: "done", at: 4, status: "completed" } }),
      waiting("recent", 5), agent("busy", { running: true, latestRun: null }), failed("earlier", 1),
    ];
    expect(rows.sort(byAttention).map(row => row.key)).toEqual(["busy", "broken", "earlier", "recent", "done", "older", "new"]);
    // Overview's Agents panel lifts only what's running: failures keep their place by last run.
    expect(rows.sort(byLastRun).map(row => row.key)).toEqual(["busy", "recent", "done", "older", "broken", "earlier", "new"]);
  });
});
