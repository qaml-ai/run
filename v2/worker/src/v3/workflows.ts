import type { RunWorkflowBody } from "../agent/workflows.ts";
import type { WorkflowEntryBody, WorkflowEntryDeps } from "../workflow-routes.ts";
import type { WorkflowBudgetPolicy } from "../lib/workflow-host.ts";
import { apiError } from "../lib/error-codes.ts";

// Only an in-process hosted MCP call can carry these dependencies. No header, query or body opts REST into OAuth.
export type ManagedMcpCall = { deps: WorkflowEntryDeps; policy: WorkflowBudgetPolicy };
export const managedMcpCalls = new WeakMap<Request, ManagedMcpCall>();

// Both starts can route to managed validation. Keep the union of the v2 options, including
// the host-only fields that v2 strips or ignores. Check only top-level keys, never user input.
const startFields = {
  code: true, input: true, wait: true, waitSeconds: true, idempotencyKey: true,
  name: true, description: true, phases: true, budgetUsd: true, spendLimitUsd: true,
  timeoutSeconds: true, maxChildren: true, pauseOnBudget: true, actor: true,
  notify: true, notifyOnComplete: true, repo: true, credential: true, model: true,
  allowInteractivePark: true, codeHash: true, preludeHash: true, runnerAuth: true,
} satisfies Record<keyof RunWorkflowBody | keyof WorkflowEntryBody | "allowInteractivePark", true>;

// v2 hosted clients can use either spelling. Reject ambiguous retries before dispatch.
export function workflowStart({ requestId, validateOnly, ...body }: WorkflowEntryBody & {
  requestId?: unknown; validateOnly?: unknown;
}) {
  if (Object.keys(body).some(key => !Object.hasOwn(startFields, key))) {
    throw apiError("invalid_request", "Unknown workflow start option. Use validateOnly: true to validate without starting.");
  }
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
