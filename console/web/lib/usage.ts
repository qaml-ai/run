import * as Schema from "effect/Schema";
import type { UsageByAgentResponse, UsageDay, UsageResponse } from "@/lib/api";
import { formatUsd } from "@/lib/format";

const { Array: List, Boolean, NullOr, Number: Numeric, String: Text, Struct } = Schema;

export const UsageDaySchema = Struct({
  day: Text, model: Text, kind: Text, cost: Numeric, platformCost: Numeric, responses: Numeric, input: Numeric, output: Numeric,
});

export const UsageResponseSchema = Struct({ days: List(UsageDaySchema) });

export const UsageTotalsSchema = Struct({
  cost: Numeric, responses: Numeric, input: Numeric, output: Numeric, vmMs: Numeric, agentMs: Numeric,
});

export const AgentUsageSchema = Struct({
  ...UsageTotalsSchema.fields,
  agentId: Text,
  /** Null for an agent that was deleted. */
  agentKey: NullOr(Text),
  deleted: Boolean,
  models: List(Struct({ ...UsageTotalsSchema.fields, model: Text, kind: Text })),
});

export const UsageByAgentResponseSchema = Struct({
  ...UsageResponseSchema.fields,
  /** The agents that spent most, up to `limit`. */
  agents: List(AgentUsageSchema),
  /** Every agent past `limit`, summed; null when there are none. */
  otherAgents: NullOr(Struct({ ...UsageTotalsSchema.fields, count: Numeric })),
  /** Spend with no agent: one-off runs, decisions, images, calls without an agent, and anything before the split. */
  unattributed: UsageTotalsSchema,
  /** The UTC day spend started being split by agent (`YYYY-MM-DD`). */
  attributedSince: NullOr(Text),
});

/** A UTC day (YYYY-MM-DD), `back` days before `now`'s: usage is kept by UTC day. */
export const utcDay = (now: number, back = 0) => new Date(now - back * 86_400_000).toISOString().slice(0, 10);

/** The first UTC day of a range of `days` days ending on `today`. */
export const rangeStart = (today: string, days: number) => utcDay(Date.parse(`${today}T00:00:00Z`), days - 1);

/** The type of spend recorded by a usage line. */
export type UsageLineKind = "model" | "sandbox" | "image" | "other";

/** Model calls, tokens, and spend across all usage kinds. */
export interface UsageTotals {
  calls: number;
  input: number;
  output: number;
  cost: number;
}

/** One line of spend for a model, running time (`kind: "sandbox"`), image rendering, or another usage kind. */
export interface UsageLine {
  key: string;
  label: string;
  kind: UsageLineKind;
  responses: number;
  input: number;
  output: number;
  cost: number;
}

/** Totals and spend lines for a UTC day. */
export interface UsageDayTotals extends UsageTotals {
  day: string;
  lines: UsageLine[];
}

/** Usage for a UTC range and spend for the preceding range. */
export interface UsageSummary {
  range: number;
  today: string;
  days: string[];
  totals: UsageTotals;
  prior: number;
  /** Model calls in the `range` days before, counted as `totals.calls` is. */
  priorCalls: number;
  /** Spend per line key in the `range` days before, so each line can say how it moved. */
  priorByLine: Record<string, number>;
  callsToday: number;
  daily: UsageDayTotals[];
  lines: UsageLine[];
  rows: UsageDay[];
}

const zeroTotals = (): UsageTotals => ({ calls: 0, input: 0, output: 0, cost: 0 });

function addTotals(totals: UsageTotals, row: UsageDay, calls: number) {
  totals.calls += calls;
  totals.input += row.input;
  totals.output += row.output;
  totals.cost += row.cost;
}

type LineIdentity = Pick<UsageLine, "key" | "label" | "kind">;

function identifyLine({ kind, model }: UsageDay): LineIdentity {
  switch (kind ?? "") {
    case "":
    case "turn":
      return { key: `model:${model}`, label: model, kind: "model" };
    case "vm":
      return { key: "sandbox", label: "Running time", kind: "sandbox" };
    case "image":
      return { key: "image", label: "Image rendering", kind: "image" };
    default:
      return { key: `${kind}:${model}`, label: `${model} (${kind})`, kind: "other" };
  }
}

function addLine(lines: Map<string, UsageLine>, identity: LineIdentity, row: UsageDay) {
  const line = lines.get(identity.key) ?? { ...identity, responses: 0, input: 0, output: 0, cost: 0 };
  line.responses += row.responses;
  line.input += row.input;
  line.output += row.output;
  line.cost += row.cost;
  lines.set(line.key, line);
}

/**
 * Biggest spend first. Running time (agents at work, billed by the hour) is not a model, so it always comes last,
 * where model lists set it apart.
 */
function sortedLines(lines: Map<string, UsageLine>): UsageLine[] {
  return [...lines.values()]
    .filter(line => line.cost !== 0 || line.responses !== 0 || line.input !== 0 || line.output !== 0)
    .sort((a, b) =>
      Number(a.kind === "sandbox") - Number(b.kind === "sandbox")
      || b.cost - a.cost || b.responses - a.responses || a.label.localeCompare(b.label));
}

/** Summarizes the last `range` UTC days and the spend in the preceding `range` days. */
export function summarizeUsage(usage: UsageResponse, range: number, now = Date.now()): UsageSummary {
  const first = utcDay(now, range - 1);
  const priorFirst = utcDay(now, 2 * range - 1);
  const today = utcDay(now);
  const days = Array.from({ length: range }, (_, at) => utcDay(now, range - 1 - at));
  const byDay = new Map(days.map(day => [day, { day, ...zeroTotals(), lines: new Map<string, UsageLine>() }]));
  const totals = zeroTotals();
  const lines = new Map<string, UsageLine>();
  const rows: UsageDay[] = [];
  const priorByLine: Record<string, number> = {};
  let prior = 0;
  let priorCalls = 0;
  let callsToday = 0;

  for (const row of usage.days ?? []) {
    if (row.day < first) {
      if (row.day >= priorFirst) {
        prior += row.cost;
        const { key, kind } = identifyLine(row);
        if (kind === "model") priorCalls += row.responses;
        priorByLine[key] = (priorByLine[key] ?? 0) + row.cost;
      }
      continue;
    }

    rows.push(row);
    const identity = identifyLine(row);
    const calls = identity.kind === "model" ? row.responses : 0;
    if (row.day === today) callsToday += calls;
    addTotals(totals, row, calls);
    addLine(lines, identity, row);

    const day = byDay.get(row.day > today ? today : row.day);
    if (day) {
      addTotals(day, row, calls);
      addLine(day.lines, identity, row);
    }
  }

  return {
    range,
    today,
    days,
    totals,
    prior,
    priorCalls,
    priorByLine,
    callsToday,
    daily: [...byDay.values()].map(({ lines, ...day }) => ({ ...day, lines: sortedLines(lines) })),
    lines: sortedLines(lines),
    rows: rows.sort((a, b) => b.day.localeCompare(a.day) || b.cost - a.cost),
  };
}

/** Returns the rounded percentage change for finite values with a positive prior. */
export function percentChange(current: number, prior: number): number | undefined {
  if (prior <= 0 || !Number.isFinite(current) || !Number.isFinite(prior)) return undefined;
  return Math.round(((current - prior) / prior) * 100);
}

function csvCell(value: string | number): string {
  // Names are free-form: one that starts like a formula is kept as text, so a spreadsheet never runs it.
  const cell = typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
  return /[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, "\"\"")}"` : cell;
}

const writeCsv = (rows: ReadonlyArray<ReadonlyArray<string | number>>) =>
  rows.map(row => row.map(csvCell).join(",")).join("\n") + "\n";

/** Exports grouped spend lines or raw daily rows as CSV. */
export function usageCsv(summary: UsageSummary, by: "model" | "day"): string {
  const rows = by === "model"
    ? [
      ["model", "responses", "input", "output", "cost_usd"],
      ...summary.lines.map(line => [line.label, line.responses, line.input, line.output, line.cost.toFixed(6)]),
    ]
    : [
      ["day", "model", "kind", "responses", "input", "output", "cost_usd"],
      ...summary.rows.map(row => [
        row.day, row.model, row.kind ?? "", row.responses, row.input, row.output, row.cost.toFixed(6),
      ]),
    ];
  return writeCsv(rows);
}

/** A `?by=agent` read that carries the split (an account whose data runs older code answers without it). */
export function hasAgentSplit(data: UsageByAgentResponse | undefined): data is UsageByAgentResponse {
  return !!data && Array.isArray(data.agents) && !!data.unattributed;
}

/** By agent as CSV: one line per agent (a model line each), the agents past the list summed, then spend with no agent. */
export function agentUsageCsv(data: UsageByAgentResponse): string {
  const rows: Array<Array<string | number>> = [["agent", "agent_id", "model", "responses", "input", "output", "cost_usd"]];
  for (const agent of data.agents) {
    for (const model of agent.models) {
      rows.push([agent.agentKey ?? "(deleted)", agent.agentId, model.model, model.responses, model.input, model.output, model.cost.toFixed(6)]);
    }
  }
  if (data.otherAgents) {
    const other = data.otherAgents;
    rows.push([`(${other.count} more agents)`, "", "", other.responses, other.input, other.output, other.cost.toFixed(6)]);
  }
  const none = data.unattributed;
  rows.push(["(not tied to an agent)", "", "", none.responses, none.input, none.output, none.cost.toFixed(6)]);
  return writeCsv(rows);
}

/**
 * How spend moved against the period before, in the console's words: "↑ 55% vs prior 30 days". A one-day range shows
 * yesterday's figure instead, since today isn't over and a percentage would mislead.
 */
export function changeWords(spend: number, prior: number, range: number): string {
  if (range === 1) return prior > 0 ? `So far · yesterday ${formatUsd(prior)}` : "So far · no spend yesterday";
  return againstPrior(spend, prior, range, `No spend in the prior ${range} days`);
}

/** How model calls moved against the period before, in the same words. A one-day range says when today's count began. */
export function callsChangeWords(calls: number, prior: number, range: number): string {
  if (range === 1) return "Since 00:00 UTC";
  return againstPrior(calls, prior, range, `No model calls in the prior ${range} days`);
}

/** "↑ 55% vs prior 30 days", "Same as the prior 30 days", or `none` when the days before had nothing to compare. */
function againstPrior(current: number, prior: number, range: number, none: string): string {
  const change = percentChange(current, prior);
  if (change === undefined) return none;
  if (change === 0) return `Same as the prior ${range} days`;
  return `${formatPercentChange(change)} vs prior ${range} days`;
}

const formatPercentChange = (change: number) => `${change > 0 ? "↑" : "↓"} ${Math.abs(change)}%`;

/** What agents spent in the `range` days before this range, where that can be known (see `agentPriorSpend`). */
export interface AgentPrior {
  /** By agent id. An agent missing here has no fair figure to compare with: a dash, never "New". */
  agents: Map<string, number>;
  /** Spend with no agent in the days before, unless the two reads disagree. */
  unattributed?: number;
}

/**
 * Spend in the `range` days before this one, from a read of twice the range (`doubled`): what an agent spent over both,
 * less what it spent in this one. The API only sums agents over a range, so this is the one honest way to get it.
 *
 * Undefined when nothing can be compared fairly: a one-day range (today isn't over), or a split by agent that began on
 * or after the first day before (spend before the split has no agent, so every agent would seem to jump). An agent has
 * no figure when the doubled read doesn't list it (it ranks past the limit over the longer range) or the reads disagree
 * (spend landed between them).
 */
export function agentPriorSpend(
  current: UsageByAgentResponse, doubled: UsageByAgentResponse | undefined, range: number, today: string,
): AgentPrior | undefined {
  const since = current.attributedSince;
  if (range < 2 || !since || !hasAgentSplit(doubled) || since >= rangeStart(today, 2 * range)) return undefined;
  const both = new Map(doubled.agents.map(agent => [agent.agentId, agent.cost]));
  const agents = new Map<string, number>();
  for (const agent of current.agents) {
    const prior = less(both.get(agent.agentId), agent.cost);
    if (prior !== undefined) agents.set(agent.agentId, prior);
  }
  return { agents, unattributed: less(doubled.unattributed.cost, current.unattributed.cost) };
}

/** `total - part` to the ledger's 8 places; undefined without a total, or when the total is the smaller. */
function less(total: number | undefined, part: number): number | undefined {
  if (total === undefined) return undefined;
  const value = Number((total - part).toFixed(8));
  return value < 0 ? undefined : value;
}

/** A line's move against the period before, short enough for a table cell: "↑ 78%", "↓ 12%", "New", or "–". */
export function shortChange(current: number, prior: number | undefined): string {
  const change = percentChange(current, prior ?? 0);
  if (change === undefined) return current > 0 ? "New" : "–";
  return change === 0 ? "±0%" : formatPercentChange(change);
}
