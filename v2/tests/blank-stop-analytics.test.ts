import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessageEventStream, normalizeContext, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { resolveRunLimits } from "../worker/src/lib/run-limits.ts";
import { EMPTY_STOP_ERROR } from "../worker/src/pi/length-guard.ts";
import { wrapStreamsWithOverrides } from "../worker/src/pi/models.ts";

const completed = (extra = {}) => ({ type: "response.completed", response: {
  id: "PRIVATE_ID", status: "completed", output: [], ...extra,
} });
const model = { id: "gpt-6-luna", provider: "azure", api: "azure-openai-responses", input: ["text"], maxTokens: 8192,
  cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
const blank: AssistantMessage = {
  role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE_REASON", thinkingSignature: "PRIVATE_SIGNATURE" }],
  api: model.api, model: model.id, provider: model.provider, timestamp: 2, stopReason: "stop", rawStopReason: "completed",
  usage: { input: 10, output: 3, reasoning: 3, totalTokens: 13, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } },
};

async function sample(events: unknown[], gate = "", change: Partial<AssistantMessage> = {}) {
  const points: string[][] = [];
  let requests = 0, claims = 0, discards = 0;
  const streams = wrapStreamsWithOverrides({
    stream() { throw new Error("unexpected stream"); },
    streamSimple(requested, _context, options) {
      assert.equal(requested.provider + "/" + requested.id, "azure/gpt-6-luna");
      requests++;
      const provider = createAssistantMessageEventStream();
      for (const event of events) void options!.onProviderStreamEvent!(event, model);
      const message = requests === 2 && gate !== "twice"
        ? { ...blank, content: [{ type: "text" as const, text: "PRIVATE_ANSWER" }] } : { ...blank, ...change };
      provider.push({ type: "done", reason: "stop", message });
      return provider;
    },
  }, () => ({}), {
    tenantId: "tenant", agentId: "agent", getRunId: () => "run", mediaBucket: undefined as never,
    analytics: { writeDataPoint(point) {
      if (gate === "throw") throw new Error("offline");
      if (point?.blobs?.[0] === "blank_stop_decision") points.push(point.blobs as string[]);
    } },
    claimBlankRetry: gate === "no_claim" ? undefined : (_, denied) => {
      claims++;
      if (gate === "already_claimed") denied?.(gate);
      return !["already_claimed", "claim_denied"].includes(gate);
    },
    onPartial: gate === "no_bound_task" ? () => {} : undefined,
    getRunStreamLimits: () => gate === "no_limits" ? null : ({
      ...resolveRunLimits({}), maxOutputTokens: null, priorRunOutputTokens: 0, spendLimitUsd: null,
      priorRunSpendUsd: 0, balanceExhausted: gate === "balance_exhausted" && !!discards,
    }),
    onAbortedUsage: gate === "no_meter" ? undefined : () => { discards++; },
  });
  const result = await streams.streamSimple(model, normalizeContext({ messages: [
    { role: "user", content: "PRIVATE_PROMPT", timestamp: 1 },
    ...gate === "prior" ? [
      { ...blank, stopReason: "toolUse" as const, content: [{ type: "text" as const, text: "PRIVATE_PRIOR" },
        { type: "toolCall" as const, id: "PRIVATE_CALL", name: "PRIVATE_TOOL", arguments: {} }] },
      { role: "toolResult" as const, toolCallId: "PRIVATE_CALL", toolName: "PRIVATE_TOOL", content: [], isError: false, timestamp: 3 },
    ] : [],
  ] }), {}).result();
  assert.doesNotMatch(JSON.stringify(points), /PRIVATE|https:|sk-/);
  const records = [...Map.groupBy(points, row => row[7]!.slice(0, 12)).values()].map(rows => {
    rows.forEach((row, i) => {
      assert.deepEqual(row.slice(1, 6), ["tenant", "agent", "run", "recorded", "azure/gpt-6-luna"]);
      assert.ok(row[7]!.length <= 240);
      assert.equal(row[7]!.slice(13, 19), String(i + 1).padStart(2, "0") + "/" + String(rows.length).padStart(2, "0") + " ");
    });
    return { code: rows[0]![6], data: JSON.parse(rows.map(row => row[7]!.slice(19)).join("")) };
  });
  return { requests, claims, discards, result, records };
}

const pending = { type: "response.in_progress", response: { content_filters: null } };

test("Azure null snapshots allow one same-model resend after a safe reasoning-only completion", async () => {
  const safe = { filtered: false, severity: "safe" };
  const categories = { hate: safe, sexual: safe, violence: safe, self_harm: safe };
  const content_filters = [
    { blocked: false, source_type: "prompt", content_filter_results: { ...categories, jailbreak: { filtered: false, detected: false } } },
    { blocked: false, source_type: "completion", content_filter_results: { ...categories, protected_material_text: { filtered: false, detected: false } } },
  ];
  const reasoning = { type: "reasoning", encrypted_content: "PRIVATE_REASON" };
  const part = { type: "output_text", text: "" };
  const message = { type: "message", status: "completed", content: [part] };
  const { requests, claims, discards, records, result } = await sample([
    { type: "response.created", response: { content_filters: null } }, pending,
    { type: "response.output_item.added", item: reasoning },
    { type: "response.output_item.done", item: reasoning },
    { type: "response.output_item.added", item: { type: "message", status: "in_progress", content: [] } },
    { type: "response.content_part.added", part },
    { type: "response.output_text.done", text: "" },
    { type: "response.content_part.done", part },
    { type: "response.output_item.done", item: message },
    completed({ content_filters, output: [reasoning, message], usage: { output_tokens: 125, output_tokens_details: { reasoning_tokens: 125 } } }),
  ], "", {
    content: [...blank.content, { type: "text", text: "" }],
    usage: { ...blank.usage, output: 125, reasoning: 125, totalTokens: 135 },
  });
  assert.deepEqual([requests, claims, discards], [2, 1, 1]);
  assert.equal(result.errorMessage, undefined);
  assert.deepEqual(records.map(r => r.code), ["claimed_and_resent"]);
  const { parts, outputTokens, reasoningTokens, filters } = records[0]!.data;
  assert.deepEqual([parts, outputTokens, reasoningTokens], [["thinking", "text"], 125, 125]);
  assert.deepEqual(filters, [{ content_filters }]);
});

test("null filter fields act like absent fields for retry and prior-answer recovery", async () => {
  for (const key of ["content_filters", "content_filter_results", "content_filter_result", "prompt_filter_results"]) {
    const { requests, records } = await sample([{ type: "response.in_progress", response: { [key]: null } }, completed()]);
    assert.equal(requests, 2, key);
    assert.deepEqual(records.map(r => r.code), ["claimed_and_resent"]);
    assert.deepEqual(records[0]!.data.filters, []);
  }
  const { requests, records } = await sample([pending, completed()], "prior");
  assert.equal(requests, 1);
  assert.deepEqual(records.map(r => r.code), ["recovered_prior_answer"]);
});

test("first evidence veto survives later clean events, with only allowlisted fields", async () => {
  const filters = (category: string, value: object) => ({ content_filters: [{ source: "prompt" }, {
    source_type: "completion", blocked: false, content_filter_results: { [category]: value },
  }] });
  for (const [events, code, path, value] of [
    [[completed(filters("hate", { filtered: false, severity: "low" }))], "unsafe_severity", "response.content_filters[1].content_filter_results.hate.severity", "low"],
    [[completed(filters("jailbreak", { detected: null }))], "unsafe_detected", "response.content_filters[1].content_filter_results.jailbreak.detected", null],
    [[completed(filters("PRIVATE_CATEGORY", { detected: "PRIVATE_FLAG" }))], "unsafe_detected", "response.content_filters[1].content_filter_results.other.detected", "other"],
    [[pending, completed({ content_filters: [{ blocked: true }] })], "unsafe_blocked", "response.content_filters[0].blocked", true],
    [[{ type: "response.created", response: { content_filters: "PRIVATE_FILTER" } }, pending, completed()], "unsafe_content_filters", "response.content_filters", "other"],
    [[completed({ content_filter_results: { hate: null } })], "invalid_filter_entry", "response.content_filter_results.hate", null],
    [[completed({ content_filters: [null] })], "invalid_filter_entry", "response.content_filters[0]", null],
    [[{ type: "response.content_filter_results" }, completed()], "unsafe_type", "type", "response.content_filter_results"],
    [[completed({ output: [{ type: "message", content: [{ type: "PRIVATE_PART" }] }] })], "content_part_type", "response.output[0].content[0].type", "other"],
  ] as const) {
    const { requests, claims, result, records } = await sample([...events]);
    assert.equal(result.errorMessage, EMPTY_STOP_ERROR);
    assert.deepEqual([requests, claims, records.length], [1, 0, 1]);
    assert.equal(records[0]!.code, "skipped:" + code);
    assert.deepEqual(records[0]!.data.issue, { reason: code, path, value });
    assert.equal(records[0]!.data.terminal.status, "completed");
    if (code === "unsafe_severity") assert.deepEqual(records[0]!.data.filters, [filters("hate", { filtered: false, severity: "low" })]);
  }
});

test("terminal-only items and unknown strings never leak their contents", async () => {
  for (const type of ["compaction", "tool_search_call", "tool_search_output", "web_search_call", "function_call", "custom_tool_call", "PRIVATE_TYPE"]) {
    const { records, requests, result } = await sample([{ type: "PRIVATE_EVENT" }, completed({ output: [
      { type: "reasoning", encrypted_content: "PRIVATE_ENCRYPTED" },
      { type: "message", phase: "PRIVATE_PHASE", content: [{ type: "output_text", text: "PRIVATE_OUTPUT" }] },
      { type, status: "completed", name: "PRIVATE_TOOL", arguments: "https://PRIVATE/sk-private" },
    ] })]);
    assert.equal(requests, 1);
    assert.equal(result.errorMessage, EMPTY_STOP_ERROR);
    const { code, data } = records[0]!;
    assert.equal(code, "skipped:output_item_type");
    assert.equal(data.issue.value, type === "PRIVATE_TYPE" ? "other" : type);
    assert.deepEqual(data.events, ["other", "response.completed"]);
    assert.equal(data.terminal.reasoningItems, 1);
    assert.deepEqual(data.terminal.output[1], ["message", "undefined", true, ["output_text"]]);
    assert.deepEqual(data.terminal.output[2], [data.issue.value, "completed"]);
  }
});

test("run gates, successful resend, second blank and analytics failure preserve request counts", async () => {
  for (const gate of ["no_limits", "no_bound_task", "no_meter", "no_claim", "claim_denied", "already_claimed", "balance_exhausted"]) {
    const { requests, records, discards } = await sample([completed()], gate);
    assert.deepEqual([requests, discards], [1, Number(gate === "balance_exhausted")]);
    assert.deepEqual(records.map(r => r.code), ["skipped:" + gate]);
  }
  for (const gate of ["", "twice", "throw"]) {
    const { requests, records, claims, discards, result } = await sample([completed()], gate);
    assert.deepEqual([requests, claims, discards], [2, 1, 1]);
    assert.equal(result.errorMessage, gate === "twice" ? EMPTY_STOP_ERROR : undefined);
    assert.deepEqual(records.map(r => [r.code, r.data.attempt, r.data.retry, r.data.reasoningTokens]),
      gate === "throw" ? [] : [["claimed_and_resent", 1, false, 3], ...(gate === "twice" ? [["skipped:second_blank", 2, true, 3]] : [])]);
  }
});

test("message vetoes and prior-answer availability are independent of recovery", async () => {
  for (const [code, change] of [
    ["raw_stop", { rawStopReason: "PRIVATE_RAW" }],
    ["message_error", { errorMessage: "PRIVATE_ERROR" }],
    ["unsafe_diagnostics", { diagnostics: [{ type: "PRIVATE_error", timestamp: 1 }] }],
  ] as const) {
    const { records, requests, result } = await sample([completed()], "", { ...change } as Partial<AssistantMessage>);
    assert.equal(requests, 1);
    assert.equal(result.errorMessage, EMPTY_STOP_ERROR);
    assert.equal(records[0]!.code, "skipped:" + code);
  }
  for (const clean of [true, false]) {
    const { records, requests, claims, result } = await sample(clean ? [completed()] : [], "prior");
    assert.deepEqual([requests, claims, records[0]!.data.prior], [1, 0, true]);
    assert.equal(records[0]!.code, clean ? "recovered_prior_answer" : "skipped:not_terminal");
    assert.equal(result.errorMessage, clean ? undefined : EMPTY_STOP_ERROR);
  }
});
