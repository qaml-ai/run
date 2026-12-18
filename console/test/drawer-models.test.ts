import { expect, it, vi } from "vitest";
import {
  byLocalDay, formatStepTook, formatTook, fromRecordedRun, fromRun, runReason,
} from "@/components/obs/drawers/run-list";
import { buildRunSteps } from "@/components/obs/drawers/run-steps";
import {
  indexQuery, isRecorded, openRuns, parseRunsFilter, recordedQuery, runsDrawerValue, type RunsFilter,
} from "@/components/obs/drawers/runs-filter";
import type { HistoryMessage, RecordedRun, SessionRun, Step } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";

vi.mock("@/lib/drawers", () => ({ openDrawer: vi.fn() }));

it("round trips every drawer filter in a stable order and sends only supported fields to each source", () => {
  const filter = {
    issue: "tool:timeout", calledTool: "refund", actor: "a+b", session: "a/b", personId: "p", agent: "orders",
    since: 0, until: 100, status: ["running", "failed", "cancelled"], model: "m", tool: "lookup",
    errorCode: "bad request", errorLayer: "tool", errorCategory: "timeout", configHash: "xyz",
    goal: "sale", goalHit: false, personFirstSeenSince: 10, personFirstSeenUntil: 80,
  } satisfies RunsFilter;
  const value = "since=0&until=100&agent=orders&session=a%2Fb&personId=p&actor=a%2Bb&status=running%2Cfailed%2Ccancelled" +
    "&model=m&tool=lookup&errorCode=bad+request&errorLayer=tool&errorCategory=timeout&configHash=xyz&goal=sale" +
    "&goalHit=false&personFirstSeenSince=10&personFirstSeenUntil=80&issue=tool%3Atimeout&calledTool=refund";
  expect(runsDrawerValue(filter)).toBe(value);
  expect(parseRunsFilter(value)).toEqual(filter);
  openRuns(filter);
  expect(openDrawer).toHaveBeenCalledWith("runs", value);
  const { issue, calledTool, ...index } = filter;
  expect(indexQuery(filter)).toEqual(index);
  expect(recordedQuery(filter)).toEqual({
    since: 0, until: 100, agent: "orders", session: "a/b", personId: "p", issue, calledTool, status: ["failed", "cancelled"],
  });
  expect(isRecorded(index)).toBe(false);
  expect(isRecorded({ issue })).toBe(true);
  expect(isRecorded({ calledTool })).toBe(true);
  expect(runsDrawerValue({ agent: undefined, goalHit: true })).toBe("goalHit=true");
});

it("accepts ISO times and repeated or comma-separated statuses, ignoring malformed and unknown fields", () => {
  expect(parseRunsFilter("?since=2026-03-03&until=2026-03-04T13%3A00%3A00Z&status=failed,queued&status=bad,completed" +
    "&goalHit=true&errorLayer=wrong&personFirstSeenUntil=oops&unknown=value&actor=")).toEqual({
    since: Date.UTC(2026, 2, 3), until: Date.UTC(2026, 2, 4, 13), status: ["failed", "queued", "completed"], goalHit: true,
  });
  expect(parseRunsFilter("status=bad&goalHit=0&since=Infinity&until=2026-99-99&layer=api")).toEqual({});
  expect(parseRunsFilter("since=2026-02-30&status=&status=failed")).toEqual({ status: ["failed"] });
});

const recorded: RecordedRun = {
  id: "r", sessionId: "s", agent: "orders", personId: "p", actor: "web", status: "failed",
  startedAt: 0, endedAt: 500, durationMs: 500, costUsd: .02, model: "m", configHash: "h",
  errorCode: "timeout", errorSummary: "Timed out", failedTools: [], errorCategory: null,
};
const failed = fromRecordedRun(recorded);

it("gives the same run one reason from the index and the warehouse, including after recovery", () => {
  const failedTools = ["create_refund", "lookup"];
  const indexed = fromRun({
    ...recorded, sessionKey: "orders", sessionDeleted: false, goals: [], billingMode: "platform", providerError: null,
    failedTools, error: { layer: "tool", category: "timeout", retryable: true, rawCode: "" },
    inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, vmMs: 0, activeMs: 500,
    firstTokenMs: null, firstToolMs: null, toolStepCount: 2, toolErrorCount: 2, filesChangedCount: 0,
    experimentId: null, experimentArm: null,
  });
  const warehouse = fromRecordedRun({ ...recorded, failedTools, errorCategory: "timeout" });
  expect(indexed.sessionKey).toBe("orders");
  for (const row of [indexed, warehouse]) {
    expect(runReason(row)).toBe("create_refund timed out");
    expect(runReason({ ...row, status: "completed" })).toBe("create_refund failed along the way");
    expect(runReason({ ...row, status: "cancelled" })).toBeUndefined();
    expect(runReason({ ...row, status: "running" })).toBeUndefined();
  }
  expect(runReason({ ...indexed, errorCategory: "tool_denied" })).toBe("create_refund was denied");
  expect(runReason({ ...indexed, errorCategory: "mcp_error" })).toBe("create_refund failed");
  expect(runReason({ ...indexed, errorCategory: null })).toBe("create_refund failed");
  expect(runReason({ ...failed, status: "completed" })).toBeUndefined();
});

it("uses category words or the recorded summary and omits reasons with only a raw code or no detail", () => {
  expect(failed).toMatchObject({ failedTools: [], errorCategory: null });
  expect(failed).not.toHaveProperty("sessionKey");
  expect(runReason({ ...failed, errorCategory: "auth" })).toBe("Couldn't authenticate");
  expect(runReason({ ...failed, errorCategory: "unknown" })).toBe("Failed");
  expect(runReason({ ...failed, errorCategory: "constructor" })).toBe("Timed out");
  expect(runReason(failed)).toBe("Timed out");
  expect(runReason({ ...failed, errorSummary: null })).toBeUndefined();
  expect(runReason({ ...failed, errorSummary: null, errorCode: null })).toBeUndefined();
});

it("groups by local midnight newest day first without reordering a day's runs", () => {
  const midnight = +new Date(2026, 0, 1);
  const first = { ...failed, id: "1", startedAt: midnight - 1000, endedAt: midnight };
  const prior = { ...failed, id: "2", startedAt: midnight - 500, endedAt: midnight - 1 };
  const second = { ...failed, id: "3", startedAt: midnight + 1000, endedAt: midnight + 1500 };
  expect(byLocalDay([prior, first, second])).toEqual([
    { day: "2026-01-01", runs: [first, second] }, { day: "2025-12-31", runs: [prior] },
  ]);
});

it("formats runs in seconds and steps with tenths or whole minutes and seconds", () => {
  expect([null, 420, 1000, 2350, 4000, 10_000, 65_900].map(formatTook)).toEqual(["–", "0.4s", "1s", "2s", "4s", "10s", "66s"]);
  expect([300, 30_000, 60_000, 64_000, 119_900].map(formatStepTook)).toEqual(["0.3s", "30.0s", "1m 0s", "1m 4s", "2m 0s"]);
});

const startedAt = Date.UTC(2026, 11, 10);
const run: SessionRun = {
  id: "run_27b950ef4ee0ac76", sessionId: "agt_cc4f7dfc20e34676", startedAt, endedAt: startedAt + 66_000,
  historyAfter: 18, status: "completed", idempotencyKey: null, text: "Handed   off.\nDone.", output: null,
  batchedInto: null, inputs: [], toolSteps: [], filesChanged: [], error: null,
  usage: { inputTokens: 52_000, cacheReadTokens: 31_720, outputTokens: 1200, costUsd: .0812, vmMs: 0 },
};

function step(id: string, offset: number, durationMs: number, fields: Partial<Step>): Step {
  const start = new Date(startedAt + offset).toISOString();
  const end = new Date(startedAt + offset + durationMs).toISOString();
  return {
    id, sessionId: run.sessionId, runId: run.id, actor: "web", personId: "p", agent: "orders", configHash: "h",
    schemaVersion: 1, recordId: id, tenantId: "tenant", ts: end, startedAt: start, endedAt: end, durationMs,
    parentId: "", retryOf: "", attempt: 1, kind: "model", model: "anthropic/sonnet", provider: "anthropic",
    toolName: "", ok: true, errorLayer: "", errorCategory: "", errorRetryable: false, errorRawCode: "", errorSummary: "",
    stopReason: "", costUsd: 0, costEstimateUsd: 0, costStatus: "billed", billingMode: "platform",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ...fields,
  };
}

const refund = {
  kind: "tool", parentId: "m3", toolName: "create_refund", ok: false, errorSummary: "Timed out",
  errorRawCode: "ETIMEDOUT", errorCategory: "timeout", errorRetryable: true,
} as const;
const steps = [
  step("m1", 100, 300, { model: "anthropic/claude-haiku-4-5", costUsd: .0009 }),
  step("m2", 400, 1800, { costUsd: .0153 }),
  step("t1", 2200, 400, { kind: "tool", parentId: "m2", toolName: "get_order_status" }),
  step("m3", 2600, 1600, { costUsd: .0157, inputTokens: 1234, cacheReadTokens: 800, outputTokens: 50 }),
  step("t2", 4200, 30_000, refund),
  step("t3", 34_200, 30_000, { ...refund, retryOf: "t2", attempt: 2, errorRetryable: false }),
  step("m4", 64_200, 1400, { costUsd: .0163 }),
  step("t4", 65_600, 400, { kind: "tool", parentId: "m4", toolName: "handoff_to_human" }),
];
const messages: HistoryMessage[] = [
  { role: "user", text: "  Please\n  refund this. " },
  { role: "assistant", stepCalls: [{ id: "t1", name: "get_order_status", args: "{}" }] },
  { role: "tool", stepId: "t1", text: "Paid\nDetails" },
  { role: "assistant", stepCalls: [
    { id: "t2", name: "create_refund", args: "first" }, { id: "t3", name: "create_refund", args: "again" },
  ] },
  { role: "tool", stepId: "t2", text: "Timeout 1", isError: true },
  { role: "tool", stepId: "t3", text: "Timeout 2", isError: true },
  { role: "assistant", stepCalls: [{ id: "t4", name: "handoff_to_human", args: "[]" }] },
  { role: "tool", stepId: "t4", text: "Sent" },
  { role: "assistant", text: run.text },
].map((message, i) => ({ ...message, runId: run.id, seq: 19 + i, at: startedAt + i } as HistoryMessage));

it("orders zoned and unzoned steps by UTC and measures offsets from the same instant", () => {
  const { rows } = buildRunSteps({ run, messages: [], steps: [
    step("later", 2000, 100, { startedAt: "2026-12-09T18:00:02-0600" }),
    step("first", 1000, 100, { startedAt: "2026-12-10 00:00:01" }),
  ] });
  expect(rows.slice(1, 3)).toMatchObject([{ key: "first", offsetMs: 1000 }, { key: "later", offsetMs: 2000 }]);
});

it("links the sample's timed steps to history by id, keeping both failed attempts and reconciling spend", () => {
  const result = buildRunSteps({ run, actor: "web", messages, steps: [...steps].reverse() });
  expect(result).toMatchObject({
    title: "Please refund this.", durationMs: 66_000, timed: true, modelCalls: 4,
    runningCostUsd: .033, totalCostUsd: .0812, toolCostUsd: 0,
  });
  expect(result.modelCostUsd).toBeCloseTo(.0482, 8);
  expect(result.rows).toMatchObject([
    { kind: "person", name: "web", text: "“Please refund this.”", textTone: "ink" },
    { name: "claude-haiku-4-5", offsetMs: 100, durationMs: 300, costUsd: .0009, costStatus: "billed" },
    { name: "sonnet", text: "Called get_order_status" },
    { name: "get_order_status", input: undefined, result: "Paid\nDetails", text: "Paid", textTone: "muted", failed: false },
    { name: "sonnet", text: "Called create_refund", tokens: { input: 1234, cached: 800, output: 50 } },
    { name: "create_refund", input: "first", failed: true, retry: false, text: "Timed out", textTone: "ink",
      errorDetail: "ETIMEDOUT · timeout · can be retried" },
    { name: "create_refund", input: "again", failed: true, retry: true, offsetMs: 34_200, durationMs: 30_000, error: "Timed out",
      errorDetail: "ETIMEDOUT · timeout · not retryable" },
    { name: "sonnet", text: "Called handoff_to_human" },
    { name: "handoff_to_human", input: undefined, result: "Sent", durationMs: 400, costUsd: 0 },
    { key: "reply", kind: "reply", name: "", text: "“Handed off. Done.”", textTone: "ink" },
  ]);
  expect(result.rows[1].text).toBeUndefined();
});

it("uses the sample history alone when SQL is absent, without guessing timings, retries or costs", () => {
  const result = buildRunSteps({ run, messages });
  expect(result).toMatchObject({
    timed: false, modelCalls: null, modelCostUsd: null, toolCostUsd: null, runningCostUsd: null, totalCostUsd: .0812,
  });
  expect(result.rows).toMatchObject([
    { kind: "person", name: "", text: "Please refund this." },
    { kind: "model", name: "", text: "Called get_order_status" },
    { name: "get_order_status", input: undefined, text: "Paid", result: "Paid\nDetails" },
    { text: "Called create_refund twice" },
    { name: "create_refund", input: "first", failed: true, error: "Timeout 1", textTone: "ink" },
    { name: "create_refund", input: "again", failed: true, error: "Timeout 2", retry: false },
    { text: "Called handoff_to_human" },
    { name: "handoff_to_human", input: undefined, text: "Sent" },
    { kind: "model", name: "", text: "Wrote the reply" },
    { key: "reply", kind: "reply", name: "", text: "“Handed off. Done.”", textTone: "ink" },
  ]);
  for (const row of result.rows) {
    expect(row.durationMs).toBeUndefined();
    expect(row.costUsd).toBeUndefined();
    expect(row.offsetMs).toBeUndefined();
  }
});

it("orders ties by id, labels model failures, clips replies and never reports negative running costs", () => {
  const failedModel = step("a", 0, 1, { ok: false, errorSummary: "Busy" });
  const final = step("b", 0, 1, { costUsd: .09 });
  const result = buildRunSteps({ run: { ...run, text: "x".repeat(281) }, messages: [], steps: [final, failedModel] });
  expect(result.rows[1]).toMatchObject({ failed: true, text: "Busy", textTone: "error" });
  expect(result.rows[2].text).toBe("Wrote the reply");
  expect(result.rows[3]).toMatchObject({ kind: "reply", text: "“" + "x".repeat(279) + "…”" });
  expect(result.runningCostUsd).toBeNull();
});

it("omits the reply row for a completed run with no reply text", () => {
  for (const source of [steps, undefined]) {
    const result = buildRunSteps({ run: { ...run, text: "  " }, messages, steps: source });
    expect(result.rows.some(row => row.kind === "reply")).toBe(false);
    expect(result.rows.some(row => row.text === "Wrote the reply")).toBe(false);
  }
});

it.each([
  ["failed", "No reply. The run failed before the agent answered."],
  ["cancelled", "No reply. The run was stopped before the agent answered."],
] as const)("explains a %s run without a reply, with or without timed steps", (status, text) => {
  const stopped = { ...run, status, text: " " };
  const timed = buildRunSteps({ run: stopped, messages: [], steps: steps.slice(0, 2) });
  expect(timed.rows[1].text).toBeUndefined();
  expect(timed.rows[2].text).toBe(status === "failed" ? "The run failed after this call" : undefined);
  for (const model of [timed, buildRunSteps({ run: stopped, messages: [] })]) {
    expect(model.rows.at(-1)).toMatchObject({ kind: "reply", text, textTone: "muted" });
  }
});

it("names each tool once in first-call order, marking only adjacent pairs as twice", () => {
  const stepCalls = ["a", "b", "b", "a", "c", "c", "c"].map((name, i) => ({ name, id: String(i) }));
  const result = buildRunSteps({ run, messages: [{ ...messages[1], stepCalls }] });
  expect(result.rows[1].text).toBe("Called a, b twice, c");
});

it("uses response counts without compactions, and prefers reconciled active and VM charges", () => {
  const usage = {
    inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, uncachedInputTokens: 10,
    outputTokens: 5, reasoningTokens: 0, costUsd: .0812,
  };
  const response = { ...usage, provider: "anthropic", model: "anthropic/sonnet", byok: false };
  const result = buildRunSteps({
    run: { ...run, status: "running", endedAt: undefined, responses: [
      { ...response, kind: "compaction", index: 0 }, { ...response, kind: "response", index: 1 },
    ] }, steps: [], messages,
  });
  expect(result).toMatchObject({ modelCalls: 1, durationMs: null, timed: false });
  expect(result.rows[1].name).toBe("sonnet");
  const totals = { ...usage, modelTokensCostUsd: .05, vmUsd: .01, activeTimeUsd: .02, toolCostUsd: .0012, reconciles: true };
  expect(buildRunSteps({ run: { ...run, totals }, steps, messages }).runningCostUsd).toBe(.03);
  const tool = step("tool", 400, 100, { kind: "tool", toolName: "lookup", costUsd: .0012 });
  expect(buildRunSteps({ run, steps: [steps[0], tool], messages })).toMatchObject({
    modelCostUsd: .0009, toolCostUsd: .0012, runningCostUsd: .0791,
  });
});
