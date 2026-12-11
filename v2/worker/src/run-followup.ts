/**
 * Run follow-up signals: "the customer's next action is the label". When an agent admits run N+1 (or a backfill walks
 * its history), each earlier finished run is classified from what happened after it:
 *
 * - `reask`: the next prompt asks the same thing again (word-set Jaccard similarity at or over `REASK_SIMILARITY`,
 *   within `REASK_WINDOW_MS`, both prompts at least `REASK_MIN_TOKENS` words). Identical prompts of automated runs
 *   (schedules, HTTP webhooks, a prompt that recurs `AUTOMATED_REPEATS` times) are never a reask.
 * - `correction`: the next prompt opens with a correction ("no", "still", "that's wrong", "try again", ...).
 * - `steered`: a `whileRunning: "steer"` message was sent into the run while it ran.
 * - `cancelled`: the run ended cancelled.
 * - `config_edit`: the agent's config was edited within `EDIT_WINDOW_MS` of the run's end (before the next run).
 * - `deleted`: the agent was deleted within `EDIT_WINDOW_MS` of the run's end, with no run after it.
 * - `terminal`: no follow-up within `TERMINAL_AFTER_MS`.
 *
 * Classes: `regretted` (cancelled, steered, correction, reask or config edit), `abandoned` (deleted, or terminal), else
 * `accepted` (a next run came, with no regret signal).
 *
 * Pure: no storage, no analytics. Prompts go in and only numbers and booleans come out; the caller (AgentDO,
 * `agent/followup.ts`) keeps every prompt inside the Durable Object. Off unless the tenant is in
 * `RUN_FOLLOWUP_TENANT_IDS` (default empty), because processing customers' prompts is not approved beyond it.
 */

const REASK_SIMILARITY = 0.6;
const REASK_MIN_TOKENS = 3;
const REASK_WINDOW_MS = 24 * 3_600_000;
const EDIT_WINDOW_MS = 30 * 60_000;
export const TERMINAL_AFTER_MS = 7 * 24 * 3_600_000;
/** A prompt seen this many times in an agent's runs is treated as automated (a script, a schedule since removed). */
export const AUTOMATED_REPEATS = 3;
/** Characters of a prompt the classifier reads; the rest does not change a word-set comparison much. */
export const PROMPT_CHARS = 4_000;

export type FollowupClass = "accepted" | "regretted" | "abandoned";

export interface FollowupRun {
  id: string;
  /** completed, failed, cancelled; anything else is not finished. */
  status: string;
  prompt: string;
  startedAt: number;
  endedAt: number | null;
  /** Started by a schedule, an HTTP webhook, or a prompt that recurs (`isAutomatedPrompt`). */
  automated: boolean;
  /** A steer message went into this run. */
  steered: boolean;
}

export interface FollowupContext {
  now: number;
  /** Times the agent's config was edited by its owner, any order. */
  configEdits: number[];
  /** When the agent's deletion began; null while it exists. */
  deletedAt: number | null;
}

/** One run's signals: counts and booleans only. */
export interface RunFollowup {
  runId: string;
  runStatus: "completed" | "failed" | "cancelled";
  class: FollowupClass;
  /** ms from the run's end to the next run's start; null without a next run. Negative: queued while it ran. */
  gapMs: number | null;
  /** Word-set Jaccard similarity to the next prompt; null without a next run or with too few words. */
  similarity: number | null;
  reask: boolean;
  correction: boolean;
  steered: boolean;
  cancelled: boolean;
  configEdit: boolean;
  deleted: boolean;
  terminal: boolean;
  automated: boolean;
}

const FINISHED = new Set(["completed", "failed", "cancelled"]);

/** Lowercased words (letters and digits, any script), at least two characters, of the prompt's first characters. */
export function promptTokens(prompt: string): Set<string> {
  const out = new Set<string>();
  for (const m of prompt.slice(0, PROMPT_CHARS).toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (m[0].length >= 2) out.add(m[0]);
  }
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) if (large.has(token)) shared++;
  return shared / (a.size + b.size - shared);
}

/** Whitespace-collapsed, lowercased: what "identical prompt" compares. */
export function normalizePrompt(prompt: string): string {
  return prompt.slice(0, PROMPT_CHARS).trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Openings that tell the agent it got something wrong. Matched at the start of the prompt, as whole words, after
 * leading punctuation and quotes. "no problem", "no worries" and "no rush" are not corrections.
 */
const CORRECTION_OPENINGS: RegExp[] = [
  /^no(?:pe)?\b(?!\s+(?:problem|worries|rush|need)\b)/,
  /^still\b/,
  /^(?:that|this|it)(?:'s|’s| is|s)? (?:wrong|incorrect|not (?:right|correct|what|it|working))\b/,
  /^(?:wrong|incorrect)\b/,
  /^try again\b/,
  /^(?:you|u) (?:forgot|missed|didn'?t|did not|ignored|skipped)\b/,
  /^(?:it|that|this)? ?(?:does ?n[o']?t|did ?n[o']?t|is ?n[o']?t|does not|did not|is not) work/,
  /^not what i\b/,
  /^(?:same|another) (?:error|issue|problem)\b/,
  /^(?:again|retry|redo)\b/,
  /^(?:it|that|this)(?:'s|’s| is)? (?:still )?broken\b/,
  /^(?:fix it|please fix)\b/,
  /^(?:why did you|why didn'?t you)\b/,
];

export function isCorrection(prompt: string): boolean {
  const head = prompt.slice(0, 200).toLowerCase().replace(/^[\s"'`“”‘’>*_#\-.,!?:;()[\]]+/u, "").replace(/\s+/g, " ");
  return CORRECTION_OPENINGS.some((re) => re.test(head));
}

/**
 * Classifies `runs` (primary runs of one agent, oldest first). `complete` says the list runs to the agent's newest
 * run; when false the last entry only serves as the run after its predecessor. Stops at the first run that cannot be
 * decided yet (still open, or no follow-up and inside the terminal window). Open runs older than the terminal window
 * are passed over without a result. `consumed`: how many leading runs are settled (classified or passed over).
 */
export function classifyRunFollowups(
  runs: FollowupRun[],
  ctx: FollowupContext,
  complete: boolean,
): { results: RunFollowup[]; consumed: number } {
  const results: RunFollowup[] = [];
  const last = complete ? runs.length : runs.length - 1;
  let consumed = 0;
  let cachedIndex = -1;
  let cachedTokens: Set<string> | null = null;
  const tokensAt = (index: number): Set<string> => {
    if (index === cachedIndex && cachedTokens) return cachedTokens;
    const tokens = promptTokens(runs[index]!.prompt);
    cachedIndex = index;
    cachedTokens = tokens;
    return tokens;
  };
  for (let i = 0; i < last; i++) {
    const run = runs[i]!;
    const next = runs[i + 1] ?? null;
    if (!FINISHED.has(run.status) || run.endedAt === null) {
      if (ctx.now - run.startedAt > TERMINAL_AFTER_MS) { consumed++; continue; }
      break;
    }
    const result = classifyOne(run, next, ctx, i, tokensAt);
    if (!result) break;
    results.push(result);
    consumed++;
  }
  return { results, consumed };
}

function classifyOne(
  run: FollowupRun,
  next: FollowupRun | null,
  ctx: FollowupContext,
  index: number,
  tokensAt: (index: number) => Set<string>,
): RunFollowup | null {
  const ended = run.endedAt!;
  const gapMs = next ? next.startedAt - ended : null;
  const followed = gapMs !== null && gapMs <= TERMINAL_AFTER_MS;
  const editLimit = Math.min(ended + EDIT_WINDOW_MS, next ? next.startedAt : Infinity);
  const configEdit = ctx.configEdits.some((at) => at > ended && at <= editLimit);
  const deleted = !next && ctx.deletedAt !== null && ctx.deletedAt >= ended && ctx.deletedAt - ended <= EDIT_WINDOW_MS;
  // Undecided: nothing after it yet, the agent exists, and the window is still open.
  if (!next && ctx.deletedAt === null && ctx.now - ended <= TERMINAL_AFTER_MS) return null;
  const terminal = !followed && !deleted;

  let similarity: number | null = null;
  let reask = false;
  let correction = false;
  const automated = run.automated || (next?.automated ?? false);
  if (next && followed) {
    const a = tokensAt(index);
    const b = tokensAt(index + 1);
    if (a.size >= REASK_MIN_TOKENS && b.size >= REASK_MIN_TOKENS) similarity = Number(jaccard(a, b).toFixed(4));
    reask =
      similarity !== null &&
      similarity >= REASK_SIMILARITY &&
      gapMs! <= REASK_WINDOW_MS &&
      !(automated && normalizePrompt(run.prompt) === normalizePrompt(next.prompt));
    correction = !next.automated && isCorrection(next.prompt);
  }
  const cancelled = run.status === "cancelled";
  const regretted = cancelled || run.steered || correction || reask || configEdit;
  return {
    runId: run.id,
    runStatus: run.status as RunFollowup["runStatus"],
    class: regretted ? "regretted" : deleted || terminal ? "abandoned" : "accepted",
    gapMs,
    similarity,
    reask,
    correction,
    steered: run.steered,
    cancelled,
    configEdit,
    deleted,
    terminal,
    automated,
  };
}

/** A follow-up other than silence: a next run, a steer, a cancel, an edit or a delete. */
function hasFollowupSignal(f: RunFollowup): boolean {
  return !f.terminal || f.steered || f.cancelled || f.configEdit;
}

/** `RUN_FOLLOWUP_TENANT_IDS`: comma-separated tenant ids; empty (the default) turns the signals off for everyone. */
export function runFollowupAllowlist(env: { RUN_FOLLOWUP_TENANT_IDS?: string }): Set<string> {
  if (!env.RUN_FOLLOWUP_TENANT_IDS) return new Set();
  return new Set(env.RUN_FOLLOWUP_TENANT_IDS.split(",").map((id) => id.trim()).filter(Boolean));
}

export function runFollowupEnabled(env: { RUN_FOLLOWUP_TENANT_IDS?: string }, tenantId: string | undefined | null): boolean {
  const raw = env.RUN_FOLLOWUP_TENANT_IDS;
  if (!tenantId || !raw || !raw.includes(tenantId)) return false;
  return runFollowupAllowlist(env).has(tenantId);
}

/** Aggregate counts over classified runs, for the backfill answer and customer health. */
export interface FollowupTally {
  runs: number;
  completed: number;
  /** Completed runs with a follow-up signal (not terminal silence). */
  completedWithSignal: number;
  byClass: Record<FollowupClass, number>;
  completedByClass: Record<FollowupClass, number>;
  signals: { reask: number; correction: number; steered: number; cancelled: number; configEdit: number; deleted: number; terminal: number };
}

export function emptyTally(): FollowupTally {
  return {
    runs: 0, completed: 0, completedWithSignal: 0,
    byClass: { accepted: 0, regretted: 0, abandoned: 0 },
    completedByClass: { accepted: 0, regretted: 0, abandoned: 0 },
    signals: { reask: 0, correction: 0, steered: 0, cancelled: 0, configEdit: 0, deleted: 0, terminal: 0 },
  };
}

export function addToTally(tally: FollowupTally, f: RunFollowup): FollowupTally {
  tally.runs++;
  tally.byClass[f.class]++;
  if (f.runStatus === "completed") {
    tally.completed++;
    tally.completedByClass[f.class]++;
    if (hasFollowupSignal(f)) tally.completedWithSignal++;
  }
  for (const key of ["reask", "correction", "steered", "cancelled", "configEdit", "deleted", "terminal"] as const) {
    if (f[key]) tally.signals[key]++;
  }
  return tally;
}

export function mergeTally(into: FollowupTally, from: FollowupTally): FollowupTally {
  into.runs += from.runs;
  into.completed += from.completed;
  into.completedWithSignal += from.completedWithSignal;
  for (const k of ["accepted", "regretted", "abandoned"] as const) {
    into.byClass[k] += from.byClass[k];
    into.completedByClass[k] += from.completedByClass[k];
  }
  for (const k of Object.keys(into.signals) as Array<keyof FollowupTally["signals"]>) into.signals[k] += from.signals[k];
  return into;
}
