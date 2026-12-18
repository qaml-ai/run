import type { IssueGroup, IssueGroups, IssueRef, IssueState } from "./client/types";
import { modelName } from "./ops";
import { formatCount } from "./time-words";

export type IssueStatus = "Escalating" | "New" | "Ongoing" | "Quiet" | "Regressed";
/** The Issues tabs. A regressed issue is open again. */
export type IssueBucket = "open" | "resolved" | "ignored";
/** An issue's latest state change, as `GET /v3/issues` and `PATCH /v3/issues/{id}` return it. */
export type IssueStateRow = { id: string; state: IssueState; actor: string; at: number; version: number };
export type IssueKind = "Tool error" | "Model error" | "Runtime error" | "Delivery error" | "Refused" | "API error" | "Queued";
export type IssueSort = "Recommended" | "Most people" | "Most runs" | "Newest" | "Last seen";
export type TitlePart = { text: string; code?: boolean };
export type IssueView = IssueGroup & {
  kind: IssueKind; silent: boolean; status: IssueStatus;
  /**
   * The one name every page uses for this issue: "61 people hit create_refund timeouts". `title` is the same words with
   * the tool name marked as code.
   */
  title: TitlePart[]; titleText: string; detail: TitlePart[]; shortName: TitlePart[];
  runsShown: number; score: number;
  /** Which Issues tab it's in. Open when the API keeps no state for it (the queue issue, or no v3). */
  bucket: IssueBucket;
  /** The v3 issue and its latest state change. Undefined when the API keeps no state for it. */
  change?: IssueStateRow;
};
export type IssueList = {
  issues: IssueView[]; oneOffs: IssueView[]; bucketDays: string[]; rangeDays: string[];
  truncated: boolean; freshnessLagMs: number | null;
  /**
   * Why there are no issue states: "failed" when they couldn't load, "unsupported" before v3. Every issue then shows as
   * open and can't be resolved from here.
   */
  stateless?: "failed" | "unsupported";
};

export const SORTS: Record<IssueSort, string> = {
  Recommended: "issues that came back or are growing first, then people affected, weighted by how fast each is growing.",
  "Most people": "the most people affected first.",
  "Most runs": "the most affected runs first.",
  Newest: "first seen most recently.",
  "Last seen": "happened most recently.",
};

/** Each status word explained on hover, leading with the word as mock F does. */
export const STATUS_TIPS: Record<IssueStatus | "Resolved" | "Ignored", string> = {
  Escalating: "Escalating: more runs a day in the last 3 days than in the 4 days before.",
  Regressed: "Regressed: it was marked resolved, then happened again, so it reopened.",
  New: "New: first seen in the last 7 days.",
  Ongoing: "Ongoing: seen in the last 3 days, at a steady or falling rate.",
  Quiet: "Quiet: not seen in the last 3 days.",
  Resolved: "Resolved: marked fixed. If it happens again, it reopens as Regressed.",
  Ignored: "Ignored: it stays out of Open and the Issues count, even if it happens again.",
};

/** What the status column says: the API's state for resolved and ignored issues, the issue's activity otherwise. */
export const shownStatus = (issue: IssueView): IssueStatus | "Resolved" | "Ignored" =>
  issue.bucket === "resolved" ? "Resolved" : issue.bucket === "ignored" ? "Ignored" : issue.status;

/** How `GET /v3/issues` names an error group: its key, layer, category and tool. */
export const groupKey = ({ key, layer, category, toolName }: Omit<IssueRef, "source">) =>
  JSON.stringify([key, layer, category, toolName ?? ""]);

export const bucketOf = (state: IssueState | undefined): IssueBucket =>
  state === "resolved" || state === "ignored" ? state : "open";

export const issueRef = ({ key, source, layer, category, toolName }: IssueGroup): IssueRef =>
  ({ key, source, layer, category, toolName });

const weight: Record<IssueStatus, number> = { Escalating: 2, Regressed: 2, New: 1.5, Ongoing: 1, Quiet: 0.25 };
const sum = (values: number[]) => values.reduce((total, n) => total + n, 0);
const hour = 3_600_000;

function statusOf({ daily, firstSeen, lastSeen }: IssueGroup, now: number, state?: IssueState): IssueStatus {
  // A regression outranks the issue's activity: someone thought it was fixed.
  if (state === "regressed") return "Regressed";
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

/**
 * "create_refund timeouts", "claude-sonnet-4-5 errors", "the model's context limit": what the issue's runs hit, tool and
 * model names as code. A model issue names its model when every error in the range came from one.
 */
function nounOf({ layer, category, toolName, model }: IssueGroup, known: (typeof layers)[string]): TitlePart[] {
  if (layer === "tool" && !toolName) return [{ text: "tool errors" }];
  if (layer === "model" && model && (category === "provider_error" || !Object.hasOwn(known.nouns, category))) {
    return [code(modelName(model).name), { text: " errors" }];
  }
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

const gaps = [
  [/overload/i, "overloaded"], [/time[sd]?[- ]?out/i, "timed out"], [/rate[- ]?limit/i, "rate limited"],
  [/unavailable/i, "unavailable"], [/bad gateway/i, "bad gateway"],
  [/output limit|max[_ ]?tokens|cut off|truncat/i, "cut off at its output limit"],
  [/context (?:length|window)|too long/i, "context too long"],
  [/content (?:filter|policy)|safety|refus/i, "blocked by a filter"],
  [/quota|insufficient (?:credit|funds)|billing/i, "out of quota"],
] as const;

/** A fallback clause is used only whole, and short enough to sit in a title's brackets. */
const WHOLE_CLAUSE = 32;

/**
 * What tells two errors of one model apart, in a few words: "529 overloaded", "500", "cut off at its output limit". It
 * is a status code, a known cause, or the summary's first clause when that is short enough to read whole. Otherwise it
 * is empty, and the title falls back to the issue's key and then to a number: never a clause cut off mid-sentence.
 */
export function shortErrorOf(summary: string): string {
  const status = summary.match(/\b([45]\d\d)\b/)?.[1];
  const word = gaps.find(([pattern]) => pattern.test(summary))?.[1];
  if (status || word) return [status, word].filter(Boolean).join(" ");
  const clause = summary.trim().split(/[.:;\n]/)[0].trim();
  // A clause that only opens a longer thought ("The triage model, claude-haiku-4-5, …") doesn't name the error.
  return clause.length <= WHOLE_CLAUSE && !/[,(—–-]$|^\W|,/.test(clause) ? clause : "";
}

/**
 * The words that keep a model issue's name its own: " (529 overloaded)" when an earlier issue already has this name, "" when it
 * is the first. `taken` holds the names handed out so far in this list.
 */
function tellApart(noun: TitlePart[], { summary, key }: IssueGroup, taken: Set<string>): TitlePart[] {
  const name = noun.map(part => part.text).join("");
  if (!taken.has(name)) {
    taken.add(name);
    return [];
  }
  for (const detail of [shortErrorOf(summary), key]) {
    if (!detail) continue;
    const text = ` (${detail})`;
    if (!taken.has(name + text)) {
      taken.add(name + text);
      return [{ text }];
    }
  }
  let n = 2;
  while (taken.has(`${name} (${n})`)) n++;
  taken.add(`${name} (${n})`);
  return [{ text: ` (${n})` }];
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

/** A regression is a fix that didn't hold and an escalation is growing: Recommended puts both ahead of the rest. */
const urgent = (issue: IssueView) => (issue.status === "Regressed" || issue.status === "Escalating" ? 1 : 0);

const compare: Record<IssueSort, (a: IssueView, b: IssueView) => number> = {
  Recommended: (a, b) => urgent(b) - urgent(a) || b.score - a.score || b.runs - a.runs || b.lastSeen - a.lastSeen,
  "Most people": (a, b) => b.people - a.people || b.runs - a.runs,
  "Most runs": (a, b) => b.runs - a.runs || b.people - a.people,
  Newest: (a, b) => b.firstSeen - a.firstSeen,
  "Last seen": (a, b) => b.lastSeen - a.lastSeen,
};

export function sortIssues(list: IssueView[], sort: IssueSort): IssueView[] {
  return list.toSorted(compare[sort]);
}

/**
 * `states` maps `groupKey` to each issue's latest state change; undefined when they couldn't load. The queue issue never
 * has one: the API keeps state only for error groups.
 */
export function buildIssueList(
  { groups, truncated, freshnessLagMs }: IssueGroups,
  { rangeDays, bucketDays, now, pickedDay }: { rangeDays: string[]; bucketDays: string[]; now: number; pickedDay?: string },
  states?: ReadonlyMap<string, IssueStateRow>,
): IssueList {
  const issues: IssueView[] = [], oneOffs: IssueView[] = [];
  const picked = pickedDay === undefined ? undefined : bucketDays.indexOf(pickedDay);
  // Names are handed out over the whole range, in the API's order, so picking a day never renames an issue.
  const taken = new Set<string>();
  for (const group of groups) {
    const layer = Object.hasOwn(layers, group.layer) ? layers[group.layer] : layers.harness;
    const bare = nounOf(group, layer);
    const apart = group.layer === "model" && group.source === "errors" ? tellApart(bare, group, taken) : [];
    const noun = joined([...bare, ...apart]);

    const runsShown = picked === undefined ? group.runs : group.daily[picked] ?? 0;
    if (picked !== undefined && !runsShown) continue;

    const kind = group.source === "queue" ? "Queued" : layer.kind;
    const title = titleOf(group, noun);
    const change = group.source === "errors" ? states?.get(groupKey(group)) : undefined;
    const status = statusOf(group, now, change?.state);
    const view: IssueView = {
      ...group, kind, status, runsShown, score: group.people * weight[status], bucket: bucketOf(change?.state), change,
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
