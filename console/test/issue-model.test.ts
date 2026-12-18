import { expect, it } from "vitest";
import { buildIssueList, issueRef, shortErrorOf, SORTS, sortIssues, type IssueSort } from "@/lib/issue-model";
import type { IssueGroup } from "@/lib/client/types";

const hour = 3_600_000;
const now = Date.UTC(2026, 11, 14, 15, 5);
const days = Array.from({ length: 7 }, (_, i) => "2026-12-" + String(i + 8).padStart(2, "0"));
const ctx = { now, rangeDays: days, bucketDays: days };
function group(changes: Partial<IssueGroup> = {}): IssueGroup {
  return {
    source: "errors", layer: "tool", category: "timeout", toolName: "lookup", key: "tool:timeout:lookup",
    firstSeen: now - 8 * 24 * hour, lastSeen: now, runs: 2, errors: 2, people: 2, failedRuns: 1,
    finishedRuns: 1, daily: [1, 0, 0, 0, 0, 0, 1], summary: "", ...changes,
  };
}
const queue = group({ key: "admission:queued", layer: "admission", category: "queued", source: "queue", toolName: "" });
const list = (groups: IssueGroup[], pickedDay?: string) =>
  buildIssueList({ groups, truncated: true, freshnessLagMs: 123 }, { ...ctx, pickedDay });
function view(changes: Partial<IssueGroup>) {
  const { issues, oneOffs } = list([group(changes)]);
  return issues[0] ?? oneOffs[0];
}

it("gives Quiet precedence only after 72 hours and includes exactly seven days in New", () => {
  const firstSeen = now - 7 * 24 * hour;
  const lastSeen = now - 72 * hour;
  expect(view({ firstSeen, lastSeen: lastSeen - 1 })).toMatchObject({ status: "Quiet", score: .5 });
  expect(view({ firstSeen, lastSeen })).toMatchObject({ status: "New", score: 3 });
  expect(view({ firstSeen: firstSeen - 1 })).toMatchObject({ status: "Ongoing", score: 2 });
});

it("requires a baseline, six recent runs and at least 1.5 times the earlier daily rate", () => {
  const firstSeen = now - 6 * 24 * hour;
  expect(view({ daily: [0, 0, 0, 0, 0, 0, 20] }).status).toBe("Ongoing");
  expect(view({ daily: [1, 0, 0, 0, 0, 0, 5] }).status).toBe("Ongoing");
  expect(view({ daily: [1, 0, 0, 0, 6, 0, 0] }).status).toBe("Escalating");
  expect(view({ daily: [2, 2, 2, 2, 3, 3, 2] }).status).toBe("Ongoing");
  expect(view({ daily: [100, 2, 2, 2, 2, 3, 3, 3], firstSeen })).toMatchObject({ status: "Escalating", score: 4 });
  expect(view({ daily: [1, 0, 0, 0, 0, 0, 6], lastSeen: now - 73 * hour }).status).toBe("Quiet");
});

it("splits on distinct range runs and uses error count only when no run is known", () => {
  const result = list([
    group({ key: "repeat", runs: 1, errors: 12 }),
    group({ key: "no runs", runs: 0, errors: 2 }),
    group({ key: "once", runs: 0, errors: 1, firstSeen: now }),
    group({ key: "two", runs: 2 }),
  ]);
  expect(result.issues.map(i => i.key)).toEqual(["two", "no runs"]);
  expect(result.oneOffs.map(i => i.key)).toEqual(["once", "repeat"]);
  expect(result).toMatchObject({ rangeDays: days, bucketDays: days, truncated: true, freshnessLagMs: 123 });
  expect(issueRef(result.issues[0])).toEqual({ key: "two", layer: "tool", category: "timeout", toolName: "lookup", source: "errors" });
});

it("classifies silent failures only for errors with a completion and no failed runs", () => {
  expect(view({ failedRuns: 0, finishedRuns: 1 }).silent).toBe(true);
  expect(view({ failedRuns: 0, finishedRuns: 0 }).silent).toBe(false);
  expect(view({ failedRuns: 1, finishedRuns: 1 }).silent).toBe(false);
  expect(view({ ...queue, failedRuns: 0, finishedRuns: 1 }).silent).toBe(false);
});

it("titles every issue as people, or else runs, hitting one thing", () => {
  const cases: [Partial<IssueGroup>, string, string][] = [
    [{ people: 1234 }, "Tool error", "1,234 people hit lookup timeouts"],
    [{ people: 1 }, "Tool error", "1 person hit lookup timeouts"],
    [{ people: 0, runs: 3, toolName: "publish_listings", category: "tool_execution" }, "Tool error", "3 runs hit publish_listings errors"],
    [{ people: 0, runs: 1 }, "Tool error", "1 run hit lookup timeouts"],
    [{ category: "validation" }, "Tool error", "2 people hit invalid lookup calls"],
    [{ category: "not_found" }, "Tool error", "2 people hit lookup not-found errors"],
    [{ category: "upstream_unavailable" }, "Tool error", "2 people hit lookup outages"],
    [{ category: "something_new" }, "Tool error", "2 people hit lookup errors"],
    [{ layer: "tool", toolName: "", people: 0 }, "Tool error", "2 runs hit tool errors"],
    [{ layer: "model", category: "context_length" }, "Model error", "2 people hit the model's context limit"],
    [{ layer: "model", category: "provider_error", people: 0, runs: 1 }, "Model error", "1 run hit model provider errors"],
    [{ layer: "model", category: "reasoning_required" }, "Model error", "2 people hit a model that can't reason"],
    [{ layer: "model", category: "other" }, "Model error", "2 people hit model errors"],
    [{ layer: "harness", category: "output_limit" }, "Runtime error", "2 people hit the run's output limit"],
    [{ layer: "harness", category: "crash_or_recovery" }, "Runtime error", "2 people hit runtime restarts"],
    [{ layer: "unrecognized", category: "other" }, "Runtime error", "2 people hit runtime errors"],
    [{ layer: "delivery", people: 0 }, "Delivery error", "2 runs hit reply delivery failures"],
    [{ layer: "admission", category: "concurrency_limit" }, "Refused", "2 people hit refusals at your limit"],
    [{ layer: "admission", category: "quota_or_budget" }, "Refused", "2 people hit your spend limit"],
    [{ layer: "admission", category: "admission_queue" }, "Refused", "2 people hit a full queue"],
    [{ layer: "api", category: "validation", people: 0, runs: 0, errors: 8 }, "API error", "8 runs hit invalid requests"],
    [{ layer: "api", category: "auth" }, "API error", "2 people hit credential errors"],
    [{ layer: "api", category: "other" }, "API error", "2 people hit API errors"],
    [queue, "Queued", "2 people waited for a free slot"],
    [{ ...queue, people: 1 }, "Queued", "1 person waited for a free slot"],
    [{ ...queue, people: 0 }, "Queued", "2 runs waited for a free slot"],
    [{ ...queue, people: 0, runs: 1 }, "Queued", "1 run waited for a free slot"],
  ];
  for (const [input, kind, titleText] of cases) {
    const issue = view(input);
    expect(issue).toMatchObject({ kind, titleText });
    expect(issue.title.map(p => p.text).join("")).toBe(titleText);
  }
});

it("marks every literal tool occurrence and preserves exact text and fallback details", () => {
  const toolName = "tool.a+";
  const code = { text: toolName, code: true };
  const issue = view({ toolName, summary: "tool.a+ before tool.a+tool.a+" });
  expect(issue.title).toEqual([{ text: "2 people hit " }, code, { text: " timeouts" }]);
  expect(issue.detail).toEqual([code, { text: " before " }, code, code]);
  expect(issue.shortName).toEqual([code, { text: " timeouts" }]);
  expect(view({ toolName, category: "validation" })).toMatchObject({
    title: [{ text: "2 people hit invalid " }, code, { text: " calls" }],
    shortName: [{ text: "invalid " }, code, { text: " calls" }],
  });
  expect(view({ toolName, category: "tool_denied" })).toMatchObject({
    detail: [{ text: "Tool denied" }], shortName: [code, { text: " denials" }],
  });
  expect(view(queue)).toMatchObject({
    detail: [{ text: "Runs waited because every slot was busy" }], shortName: [{ text: "runs waiting for a slot" }],
  });
  const short = (changes: Partial<IssueGroup>) => view(changes).shortName.map(p => p.text).join("");
  expect(short({ layer: "model", category: "provider_error" })).toBe("model provider errors");
  expect(short({ layer: "model", category: "context_length" })).toBe("model's context limit");
  expect(short({ layer: "model", category: "model_unavailable" })).toBe("unavailable model");
  expect(short({ layer: "model", category: "reasoning_required" })).toBe("model that can't reason");
  expect(short({ layer: "admission", category: "quota_or_budget" })).toBe("spend limit");
  expect(short({ layer: "tool", toolName: "" })).toBe("tool errors");
  expect(short({ layer: "delivery" })).toBe("reply delivery failures");
});

it("filters both lists by day without reclassifying issues or ordering by runs shown", () => {
  const groups = [
    group({ key: "first", runs: 12, daily: [1, 11, 0, 0, 0, 0, 0] }),
    group({ key: "second", runs: 4, daily: [4, 0, 0, 0, 0, 0, 0] }),
    group({ key: "absent", runs: 10, daily: [0, 10, 0, 0, 0, 0, 0] }),
    group({ key: "single", runs: 1, daily: [1, 0, 0, 0, 0, 0, 0] }),
    group({ key: "other", runs: 1, daily: [0, 1, 0, 0, 0, 0, 0] }),
  ];
  expect(list(groups).issues.map(i => i.runsShown)).toEqual([12, 10, 4]);
  const { issues, oneOffs } = list(groups, days[0]);
  expect(issues.map(i => i.runsShown)).toEqual([1, 4]);
  expect(oneOffs.map(i => i.key)).toEqual(["single"]);
  for (const sort of Object.keys(SORTS) as IssueSort[]) {
    expect(sortIssues(issues, sort).map(i => i.key)).toEqual(["first", "second"]);
  }
});

it("sorts by weighted impact, then runs and recency, and keeps ties stable without mutating input", () => {
  const rows = [
    view({ key: "a", people: 6, runs: 10, lastSeen: now - hour }),
    view({ key: "b", people: 4, runs: 10, firstSeen: now - hour }),
    view({ key: "c", people: 6, runs: 9 }),
    view({ key: "d", people: 7, runs: 15, lastSeen: now - 74 * hour }),
    view({ key: "e", people: 4, runs: 10, firstSeen: now - hour }),
  ];
  const order = (sort: IssueSort) => sortIssues(rows, sort).map(i => i.key).join("");
  expect(order("Recommended")).toBe("beacd");
  expect(order("Most people")).toBe("dacbe");
  expect(order("Most runs")).toBe("dabec");
  expect(order("Newest")).toBe("beacd");
  expect(order("Last seen")).toBe("bcead");
  expect(rows.map(i => i.key).join("")).toBe("abcde");
});

const modelGroup = (changes: Partial<IssueGroup>) => group({
  layer: "model", category: "provider_error", toolName: "", key: "model:provider_error", people: 23, runs: 23, errors: 23, ...changes,
});

it("names a model issue's model in code, as a tool issue names its tool", () => {
  const issue = view(modelGroup({ model: "anthropic/claude-sonnet-4-5" }));
  expect(issue.title).toEqual([{ text: "23 people hit " }, { text: "claude-sonnet-4-5", code: true }, { text: " errors" }]);
  expect(issue.titleText).toBe("23 people hit claude-sonnet-4-5 errors");
  expect(issue.shortName).toEqual([{ text: "claude-sonnet-4-5", code: true }, { text: " errors" }]);
  // Several models, or none known: the title stays general.
  expect(view(modelGroup({})).titleText).toBe("23 people hit model provider errors");
  // Categories with their own words keep them.
  expect(view(modelGroup({ category: "context_length", model: "x/claude-sonnet-4-5" })).titleText).toBe("23 people hit the model's context limit");
});

it("names a suffix whole, or not at all", () => {
  expect(shortErrorOf("claude-sonnet-4-5 returned 529: the provider was overloaded")).toBe("529 overloaded");
  expect(shortErrorOf("The reply was cut off at the output limit")).toBe("cut off at its output limit");
  expect(shortErrorOf("Stream closed early")).toBe("Stream closed early");
  // A long or unfinished clause is never cut short: it gives way to the key.
  expect(shortErrorOf("The triage model, claude-haiku-4-5, returned an error the provider described at length")).toBe("");
});

it("never gives two model issues of one model the same title", () => {
  const groups = [
    modelGroup({ key: "a", model: "anthropic/claude-sonnet-4-5", summary: "claude-sonnet-4-5 returned 529: the provider was overloaded" }),
    modelGroup({ key: "b", model: "anthropic/claude-sonnet-4-5", summary: "The provider returned 500 while streaming" }),
    modelGroup({ key: "c", model: "anthropic/claude-sonnet-4-5", summary: "" }),
    modelGroup({ key: "d", model: "anthropic/claude-sonnet-4-5", summary: "" }),
    modelGroup({ key: "e", model: "openai/gpt-5-mini", summary: "" }),
  ];
  const { issues } = list(groups);
  const titles = Object.fromEntries(issues.map(i => [i.key, i.titleText]));
  expect(titles).toEqual({
    a: "23 people hit claude-sonnet-4-5 errors",
    b: "23 people hit claude-sonnet-4-5 errors (500)",
    c: "23 people hit claude-sonnet-4-5 errors (c)",
    d: "23 people hit claude-sonnet-4-5 errors (d)",
    e: "23 people hit gpt-5-mini errors",
  });
  expect(new Set(Object.values(titles)).size).toBe(5);
  // The later issue's short name carries the same words, and picking a day never renames anyone.
  expect(issues.find(i => i.key === "b")!.shortName.map(p => p.text).join("")).toBe("claude-sonnet-4-5 errors (500)");
  const day = list(groups, days[6]);
  expect(Object.fromEntries(day.issues.map(i => [i.key, i.titleText]))).toEqual(titles);
  const overloaded = list([groups[0], modelGroup({ key: "z", model: groups[0].model, summary: groups[0].summary })]).issues;
  expect(overloaded.map(i => i.titleText)).toEqual([
    "23 people hit claude-sonnet-4-5 errors", "23 people hit claude-sonnet-4-5 errors (529 overloaded)",
  ]);
});
