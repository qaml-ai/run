import * as z from "zod";
import { admissionCursor, admissionKinds, admissionOrigins, admissionParams, queryAdmissionEvents, summarizeAdmissionEvents } from "./admission-events.ts";
import type { RegisterFn } from "./lib/hosted-tool.ts";
import type { Env } from "./types.ts";
import { lazy } from "./lib/lazy.ts";
import { apiError } from "./lib/error-codes.ts";

export const ADMISSION_MCP_INSTRUCTIONS = "Use summarize_admission_events for limits and queue waits. Inspect individual refusals with query_admission_events.";
export const ADMISSION_MCP_DOC = `# Limits
Both tools require agent:read. Filter by agent key or ID, exact actor, origin, comma-separated kind, since or until (ISO, UTC milliseconds or lookbacks like -24h).
query_admission_events returns newest first with actor and current userId when available. Pass nextCursor as cursor to continue.
summarize_admission_events groups by kind, agent or UTC day. Wait statistics include dequeued and expired runs.
The tenant retains up to 50,000 events for 30 days. Recording is best effort.`;

export const admissionToolSchemas = lazy(() => {
  const time = z.union([z.string().min(1), z.number().int().nonnegative()]).optional();
  const common = {
    kind: z.string().refine(s => s.split(",").every(k => admissionKinds.some(v => v === k))).optional(),
    agent: z.string().min(1).optional(), actor: z.string().min(1).optional(), origin: z.enum(admissionOrigins).optional(),
    since: time, until: time, limit: z.number().int().min(1).max(200).optional(),
  };
  return {
    query: z.strictObject({ ...common, errorCode: z.string().min(1).optional(), cursor: z.string().min(1).optional() }),
    summary: z.strictObject({ ...common, days: z.number().int().min(1).max(90).optional(), groupBy: z.enum(["kind","day","agent"]).optional() }),
  };
});

const fits = (value: unknown) => new TextEncoder().encode(JSON.stringify(value, null, 2)).length <= 40_000;
export function registerAdmissionTools(env: Env, tenantId: string, register: RegisterFn, publicOrigin = "") {
  const schemas = admissionToolSchemas();
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const opts = { scope: "agent:read", skipCap: true };
  register("query_admission_events", "Query admission events", "List refusals and queue events, newest first. Continue with nextCursor.",
    schemas.query, read, async args => {
      const q = admissionParams(args, false);
      const page = await queryAdmissionEvents(env, tenantId, q, publicOrigin);
      while (page.events.length > 1 && !fits(page)) {
        page.events.length = Math.ceil(page.events.length / 2);
        page.nextCursor = admissionCursor(page.events.at(-1)!);
        page.count = page.events.length;
        page.coverage.truncated = page.cut = true;
      }
      if (!fits(page)) throw apiError("invalid_request", "Entry exceeds MCP reply size");
      return page;
    }, opts);
  register("summarize_admission_events", "Summarize admission events", "Count refusals and waits by kind, agent or UTC day.",
    schemas.summary, read, async args => {
      const q = admissionParams(args, true);
      const summary = await summarizeAdmissionEvents(env, tenantId, q, publicOrigin);
      while (!fits(summary) && summary.groups.length) {
        summary.groups.length = Math.floor(summary.groups.length / 2);
        summary.coverage.truncated = summary.cut = summary.truncated = true;
      }
      if (!fits(summary)) throw apiError("invalid_request", "Entry exceeds MCP reply size");
      return summary;
    }, opts);
}
