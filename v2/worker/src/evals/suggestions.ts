import { primaryHostname } from "../../../shared/public-hosts.ts";
import { admissionParams } from "../admission-events.ts";
import { getAgentStub } from "../agent/shared.ts";
import { assertTenantScope } from "../auth.ts";
import { apiError } from "../lib/error-codes.ts";
import { mapWithConcurrency } from "../lib/reliable.ts";
import { queryIssues } from "../observability/issues.ts";
import { redactTranscriptText } from "../ops-transcripts.ts";
import { listTenantGoals, queryRuns } from "../runs-observability.ts";
import { callTenantRpcOrPending, getTenantStub } from "../tenant-rpc.ts";
import type { AuthContext, Env } from "../types.ts";
import { mine, type Coverage, type Issue, type Target } from "./mine.ts";
import { assertEvalSlug } from "./graders.ts";
import { evalsStub } from "./store.ts";
import { defaultSlug, preview } from "./suggestion-store.ts";

export async function collectSuggestions(env: Env, tenantId: string, target: Target, goal?: string) {
  const until = Date.now();
  const since = until - 7 * 86_400_000;
  const { agent } = target;
  const tenant = getTenantStub(env, tenantId);
  const [page, { goals }, admission, report] = await Promise.all([
    queryRuns(env, tenantId, { ...target, since, until, limit: 50, status: "completed,failed" }),
    listTenantGoals(env, tenantId, { enabled: true }),
    agent ? tenant.summarizeAdmissionEvents(admissionParams({ agent, since, until }, true)) : null,
    // An unconfigured warehouse or a late pipeline must not block index-only suggestions.
    queryIssues(env, tenantId, { since, until, ...(agent && { agentId: agent }) }).catch(() => null),
  ]);
  const issues = new Map<string, Issue>();
  for (const item of report?.issues ?? []) {
    if (item.layer === "admission") continue;
    for (const r of item.exampleRuns) {
      if (!issues.has(r.runId)) issues.set(r.runId, {
        key: redactTranscriptText(item.issueKey).slice(0, 200), recovered: r.recovered, consoleUrl: r.agentId ? r.consoleUrl : undefined,
      });
    }
  }
  // Definition scans may span many agents. Only ids from the tenant index can select a source.
  const runs = page.runs.filter(r => !r.agentDeleted && r.error?.layer !== "admission");
  const groups = Map.groupBy(runs, r => r.agentId);
  const samples = (await mapWithConcurrency([...groups], 5, ([id, rows]) =>
    callTenantRpcOrPending("evalSamples", () => getAgentStub(env, id).evalSamples(tenantId, rows.map(r => r.runId)), "Agent"))).flat();
  const coverage: Coverage = {
    since, until, scanned: page.runs.length, analyzed: samples.length, truncated: !!page.nextCursor,
    admissionRefusals: admission?.totals.refused, issues: report ? "available" : "unavailable",
    issuesTruncated: report?.truncated, freshnessLagMs: report?.coverage.freshnessLagMs, deliveryDrops: report?.coverage.deliveryDrops ?? undefined,
  };
  const host = primaryHostname(env);
  const drafts = mine(target, goal, runs, samples, issues, coverage, host ? "https://" + host : "", goals);
  return { drafts, coverage };
}

async function generate(env: Env, tenantId: string, target: Target, goal?: string) {
  const { drafts, coverage } = await collectSuggestions(env, tenantId, target, goal);
  const created = await callTenantRpcOrPending("evalSaveDrafts", () => evalsStub(env, tenantId).evalSaveDrafts(drafts), "Eval store");
  return { coverage, created };
}

type Action = "generate" | "list" | "get" | "edit" | "dismiss" | "accept";

export function required(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 512) {
    throw apiError("invalid_request", `Expected ${name} (1-512 characters)`);
  }
  return value.trim();
}

export async function handleSuggestions(env: Env, auth: AuthContext, action: Action, args: Record<string, unknown>) {
  const oauth = auth.kind === "oauth";
  assertTenantScope(auth, oauth ? ["agents", "mcp"] : "agent:read");
  if (!oauth && action !== "get" && action !== "list") assertTenantScope(auth, "agent:run");
  const fields = {
    generate: ["agent", "definitionSlug", "goal"], list: ["agent", "definitionSlug", "cursor"], get: ["id"],
    edit: ["id", "revision", "case"], dismiss: ["id", "revision"], accept: ["id", "revision", "slug", "expectedVersion"],
  };
  if (Object.keys(args).some(k => !fields[action].includes(k))) throw apiError("invalid_request", `Unexpected field for ${action}`);
  const { tenantId } = auth;
  const tenant = getTenantStub(env, tenantId);
  const store = evalsStub(env, tenantId);
  const live = async (ids: string[]) => new Set(await callTenantRpcOrPending("liveRunIds", () => tenant.liveRunIds(ids)));
  if (action === "generate" || action === "list") {
    const target = await suggestionTarget(env, tenantId, args);
    if (action === "generate") {
      if (!target) throw apiError("invalid_request", "Choose an agent or definitionSlug");
      return generate(env, tenantId, target, args.goal === undefined ? undefined : redactTranscriptText(required(args.goal, "goal")));
    }
    const cursor = suggestionCursor(args);
    const page = await callTenantRpcOrPending("evalListDrafts", () => store.evalListDrafts(target, cursor), "Eval store");
    const runs = await live(page.suggestions.map(d => d.exampleRunId));
    return { ...page, suggestions: page.suggestions.filter(d => runs.has(d.exampleRunId)) };
  }

  const id = required(args.id, "id");
  const draft = await callTenantRpcOrPending("evalGetDraft", () => store.evalGetDraft(id, action !== "get"), "Eval store");
  const runs = await live(draft.evidence.map(r => r.runId));
  if (!runs.has(draft.evidence[0].runId)) throw apiError("not_found", "Suggestion source no longer available");
  const review = async () => {
    if (action === "get") return draft;
    const { revision, expectedVersion } = args;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
      throw apiError("invalid_request", "A positive suggestion revision is required");
    }
    if (action === "accept") {
      if (expectedVersion !== undefined && (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)) {
        throw apiError("invalid_request", "expectedVersion must be a non-negative integer (0 for a new set)");
      }
      const slug = assertEvalSlug(args.slug === undefined ? defaultSlug(draft) : args.slug);
      return store.evalReviewDraft(id, { action, revision, slug, expectedVersion });
    }
    return store.evalReviewDraft(id, action === "edit" ? { action, revision, case: args.case } : { action, revision });
  };
  const result = await review();
  return { lifecycle: draft.lifecycle, ...result, ...preview(result), evidence: result.evidence.filter(r => runs.has(r.runId)) };
}

export async function suggestionTarget(env: Env, tenantId: string, args: Record<string, unknown>) {
  const tenant = getTenantStub(env, tenantId);
  let target: Target | undefined;
  if (args.agent !== undefined) {
    if (args.definitionSlug !== undefined) throw apiError("invalid_request", "Choose one target");
    const agent = await tenant.resolveAgent(required(args.agent, "agent"));
    if (!agent) throw apiError("agent_not_found", "Agent not found");
    target = { agent: agent.id };
  } else if (args.definitionSlug !== undefined) {
    target = { definitionSlug: required(args.definitionSlug, "definitionSlug") };
  }
  return target;
}

export function suggestionCursor(args: Record<string, unknown>) {
  const cursor = args.cursor;
  if (cursor !== undefined && (typeof cursor !== "string" || !/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(+cursor))) {
    throw apiError("invalid_request", "Invalid suggestion cursor");
  }
  return cursor;
}
