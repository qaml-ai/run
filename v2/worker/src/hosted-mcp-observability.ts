import * as z from "zod";
import { apiError } from "./lib/error-codes.ts";
import { queryIssues, type IssuesResponse } from "./observability/issues.ts";
import { MAX_RUN_REPLY_BYTES } from "./run-poll.ts";
import {
  encodeRunsCursor, groupings, queryRuns, summarizeRuns, type RunsListResponse, type RunsSummaryResponse,
} from "./runs-observability.ts";
import type { AuthContext, Env } from "./types.ts";

export const OBSERVABILITY_MCP_INSTRUCTIONS =
  "- Use query_runs for run metadata, summarize_runs for failure rates/spend, and query_issues for normalized errors grouped by issue key.";
export const OBSERVABILITY_MCP_DOC = `# Run observability
query_runs lists tenant runs newest first. Pass nextCursor back as cursor to continue.
summarize_runs groups by model, agent, configHash, errorCode or UTC day (default 30d).
query_issues queries Iceberg errors grouped by issueKey, layer, category, and tool (default 7d).
Filters include agent, status, model, errorCode, errorLayer, errorCategory, tool, since, until, and limit. These queries require agent:read and cap replies at 40 KB.
With an admin API key, use get_otel_export for OTLP status, set_otel_export to replace the endpoint and headers,
test_otel_export to send a test span and delete_otel_export to remove it. Pass agentId for an override.
Set confirm to true for writes and test sends. Header values are masked on reads.`;

const time = z.union([z.string(), z.number().int()]).optional();
const filters = {
  agent: z.string().optional().describe("Agent ID or key, including deleted agents"),
  status: z.string().optional().describe("Comma-separated run statuses"),
  model: z.string().optional(),
  errorCode: z.string().optional(),
  errorLayer: z.enum(["api", "admission", "model", "tool", "harness", "delivery"]).optional(),
  errorCategory: z.string().optional(),
  tool: z.string().optional().describe("Failed tool name"),
  configHash: z.string().optional(),
  definitionSlug: z.string().optional(),
  since: time,
  until: time,
  limit: z.number().int().min(1).max(200).optional(),
};
export const observabilityToolSchemas = {
  query_runs: z.strictObject({ ...filters, cursor: z.string().optional() }),
  summarize_runs: z.strictObject({
    ...filters, groupBy: z.enum(groupings).optional(), days: z.number().int().min(1).max(365).optional(),
  }),
  query_issues: z.strictObject({
    layer: z.enum(["api", "admission", "model", "tool", "harness", "delivery"]).optional(),
    category: z.string().optional(),
    tool: z.string().optional(),
    model: z.string().optional(),
    agentId: z.string().optional(),
    actor: z.string().optional(),
    userId: z.string().optional(),
    recovered: z.enum(["true", "false", "all"]).optional(),
    since: time,
    until: time,
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).max(10_000).optional(),
  }),
};

export const observabilityDescriptions = {
  query_runs: "List tenant runs newest first with status, configuration, usage and timing. Continue with nextCursor.",
  summarize_runs: "Summarize tenant runs by model, agent, configHash, errorCode or UTC day over the last 30 days by default.",
  query_issues: "Group tenant errors across api, admission, model, tool, harness and delivery layers with recovered counts and example runs.",
};

const utf8 = new TextEncoder();
export function boundRunsReply<T extends RunsListResponse | RunsSummaryResponse>(page: T): T {
  const items = "runs" in page ? page.runs : page.groups;
  const prefix = (n: number) => {
    if (n === items.length) return page;
    if ("runs" in page) return { runs: page.runs.slice(0, n), nextCursor: encodeRunsCursor(page.runs[n - 1]!) };
    return { ...page, groups: page.groups.slice(0, n), truncated: true };
  };
  const fits = (n: number) => utf8.encode(JSON.stringify(prefix(n), null, 2)).length <= MAX_RUN_REPLY_BYTES;
  if (fits(items.length)) return page;
  let lo = 1;
  let hi = items.length - 1;
  if (hi < lo || !fits(lo)) throw apiError("invalid_request", "Run entry exceeds MCP reply size");
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return prefix(lo) as T;
}

export function boundIssuesReply(page: IssuesResponse): IssuesResponse {
  const prefix = (n: number): IssuesResponse => n === page.issues.length ? page : {
    ...page,
    count: n,
    truncated: true,
    cut: true,
    issues: page.issues.slice(0, n),
    coverage: { ...page.coverage, truncated: true },
  };
  const fits = (n: number) => utf8.encode(JSON.stringify(prefix(n), null, 2)).length <= MAX_RUN_REPLY_BYTES;
  if (fits(page.issues.length)) return page;
  let lo = 1;
  let hi = page.issues.length - 1;
  if (hi < lo || !fits(lo)) return prefix(0);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return prefix(lo);
}

const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const options = { scope: "agent:read", skipCap: true };
type Register = <S extends z.ZodType>(name: string, title: string, description: string, schema: S,
  annotations: typeof read, handler: (args: z.infer<S>) => Promise<unknown>, opts: typeof options) => void;

export function registerObservabilityTools({ env, auth, publicOrigin, register }: { env: Env; auth: AuthContext; publicOrigin?: string; register: Register }) {
  register("query_runs", "Query runs", observabilityDescriptions.query_runs, observabilityToolSchemas.query_runs, read,
    async args => boundRunsReply(await queryRuns(env, auth.tenantId, args)), options);
  register("summarize_runs", "Summarize runs", observabilityDescriptions.summarize_runs, observabilityToolSchemas.summarize_runs, read,
    async args => boundRunsReply(await summarizeRuns(env, auth.tenantId, args)), options);
  register("query_issues", "Query issues", observabilityDescriptions.query_issues, observabilityToolSchemas.query_issues, read,
    async args => boundIssuesReply(await queryIssues(env, auth.tenantId, args, { publicOrigin })), options);
}
