import type { ApiError } from "@/lib/client/request";
import type { UsualRange } from "@/lib/usual-range";

/**
 * What the Usage and Spend tabs read. Every figure on both tabs comes from one cohort: runs by the time they ended,
 * on the person's local calendar days, read from the analytics warehouse. So a tab's charts, totals and breakdowns
 * add up to each other exactly. The run index (`summarizeRuns`) stands in only for the headline totals while the
 * warehouse isn't answering.
 */

/** One read. `unavailable` is the warehouse's 503: an ordinary state, never an error. */
export type Read<T> = {
  data?: T;
  loading: boolean;
  unavailable: boolean;
  error?: ApiError;
  reload: () => void;
};

/** One local calendar day on a chart, oldest first. */
export type ChartDay = {
  /** Local `YYYY-MM-DD`. */
  day: string;
  /** Inside the selected range, so it can be picked. Last period's days and Today's context days can't. */
  inRange: boolean;
  isToday: boolean;
  runs: number;
  failedRuns: number;
  spend: number;
  failedSpend: number;
};

export type Daily = {
  days: ChartDay[];
  /** From the 28 days before the range, for the filtered agent. Undefined with fewer than 14 days of data. */
  usual: { runs?: UsualRange; spend?: UsualRange };
  /** Epoch ms of the warehouse's first record, when it starts after the chart's first day. */
  dataStartsAt?: number;
  /** Set when the range reaches now and the newest record is more than 10 minutes old. */
  lagMs?: number;
};

export type Totals = {
  runs: number;
  sessions: number;
  people: number;
  failedRuns: number;
  spend: number;
  /** Null in the run-index fallback, which can't split spend by status. */
  failedSpend: number | null;
  /** Sum of run durations, the denominator of a tool's share of run time. Null in the fallback. */
  durationMs: number | null;
};

export type PeriodTotals = {
  current: Totals;
  previous: Totals;
  source: "warehouse" | "runIndex";
  /** False when the previous period is incomplete (the warehouse starts inside it, or the fallback was cut short). */
  comparable: boolean;
  /** Run-index fallback only: the summary stopped at 20,000 runs and counted from this time on. */
  countedSince?: number;
};

/**
 * Agents view on Usage. `agent` is "" for runs from sessions that weren't made from an agent, and `UNTITLED` for the one
 * row all untitled agents share.
 */
export type AgentRow = {
  agent: string;
  runs: number;
  previousRuns: number;
  people: number;
  failedRuns: number;
  spend: number;
  /** Nearest-rank percentiles of run duration, exact to the precision they're shown at. */
  p50Ms: number | null;
  p95Ms: number | null;
};
export type AgentRows = { rows: AgentRow[]; total: AgentRow };

export type PeopleSort = "runs" | "spend" | "lastSeen";
export type PersonRow = {
  /** The person id as runs carry it (an email, a channel handle or an id). */
  id: string;
  runs: number;
  spend: number;
  goalHits: number;
  /** Last run in the range, epoch ms. */
  lastSeen: number;
  /** First seen on the account, epoch ms, when the people index knows them. */
  firstSeen: number | null;
  /** Their agent when they used one; with more, the first by name and the count. */
  agent: string | null;
  agentCount: number;
};
export type People = {
  rows: PersonRow[];
  /** More people in the range than rows. */
  more: boolean;
  /** People first seen on the account inside the range (for this agent filter). Undefined when unknown. */
  newPeople?: number;
};

export type ToolRow = {
  tool: string;
  calls: number;
  failed: number;
  spend: number;
  p50Ms: number | null;
  p95Ms: number | null;
  /** This tool's summed call time over the runs' summed duration. Overlapping calls can push the sum past 100%. */
  shareOfRunTime: number | null;
};
export type ToolDay = { day: string; inRange: boolean; isToday: boolean; calls: number; failed: number };
export type Tools = {
  days: ToolDay[];
  current: { calls: number; failed: number; spend: number };
  previous: { calls: number; failed: number; spend: number };
  rows: ToolRow[];
};

/** Spend › Where it went. Every view's rows add up to `total.spend` (and `total.previous`) exactly. */
export type BreakdownBy = "model" | "agent" | "person" | "tool";
export type BreakdownRow = {
  key: string;
  kind:
    | "model" | "agent" | "person" | "tool"
    /** Model view: everything that isn't a model call (tool fees and running time). */
    | "notModelCalls"
    /** Tool view: what every model call charged. */
    | "modelCalls"
    /** Tool view: everything not tied to a model or tool call, mostly running time. */
    | "runningTime"
    /** Agent view: runs from sessions not made from an agent. */
    | "noAgent"
    /** Agent view: the agents v3 makes for sessions started without one, folded into a single row. */
    | "untitledAgents"
    /** Person view: everyone not shown above. */
    | "everyoneElse"
    /** Person view: runs with no person on them. */
    | "noPerson";
  /** The model id (short form), agent slug, person id or tool name. Empty for the group kinds. */
  name: string;
  spend: number;
  /** Null when there's nothing to compare: the row first appears in this period. */
  previous: number | null;
  runs?: number;
  calls?: number;
  people?: number;
  /** Agents behind the row (person and no-person rows): the first by name and how many. */
  agents?: { first: string; count: number };
  /** Calls in the row priced from token counts rather than billed. */
  estimatedCalls?: number;
};
export type Breakdown = {
  by: BreakdownBy;
  rows: BreakdownRow[];
  total: { spend: number; previous: number };
  /** Person view: per-person spend in the range, people only. */
  typical?: { medianUnder: number; topFivePercentOver: number };
  /** Person view: more people beyond the rows shown. */
  more?: boolean;
};

/** Spend on failed runs, each run counted once under the cause of its last recorded error. */
export type FailureCause = {
  key: string;
  layer: string;
  category: string;
  tool: string;
  failedRuns: number;
  people: number;
  spend: number;
};
export type FailedSpend = {
  causes: FailureCause[];
  /** Failed runs whose cause happened only once in the range, or wasn't recorded. */
  other: { failedRuns: number; spend: number };
  total: { failedRuns: number; spend: number };
};

/** Pricing notes for the footnote, counted over model and tool calls in the range. */
export type CostNotes = { estimatedCalls: number; pendingCalls: number };

/** The Spend tab's cap card: account-wide, from billing only, so it works while the warehouse is down. */
export type CapView = {
  monthSpendUsd: number;
  /** Null when no monthly cap is set. */
  monthlyCapUsd: number | null;
  balanceUsd: number;
  /** Free credit for the starter model. It's what's left to spend while balanceUsd is 0. */
  starterCreditUsd: number;
  autoTopUp: { thresholdUsd: number; amountUsd: number } | null;
  /** Average daily spend over the last full UTC days in the ledger, up to 7. Null with fewer than 3. */
  pace: { perDayUsd: number; days: number; firstDay: string; lastDay: string } | null;
  creditDays: number | null;
  /** monthSpendUsd + pace over what's left of this UTC month. Null without a pace. */
  projectedUsd: number | null;
  /** Start of next UTC month, epoch ms. */
  monthEndsAt: number;
};
