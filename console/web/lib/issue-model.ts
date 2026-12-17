import type { IssueGroup, IssueGroups, IssueRef } from "./client/types";
import { formatCount } from "./time-words";

export type IssueStatus = "Escalating" | "New" | "Ongoing" | "Quiet";
export type IssueKind = "Tool error" | "Model error" | "Runtime error" | "Delivery error" | "Refused" | "API error" | "Queued";
export type IssueSort = "Recommended" | "Most people" | "Most runs" | "Newest" | "Last seen";
export type TitlePart = { text: string; code?: boolean };
export type IssueView = IssueGroup & {
  kind: IssueKind; silent: boolean; status: IssueStatus;
  title: TitlePart[]; titleText: string; detail: TitlePart[]; shortName: TitlePart[];
  runsShown: number; score: number;
};
export type IssueList = {
  issues: IssueView[]; oneOffs: IssueView[]; bucketDays: string[]; rangeDays: string[];
  truncated: boolean; freshnessLagMs: number | null;
};

export const SORTS: Record<IssueSort, string> = {
  Recommended: "people affected, weighted by how fast the issue is growing.",
  "Most people": "the most people affected first.",
  "Most runs": "the most affected runs first.",
  Newest: "first seen most recently.",
  "Last seen": "happened most recently.",
};

export const STATUS_TIPS: Record<IssueStatus, string> = {
  Escalating: "More runs a day in the last 3 days than in the 4 days before.",
  New: "First seen in the last 7 days.",
  Ongoing: "Seen in the last 3 days, at a steady or falling rate.",
  Quiet: "Not seen in the last 3 days.",
};

export const issueRef = ({ key, source, layer, category, toolName }: IssueGroup): IssueRef =>
  ({ key, source, layer, category, toolName });

const weight: Record<IssueStatus, number> = { Escalating: 2, New: 1.5, Ongoing: 1, Quiet: 0.25 };
const sum = (values: number[]) => values.reduce((total, n) => total + n, 0);
const hour = 3_600_000;

function statusOf({ daily, firstSeen, lastSeen }: IssueGroup, now: number): IssueStatus {
  if (now - lastSeen > 72 * hour) return "Quiet";
  const recent = sum(daily.slice(-3));
  const earlier = sum(daily.slice(-7, -3));
  if (earlier > 0 && recent >= 6 && recent / 3 >= 1.5 * earlier / 4) return "Escalating";
  return now - firstSeen <= 7 * 24 * hour ? "New" : "Ongoing";
}

const layers: Record<string, { kind: IssueKind; fallback: string; verbs: Record<string, string> }> = {
  tool: {
    kind: "Tool error", fallback: "failed",
    verbs: {
      timeout: "timed out", tool_execution: "failed", tool_denied: "were denied", validation: "were rejected as invalid",
      not_found: "came back with not found", auth: "were refused access", rate_limit: "were rate limited",
      upstream_unavailable: "couldn't reach their service", mcp_error: "failed in the MCP server",
      browser_error: "failed in the browser", sandbox_or_vm: "failed in the sandbox", conflict: "hit a conflict",
    },
  },
  model: {
    kind: "Model error", fallback: "hit model errors",
    verbs: {
      context_length: "passed the model's context limit", provider_error: "hit model provider errors",
      rate_limit: "were rate limited by the model provider", model_unavailable: "asked for a model that wasn't available",
      content_filter: "were blocked by the model's content filter", output_limit: "hit the model's output limit",
      runaway_output: "were stopped for runaway output", reasoning_required: "needed a reasoning model",
      timeout: "timed out waiting for the model", auth: "were refused by the model provider", quota_or_budget: "ran out of model credit",
    },
  },
  harness: {
    kind: "Runtime error", fallback: "hit runtime errors",
    verbs: {
      output_limit: "hit the output limit", crash_or_recovery: "were interrupted and restarted",
      sandbox_or_vm: "hit sandbox errors", timeout: "timed out", cancelled: "were cancelled",
      runaway_output: "were stopped for runaway output",
    },
  },
  delivery: { kind: "Delivery error", fallback: "failed to deliver", verbs: {} },
  admission: {
    kind: "Refused", fallback: "were refused",
    verbs: {
      concurrency_limit: "were refused at your limit", rate_limit: "were rate limited",
      quota_or_budget: "were refused by a spend limit", admission_queue: "couldn't get a place in the queue",
    },
  },
  api: {
    kind: "API error", fallback: "failed",
    verbs: {
      validation: "were rejected as invalid", auth: "were refused for bad credentials", rate_limit: "were rate limited",
      not_found: "asked for something that doesn't exist",
    },
  },
};

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const code = (text: string) => ({ text, code: true });

function titleOf({ source, layer, toolName, people, runs, errors }: IssueGroup, verb: string): TitlePart[] {
  const n = people || runs || errors;
  const count = formatCount(n);
  const runCount = count + (n === 1 ? " run" : " runs");
  if (source === "queue") {
    const subject = people ? count + (people === 1 ? " person" : " people") : runCount;
    return [{ text: subject + " waited for a free slot" }];
  }

  const owner = count + (people === 1 ? " person's " : " people's ");
  if (layer === "tool" && toolName) {
    return [
      ...(people ? [{ text: owner }] : []), code(toolName),
      { text: " calls " + verb + (people ? "" : " in " + runCount) },
    ];
  }
  const object = layer === "delivery" ? "replies" : layer === "api" ? "requests" : "runs";
  if (people) return [{ text: owner + object + " " + verb }];
  if (object === "runs") return [{ text: runCount + " " + verb }];
  return [{ text: capitalize(object) + " " + verb + " in " + runCount }];
}

function detailOf({ summary, source, category, toolName }: IssueGroup): TitlePart[] {
  if (!summary) return [{ text: source === "queue" ? "Runs waited because every slot was busy" : capitalize(category.replaceAll("_", " ")) }];
  if (!toolName) return [{ text: summary }];
  const parts: TitlePart[] = [];
  summary.split(toolName).forEach((text, i) => {
    if (i) parts.push(code(toolName));
    if (text) parts.push({ text });
  });
  return parts;
}

function shortNameOf({ source, layer, toolName, category }: IssueGroup, kind: IssueKind): TitlePart[] {
  if (source === "queue") return [{ text: "runs waiting for a slot" }];
  if (layer === "tool" && toolName) return [code(toolName), { text: category === "timeout" ? " timeouts" : " errors" }];
  if (layer === "model" && category === "context_length") return [{ text: "context limit errors" }];
  if (layer === "model" && category === "provider_error") return [{ text: "model provider errors" }];
  return [{ text: kind.toLowerCase() + "s" }];
}

const compare: Record<IssueSort, (a: IssueView, b: IssueView) => number> = {
  Recommended: (a, b) => b.score - a.score || b.runs - a.runs || b.lastSeen - a.lastSeen,
  "Most people": (a, b) => b.people - a.people || b.runs - a.runs,
  "Most runs": (a, b) => b.runs - a.runs || b.people - a.people,
  Newest: (a, b) => b.firstSeen - a.firstSeen,
  "Last seen": (a, b) => b.lastSeen - a.lastSeen,
};

export function sortIssues(list: IssueView[], sort: IssueSort): IssueView[] {
  return list.toSorted(compare[sort]);
}

export function buildIssueList(
  { groups, truncated, freshnessLagMs }: IssueGroups,
  { rangeDays, bucketDays, now, pickedDay }: { rangeDays: string[]; bucketDays: string[]; now: number; pickedDay?: string },
): IssueList {
  const issues: IssueView[] = [], oneOffs: IssueView[] = [];
  const picked = pickedDay === undefined ? undefined : bucketDays.indexOf(pickedDay);
  for (const group of groups) {
    const runsShown = picked === undefined ? group.runs : group.daily[picked] ?? 0;
    if (picked !== undefined && !runsShown) continue;

    const layer = Object.hasOwn(layers, group.layer) ? layers[group.layer] : layers.harness;
    const kind = group.source === "queue" ? "Queued" : layer.kind;
    const verb = Object.hasOwn(layer.verbs, group.category) ? layer.verbs[group.category] : layer.fallback;
    const title = titleOf(group, verb);
    const status = statusOf(group, now);
    const view: IssueView = {
      ...group, kind, status, runsShown, score: group.people * weight[status],
      silent: group.source === "errors" && group.failedRuns === 0 && group.finishedRuns > 0,
      title, titleText: title.map(part => part.text).join(""), detail: detailOf(group), shortName: shortNameOf(group, kind),
    };
    if (group.runs >= 2 || (group.runs === 0 && group.errors >= 2)) issues.push(view);
    else oneOffs.push(view);
  }
  return {
    issues: sortIssues(issues, "Recommended"), oneOffs: sortIssues(oneOffs, "Newest"),
    rangeDays, bucketDays, truncated, freshnessLagMs,
  };
}
