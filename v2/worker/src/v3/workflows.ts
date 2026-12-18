import type { WorkflowEntryBody, WorkflowEntryDeps } from "../workflow-routes.ts";
import type { WorkflowBudgetPolicy } from "../lib/workflow-host.ts";
import { apiError } from "../lib/error-codes.ts";

// Only an in-process hosted MCP call can carry these dependencies. No header, query or body opts REST into OAuth.
export type ManagedMcpCall = { deps: WorkflowEntryDeps; policy: WorkflowBudgetPolicy };
export const managedMcpCalls = new WeakMap<Request, ManagedMcpCall>();

// v2 hosted clients can use either spelling. Reject ambiguous retries before dispatch.
export function workflowStart({ requestId, validateOnly, ...body }: WorkflowEntryBody & {
  requestId?: unknown; validateOnly?: unknown;
}) {
  if (requestId !== undefined) {
    if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 200) {
      throw apiError("invalid_request", "Invalid requestId");
    }
    if (body.idempotencyKey !== undefined && body.idempotencyKey !== requestId) {
      throw apiError("invalid_request", "requestId and idempotencyKey differ");
    }
    body.idempotencyKey = requestId;
  }
  if (validateOnly !== undefined && typeof validateOnly !== "boolean") {
    throw apiError("invalid_request", "validateOnly must be a boolean");
  }
  return { body, validateOnly };
}
