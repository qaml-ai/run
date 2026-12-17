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

/** What people hit, by layer and then category. `{tool}` marks where the tool name goes. */
const layers: Record<string, { kind: IssueKind; fallback: string; nouns: Record<string, string> }> = {
  tool: {
    kind: "Tool error", fallback: "{tool} errors",
    nouns: {
      timeout: "{tool} timeouts", tool_execution: "{tool} errors", tool_denied: "{tool} denials",
      validation: "invalid {tool} calls", not_found: "{tool} not-found errors", auth: "{tool} access errors",
      rate_limit: "{tool} rate limits", upstream_unavailable: "{tool} outages", mcp_error: "{tool} MCP errors",
      browser_error: "{tool} browser errors", sandbox_or_vm: "{tool} sandbox errors", conflict: "{tool} conflicts",
    },
  },
  model: {
    kind: "Model error", fallback: "model errors",
    nouns: {
      context_length: "the model's context limit", provider_error: "model provider errors", rate_limit: "model rate limits",
      model_unavailable: "an unavailable model", content_filter: "the model's content filter",
      output_limit: "the model's output limit", runaway_output: "runaway model output",
      reasoning_required: "a model that can't reason", timeout: "model timeouts", auth: "model provider sign-in errors",
      quota_or_budget: "model credit limits",
    },
  },
  harness: {
    kind: "Runtime error", fallback: "runtime errors",
    nouns: {
      output_limit: "the run's output limit", crash_or_recovery: "runtime restarts", sandbox_or_vm: "sandbox errors",
      timeout: "run timeouts", cancelled: "cancellations", runaway_output: "runaway output",
    },
  },
  delivery: { kind: "Delivery error", fallback: "reply delivery failures", nouns: {} },
  admission: {
    kind: "Refused", fallback: "refusals",
    nouns: {
      concurrency_limit: "refusals at your limit", rate_limit: "rate limits", quota_or_budget: "your spend limit",
      admission_queue: "a full queue",
    },
  },
  api: {
    kind: "API error", fallback: "API errors",
    nouns: {
      validation: "invalid requests", auth: "credential errors", rate_limit: "API rate limits", not_found: "not-found errors",
    },
  },
};

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const code = (text: string) => ({ text, code: true });

/** Words with adjacent plain parts joined, so a title reads as one run of text around its code. */
function joined(parts: TitlePart[]): TitlePart[] {
  const out: TitlePart[] = [];
  for (const part of parts) {
    if (!part.text) continue;
    const last = out[out.length - 1];
    if (last && !last.code && !part.code) out[out.length - 1] = { text: last.text + part.text };
    else out.push(part);
  }
  return out;
}

/** "create_refund timeouts", "the model's context limit": what the issue's runs hit, tool names as code. */
function nounOf({ layer, category, toolName }: IssueGroup, known: (typeof layers)[string]): TitlePart[] {
  if (layer === "tool" && !toolName) return [{ text: "tool errors" }];
  const words = Object.hasOwn(known.nouns, category) ? known.nouns[category] : known.fallback;
  return joined(words.split("{tool}").flatMap((text, i) => [...(i ? [code(toolName)] : []), { text }]));
}

/** "61 people hit create_refund timeouts", "3 runs hit model provider errors", "74 people waited for a free slot". */
function titleOf({ source, people, runs, errors }: IssueGroup, noun: TitlePart[]): TitlePart[] {
  const n = people || runs || errors;
  const count = formatCount(n);
  const subject = people ? count + (n === 1 ? " person" : " people") : count + (n === 1 ? " run" : " runs");
  if (source === "queue") return [{ text: subject + " waited for a free slot" }];
  return joined([{ text: subject + " hit " }, ...noun]);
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

/** Worth a look's "mostly …": the title's noun without a leading article or "your". */
function shortNameOf({ source }: IssueGroup, noun: TitlePart[]): TitlePart[] {
  if (source === "queue") return [{ text: "runs waiting for a slot" }];
  const [first, ...rest] = noun;
  return first.code ? noun : joined([{ text: first.text.replace(/^(?:the|your|an?) /, "") }, ...rest]);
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
    const noun = nounOf(group, layer);
    const title = titleOf(group, noun);
    const status = statusOf(group, now);
    const view: IssueView = {
      ...group, kind, status, runsShown, score: group.people * weight[status],
      silent: group.source === "errors" && group.failedRuns === 0 && group.finishedRuns > 0,
      title, titleText: title.map(part => part.text).join(""), detail: detailOf(group), shortName: shortNameOf(group, noun),
    };
    if (group.runs >= 2 || (group.runs === 0 && group.errors >= 2)) issues.push(view);
    else oneOffs.push(view);
  }
  return {
    issues: sortIssues(issues, "Recommended"), oneOffs: sortIssues(oneOffs, "Newest"),
    rangeDays, bucketDays, truncated, freshnessLagMs,
  };
}
