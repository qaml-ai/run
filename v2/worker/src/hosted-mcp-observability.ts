import { z } from "zod";
import { apiError } from "./lib/error-codes.ts";
import { MAX_RUN_REPLY_BYTES } from "./run-poll.ts";
import {
  encodeRunsCursor, groupings, queryRuns, summarizeRuns, type RunsListResponse, type RunsSummaryResponse,
} from "./runs-observability.ts";
import type { AuthContext, Env } from "./types.ts";

export const OBSERVABILITY_MCP_INSTRUCTIONS =
  "- Use query_runs for tenant run metadata and summarize_runs for failure rates, latency and spend.";
export const OBSERVABILITY_MCP_DOC = `# Run observability
query_runs lists tenant runs newest first. Pass nextCursor back as cursor to continue.
summarize_runs groups by model, agent, configHash, errorCode or UTC day. The default window is 30 days.
Both accept agent, status (comma-separated), model, errorCode, configHash, definitionSlug, since, until and limit.
Times are ISO dates or epoch milliseconds. Both require agent:read and return at most 40 KB of JSON.`;

const time = z.union([z.string(), z.number().int()]).optional();
const filters = {
  agent: z.string().optional().describe("Agent ID or key, including deleted agents"),
  status: z.string().optional().describe("Comma-separated run statuses"),
  model: z.string().optional(),
  errorCode: z.string().optional(),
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
};

export const observabilityDescriptions = {
  query_runs: "List tenant runs newest first with status, configuration, usage and timing. Continue with nextCursor.",
  summarize_runs: "Summarize tenant runs by model, agent, configHash, errorCode or UTC day over the last 30 days by default.",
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

const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const options = { scope: "agent:read", skipCap: true };
type Register = <S extends z.ZodType>(name: string, title: string, description: string, schema: S,
  annotations: typeof read, handler: (args: z.infer<S>) => Promise<unknown>, opts: typeof options) => void;

export function registerObservabilityTools({ env, auth, register }: { env: Env; auth: AuthContext; register: Register }) {
  register("query_runs", "Query runs", observabilityDescriptions.query_runs, observabilityToolSchemas.query_runs, read,
    async args => boundRunsReply(await queryRuns(env, auth.tenantId, args)), options);
  register("summarize_runs", "Summarize runs", observabilityDescriptions.summarize_runs, observabilityToolSchemas.summarize_runs, read,
    async args => boundRunsReply(await summarizeRuns(env, auth.tenantId, args)), options);
}
