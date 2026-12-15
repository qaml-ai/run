import { GOAL_SLUG_RE } from "../../../shared/observability.ts";
import { apiError } from "./error-codes.ts";

export const MAX_GOALS_PER_TENANT = 50;
export const MAX_GOAL_CONDITIONS = 5;
export const MAX_MATCHER_JSON_BYTES = 2_048;
export const DEFAULT_EVENT_WINDOW_MS = 86_400_000;
export const MIN_EVENT_WINDOW_MS = 60_000;
export const MAX_EVENT_WINDOW_MS = 2_592_000_000;
export const GOAL_SOURCES = ["runtime", "customer", "model", "unknown"] as const;
export { GOAL_SLUG_RE };
export const JSON_PATH_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){0,7}$/;

export type GoalSource = (typeof GOAL_SOURCES)[number];
export type GoalConditionOp = "eq" | "contains" | "exists";
export type GoalCondition = { path: string; op: GoalConditionOp; value?: string | number | boolean | null };
export type ToolCallGoalMatcher = {
  kind: "tool_call"; tool: string; argConditions?: GoalCondition[]; outputConditions?: GoalCondition[];
};
export type RunStatusGoalMatcher = { kind: "run_status"; status: "completed" | "failed" | "cancelled" };
export type RubricOutcomeGoalMatcher = {
  kind: "rubric_outcome"; outcomeId?: string; result?: "satisfied" | "needs_revision" | "max_iterations_reached" | "failed";
};
export type CustomerEventGoalMatcher = {
  kind: "customer_event"; event: string; propertyConditions?: GoalCondition[]; windowMs?: number;
};
export type GoalMatcher = ToolCallGoalMatcher | RunStatusGoalMatcher | RubricOutcomeGoalMatcher | CustomerEventGoalMatcher;
export type GoalDefinition = {
  slug: string; name: string; description: string; agent: string | null; matcher: GoalMatcher;
  source: GoalSource; enabled: boolean; createdAt: number; updatedAt: number;
};
export type RunGoalHit = { goal: string; source: GoalSource; at: number };

export function goalSourceOf(matcher: GoalMatcher): GoalSource {
  return matcher.kind === "customer_event" ? "customer" : matcher.kind === "rubric_outcome" ? "model" : "runtime";
}

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw apiError("invalid_goal", "Invalid goal " + field);
}

export function validateGoalSlug(slug: string): string {
  check(typeof slug === "string" && GOAL_SLUG_RE.test(slug), "slug");
  return slug;
}

export function plainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function fields(value: unknown, keys: string): asserts value is Record<string, unknown> {
  check(plainObject(value), "object");
  const allowed = keys.split(" ");
  for (const key of Object.keys(value)) check(allowed.includes(key), "field " + key);
}

function label(value: unknown, max = 128): value is string {
  return typeof value === "string" && value.length <= max && !!value.trim();
}

function safePath(path: string) {
  return path.length <= 128 && JSON_PATH_RE.test(path) &&
    !path.split(".").some(k => k === "__proto__" || k === "constructor" || k === "prototype");
}

function conditions(list: unknown) {
  if (list === undefined) return;
  check(Array.isArray(list) && list.length <= MAX_GOAL_CONDITIONS, "conditions");
  for (const c of list) {
    fields(c, "path op value");
    const { path, op, value } = c;
    check(typeof path === "string" && safePath(path), "path");
    if (op === "exists") check(value === undefined, "exists value");
    else if (op === "contains") check(typeof value === "string" && value.length && value.length <= 200, "contains value");
    else check(op === "eq" && (value === null || typeof value === "boolean" || Number.isFinite(value) ||
      (typeof value === "string" && value.length <= 200)), "condition");
  }
}

export function validateGoalInput(slug: string, raw: unknown): Omit<GoalDefinition, "createdAt" | "updatedAt"> {
  validateGoalSlug(slug);
  fields(raw, "name description agent enabled matcher");
  const { name = slug, description = "", agent = null, enabled = true, matcher: m } = raw;
  check(label(name, 120), "name");
  check(typeof description === "string" && description.length <= 500, "description");
  check(agent === null || label(agent), "agent");
  check(typeof enabled === "boolean", "enabled");
  check(plainObject(m), "matcher");
  let matcher: GoalMatcher;
  switch (m.kind) {
    case "run_status":
      fields(m, "kind status");
      check(m.status === "completed" || m.status === "failed" || m.status === "cancelled", "status");
      matcher = { kind: m.kind, status: m.status };
      break;
    case "rubric_outcome": {
      fields(m, "kind outcomeId result");
      const { result = "satisfied", outcomeId } = m;
      check(outcomeId === undefined || label(outcomeId), "outcomeId");
      check(result === "satisfied" || result === "needs_revision" || result === "max_iterations_reached" ||
        result === "failed", "result");
      matcher = { kind: m.kind, ...(outcomeId ? { outcomeId } : {}), result };
      break;
    }
    case "tool_call":
      fields(m, "kind tool argConditions outputConditions");
      check(label(m.tool), "tool");
      conditions(m.argConditions);
      conditions(m.outputConditions);
      matcher = m as ToolCallGoalMatcher;
      break;
    case "customer_event":
      fields(m, "kind event propertyConditions windowMs");
      check(label(m.event), "event");
      conditions(m.propertyConditions);
      check(m.windowMs === undefined || (typeof m.windowMs === "number" && Number.isInteger(m.windowMs) &&
        m.windowMs >= MIN_EVENT_WINDOW_MS && m.windowMs <= MAX_EVENT_WINDOW_MS), "windowMs");
      matcher = m as CustomerEventGoalMatcher;
      break;
    default: throw apiError("invalid_goal", "Unknown matcher kind");
  }
  check(new TextEncoder().encode(JSON.stringify(matcher)).length <= MAX_MATCHER_JSON_BYTES, "matcher size");
  return { slug, name, description, agent, enabled, matcher, source: goalSourceOf(matcher) };
}

export function extractJsonPath(root: unknown, path: string): unknown {
  if (!safePath(path)) return;
  for (const key of path.split(".")) {
    if (!root || typeof root !== "object" || !Object.hasOwn(root, key)) return;
    if (Array.isArray(root) && !/^(0|[1-9]\d*)$/.test(key)) return;
    root = (root as Record<string, unknown>)[key];
  }
  return root;
}

export function matchesConditions(root: unknown, conditions?: readonly GoalCondition[]): boolean {
  return conditions?.every(({ path, op, value }) => {
    const v = extractJsonPath(root, path);
    if (op === "exists") return v != null;
    if (op === "eq") return v === value;
    return typeof value === "string" && (typeof v === "string" || Array.isArray(v)) && v.includes(value);
  }) ?? true;
}

export function parseToolOutputForMatching(rawText = ""): unknown {
  if (/^\s*[\[{]/.test(rawText)) {
    try {
      const parsed = JSON.parse(rawText);
      if (plainObject(parsed) && !Object.hasOwn(parsed, "text")) parsed.text = rawText;
      return parsed;
    } catch { /* Plain text can start with a bracket. */ }
  }
  return { text: rawText };
}

export function evaluateToolCallEvidence(matcher: ToolCallGoalMatcher,
  calls: ReadonlyArray<{ name: string; ok: boolean; args?: unknown; outputText?: string }>): boolean {
  return calls.some(c => c.ok === true && c.name === matcher.tool && matchesConditions(c.args, matcher.argConditions) &&
    (!matcher.outputConditions?.length || matchesConditions(parseToolOutputForMatching(c.outputText), matcher.outputConditions)));
}

export function matchesAgentScope(scope: string | null | undefined, agentId: string, agentKey?: string | null): boolean {
  return scope == null || scope === agentId || scope === agentKey;
}
