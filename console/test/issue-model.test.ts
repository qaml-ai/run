import { expect, it } from "vitest";
import { buildIssueList, issueRef, SORTS, sortIssues, type IssueSort } from "@/lib/issue-model";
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

it("titles issues by people, falling back to runs and then to errors", () => {
  const cases: [Partial<IssueGroup>, string, string][] = [
    [{ people: 1234 }, "Tool error", "1,234 people's lookup calls timed out"],
    [{ people: 1 }, "Tool error", "1 person's lookup calls timed out"],
    [{ people: 0, runs: 3, toolName: "publish_listings", category: "tool_execution" }, "Tool error", "publish_listings calls failed in 3 runs"],
    [{ people: 0, runs: 1 }, "Tool error", "lookup calls timed out in 1 run"],
    [{ layer: "tool", toolName: "", people: 0 }, "Tool error", "2 runs timed out"],
    [{ layer: "model", category: "context_length" }, "Model error", "2 people's runs passed the model's context limit"],
    [{ layer: "model", category: "provider_error", people: 0, runs: 1 }, "Model error", "1 run hit model provider errors"],
    [{ layer: "harness", category: "output_limit" }, "Runtime error", "2 people's runs hit the output limit"],
    [{ layer: "unrecognized", category: "other" }, "Runtime error", "2 people's runs hit runtime errors"],
    [{ layer: "delivery", people: 0 }, "Delivery error", "Replies failed to deliver in 2 runs"],
    [{ layer: "admission", category: "concurrency_limit" }, "Refused", "2 people's runs were refused at your limit"],
    [{ layer: "api", category: "validation", people: 0, runs: 0, errors: 8 }, "API error", "Requests were rejected as invalid in 8 runs"],
    [{ layer: "api", category: "auth" }, "API error", "2 people's requests were refused for bad credentials"],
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
  expect(issue.title).toEqual([{ text: "2 people's " }, code, { text: " calls timed out" }]);
  expect(issue.detail).toEqual([code, { text: " before " }, code, code]);
  expect(issue.shortName).toEqual([code, { text: " timeouts" }]);
  expect(view({ toolName, category: "tool_denied" })).toMatchObject({
    detail: [{ text: "Tool denied" }], shortName: [code, { text: " errors" }],
  });
  expect(view(queue)).toMatchObject({
    detail: [{ text: "Runs waited because every slot was busy" }], shortName: [{ text: "runs waiting for a slot" }],
  });
  expect(view({ layer: "model", category: "provider_error" }).shortName).toEqual([{ text: "model provider errors" }]);
  expect(view({ layer: "model", category: "context_length" }).shortName).toEqual([{ text: "context limit errors" }]);
  expect(view({ layer: "delivery" }).shortName).toEqual([{ text: "delivery errors" }]);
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
