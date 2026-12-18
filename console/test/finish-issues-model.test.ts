import { expect, it } from "vitest";
import type { IssueGroup } from "@/lib/client/types";
import { buildIssueList, groupKey, shownStatus, sortIssues, type IssueStateRow } from "@/lib/issue-model";

const now = Date.UTC(2026, 11, 14, 12);
const days = ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14"];
const tool: IssueGroup = {
  source: "errors", key: "tool:timeout:lookup", layer: "tool", category: "timeout", toolName: "lookup",
  summary: "", errors: 5, runs: 5, people: 3, failedRuns: 5, finishedRuns: 0,
  firstSeen: Date.UTC(2026, 11, 8), lastSeen: now, daily: [1, 0, 0, 0, 0, 2, 2],
};
const model = { ...tool, key: "model:timeout", layer: "model", toolName: "" };
const queue: IssueGroup = { ...tool, source: "queue", key: "admission:queued", layer: "admission", category: "queued", toolName: "" };
const resolved: IssueStateRow = { id: "iss_1", state: "resolved", actor: "ken", at: now, version: 2 };

function list(groups: IssueGroup[], states?: Map<string, IssueStateRow>) {
  return buildIssueList({ groups, truncated: false, freshnessLagMs: 0 }, { now, rangeDays: days, bucketDays: days }, states);
}

it("matches each state to its group, including a null tool name from the API", () => {
  const ignored: IssueStateRow = { ...resolved, id: "iss_2", state: "ignored" };
  // @ts-expect-error The wire value can be null where the SQL group has an empty string.
  const noTool = groupKey({ ...model, toolName: null });
  expect(noTool).toBe(groupKey(model));
  const states = new Map([[noTool, ignored], [groupKey(tool), resolved]]);
  const { issues } = list([tool, model], states);
  expect(issues).toMatchObject([
    { key: tool.key, bucket: "resolved", change: resolved },
    { key: model.key, bucket: "ignored", change: ignored },
  ]);
  expect(issues.map(shownStatus)).toEqual(["Resolved", "Ignored"]);
});

it("does not apply a resolution to a group that differs in any part of the lookup key", () => {
  const states = new Map([[groupKey(tool), resolved]]);
  for (const field of ["key", "layer", "category", "toolName"] as const) {
    const other = { ...tool, [field]: "other" };
    const { issues } = list([other], states);
    expect(issues[0].bucket, field).toBe("open");
    expect(issues[0].change, field).toBeUndefined();
  }
});

it("reopens a regression even when activity is quiet and weights each person twice", () => {
  const quiet = { ...tool, lastSeen: Date.UTC(2026, 11, 10), daily: [1, 2, 2, 0, 0, 0, 0] };
  const regressed: IssueStateRow = { ...resolved, state: "regressed", actor: "system", at: quiet.lastSeen, version: 3 };
  const open: IssueStateRow = { ...resolved, id: "iss_2", state: "open" };
  const { issues } = list([model, quiet], new Map([[groupKey(model), open], [groupKey(quiet), regressed]]));
  expect(issues).toMatchObject([
    { key: quiet.key, bucket: "open", status: "Regressed", score: 6, change: regressed },
    { key: model.key, bucket: "open", status: "New", change: open },
  ]);
  expect(shownStatus(issues[0])).toBe("Regressed");
});

it("Recommended puts a regression ahead of an ongoing issue with more people and a higher score", () => {
  const ongoing = { ...model, firstSeen: Date.UTC(2026, 11, 1) };
  const regressed: IssueStateRow = { ...resolved, state: "regressed", actor: "system", version: 3 };
  const { issues } = list([ongoing, { ...tool, people: 1 }], new Map([[groupKey(tool), regressed]]));
  expect(issues).toMatchObject([
    { key: tool.key, status: "Regressed", people: 1, score: 2 },
    { key: model.key, status: "Ongoing", people: 3, score: 3 },
  ]);
  expect(sortIssues(issues, "Most people").map(issue => issue.key)).toEqual([model.key, tool.key]);
});

it("uses the matching state for queued admissions", () => {
  const { issues } = list([queue], new Map([[groupKey(queue), resolved]]));
  expect(issues[0].bucket).toBe("resolved");
  expect(issues[0].change).toEqual(resolved);
});

it("keeps every group open without a state read, including one-offs", () => {
  const { issues, oneOffs } = list([tool, queue, { ...model, runs: 1 }]);
  expect(issues).toHaveLength(2);
  expect(oneOffs).toHaveLength(1);
  for (const issue of [...issues, ...oneOffs]) {
    expect(issue.bucket).toBe("open");
    expect(issue.change).toBeUndefined();
    expect(shownStatus(issue)).toBe(issue.status);
  }
});
