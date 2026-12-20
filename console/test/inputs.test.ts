import { describe, expect, it } from "vitest";
import { inputText } from "@/lib/inputs";
import { agentStatus, latestRunFailed, runStatus, STATUS } from "@/lib/status";
import { agent, failed, waiting } from "./agent-fixtures";

describe("pending input previews", () => {
  it("names a pending client tool", () => {
    const input = { kind: "question", prompt: { clientTool: true, tool: "lookup" } } as const;
    expect(inputText(input)).toBe("Waiting for the result of lookup");
  });

  it("shows the MCP elicitation message", () => {
    const input = { kind: "question", prompt: { elicitation: { mode: "form" }, message: " Enter a date. " } } as const;
    expect(inputText(input)).toBe("Enter a date.");
  });

  it("prefers the question to the message", () => {
    const prompt = { question: " Which queue? ", message: "Pick one", options: ["Support", "", 3, null, "  ", "Billing"] };
    expect(inputText({ kind: "question", prompt })).toBe("Which queue?");
  });

  it("names the tool for an approval", () => {
    const input = { kind: "approval", prompt: { tool: "merge", options: ["Yes"] } } as const;
    expect(inputText(input)).toBe("Wants to run merge");
    expect(inputText({ ...input, prompt: { ...input.prompt, summary: "Merge #42" } })).toBe("Merge #42");
    const by = (id: string, name?: string) => inputText({ ...input, prompt: { ...input.prompt, person: { id, name } } });
    expect(by("42", "Ada")).toBe("Wants to run merge · Requested by Ada (42)");
    expect(by("43", "Ada")).toContain("Ada (43)");
    for (const name of [undefined, "", "   ", "42", "Bad\u202e"]) expect(by("42", name)).toMatch(/Requested by 42$/);
    expect(by("bad\u202e", "Ada")).toBe("Wants to run merge");
    expect(inputText({ kind: "approval", prompt: {} })).toBe("Wants an approval to go on");
    expect(inputText({ kind: "question", prompt: { question: " " } })).toBe("Asked a question");
  });
});

describe("agent and run status", () => {
  it("uses muted Waiting for an input_required run and its agent", () => {
    expect(STATUS.waiting).toEqual({ label: "Waiting", tone: null });
    expect(runStatus("input_required")).toEqual(STATUS.waiting);
    expect(agentStatus(waiting("asking", 1))).toEqual(STATUS.waiting);
  });

  it.each([
    [waiting("asking", 1), STATUS.waiting, false],
    [failed("broken", 1), STATUS.failed, true],
    [{ ...waiting("queued-behind-question", 1), running: true }, STATUS.waiting, false],
    [{ ...failed("retrying", 1), running: true }, STATUS.running, false],
    [agent("active", { latestRun: { id: "run_1", status: "running", at: 1 } }), STATUS.running, false],
    [agent("recovered", { failedRuns24h: 1 }), STATUS.idle, false],
    [agent("new", { latestRun: null }), STATUS.idle, false],
  ] as const)("classifies $key by current activity and latest run", (row, status, failedLatest) => {
    expect(agentStatus(row)).toEqual(status);
    expect(latestRunFailed(row)).toBe(failedLatest);
  });
});
