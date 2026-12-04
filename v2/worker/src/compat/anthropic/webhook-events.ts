/**
 * Managed Agents webhooks: the event catalog, the payload, and how camelRun raises each event.
 *
 * An event is `{ type: "event", id: "whe_…", created_at, data: { type, id, organization_id, workspace_id, … } }`,
 * exactly as Anthropic sends it (`BetaWebhookEvent` in `@anthropic-ai/sdk`): the type and the resource's id, never the
 * object, so a receiver fetches the resource. Deliveries are Standard Webhooks signed (`webhook-id`,
 * `webhook-timestamp`, `webhook-signature`, a `whsec_` secret), so the SDK's `client.beta.webhooks.unwrap()` verifies
 * them.
 *
 * Raising an event is one TenantDO call (`emitCmaWebhooks`): it reads the endpoints subscribed to the type at that
 * moment and puts one events-queue message per endpoint, so each endpoint's retries are its own. Nothing is queued
 * when no endpoint is subscribed. Delivery, retries, the dead-letter queue and delivery recording are camelRun's
 * native webhook machinery (`webhooks.ts`, `events-dlq.ts`); only the signature and the payload differ.
 *
 * Version skew: a TenantDO from before this code has no `emitCmaWebhooks`. It cannot hold an endpoint either (they are
 * created through the same new code), so a missing method means nothing is subscribed and the event is not raised.
 */
import { recordCriticalSignal } from "../../critical-signal.ts";
import { getTenantStub, isMissingRpcMethod } from "../../tenant-rpc.ts";
import type { Env } from "../../types.ts";

/** Every event type Managed Agents delivers to a workspace endpoint, in the vendor's groups. */
export const CMA_WEBHOOK_EVENT_TYPES = [
  // Sessions
  "session.status_run_started",
  "session.status_idled",
  "session.budget_reached",
  "session.status_rescheduled",
  "session.status_terminated",
  "session.thread_created",
  "session.thread_idled",
  "session.thread_terminated",
  "session.outcome_evaluation_ended",
  "session.updated",
  "session.deleted",
  // Vaults
  "vault.created",
  "vault.archived",
  "vault.deleted",
  "vault_credential.created",
  "vault_credential.archived",
  "vault_credential.deleted",
  "vault_credential.refresh_failed",
  // Agents
  "agent.created",
  "agent.updated",
  "agent.archived",
  "agent.deleted",
  // Deployments and their scheduled runs
  "deployment.created",
  "deployment.updated",
  "deployment.paused",
  "deployment.unpaused",
  "deployment.archived",
  "deployment.deleted",
  "deployment_run.started",
  "deployment_run.succeeded",
  "deployment_run.failed",
  // Environments
  "environment.created",
  "environment.updated",
  "environment.archived",
  "environment.deleted",
  // Memory stores
  "memory_store.created",
  "memory_store.archived",
  "memory_store.deleted",
] as const;

export type CmaWebhookEventType = (typeof CMA_WEBHOOK_EVENT_TYPES)[number];

const EVENT_TYPES: ReadonlySet<string> = new Set(CMA_WEBHOOK_EVENT_TYPES);

export function isCmaWebhookEventType(value: unknown): value is CmaWebhookEventType {
  return typeof value === "string" && EVENT_TYPES.has(value);
}

/** The ids an event type's `data` carries besides `id` (`BetaWebhook…EventData` in the SDK). */
export function cmaWebhookExtraKeys(type: string): readonly string[] {
  if (type.startsWith("vault_credential.")) return ["vault_id"];
  if (type.startsWith("session.thread_")) return ["session_thread_id"];
  return [];
}

/** The event `POST /v1/_camelrun/webhooks/:id/test` sends (a camelRun extension; Anthropic has no test event). */
export const CMA_WEBHOOK_TEST_EVENT = "webhook.test";

/**
 * One event to raise: its type, the resource's id, and the type's own ids (`vault_id`, `session_thread_id`). `key`, when
 * given, makes the event id stable (`whe_` and a hash of the tenant and the key), so a step retried by its caller raises
 * the same event again rather than a second one; without it each call is a new event.
 */
export interface CmaWebhookEvent {
  type: CmaWebhookEventType;
  id: string;
  extra?: { vault_id?: string; session_thread_id?: string };
  key?: string;
}

/**
 * The event's `data`. camelRun has one Managed Agents workspace per account, so `organization_id` and `workspace_id`
 * are both the camelRun tenant id.
 */
export function cmaWebhookData(tenantId: string, event: { type: string; id: string; extra?: Record<string, string | undefined> }): Record<string, unknown> {
  const data: Record<string, unknown> = { type: event.type, id: event.id, organization_id: tenantId, workspace_id: tenantId };
  for (const [k, v] of Object.entries(event.extra ?? {})) if (typeof v === "string") data[k] = v;
  return data;
}

/** The delivered body: Anthropic's envelope around `data`. `id` is the event's (every attempt and endpoint share it). */
export function cmaWebhookEnvelope(eventId: string, createdAt: number, data: Record<string, unknown>): string {
  return JSON.stringify({ type: "event", id: eventId, created_at: new Date(createdAt).toISOString(), data });
}

/**
 * Raises events for a tenant. Never throws: a failure is logged and counted as `outbound_delivery_dropped`, as camelRun's
 * other best-effort events are (Managed Agents' webhooks are not a durable log either). Returns how many deliveries were
 * queued.
 */
export async function emitCmaWebhooks(env: Env, tenantId: string, events: CmaWebhookEvent[]): Promise<number> {
  if (!events.length) return 0;
  try {
    return await getTenantStub(env, tenantId).emitCmaWebhooks(events);
  } catch (error) {
    if (isMissingRpcMethod(error, "emitCmaWebhooks")) return 0;
    console.error({
      message: "Managed Agents webhook events dropped",
      tenantId,
      types: events.map((e) => e.type),
      error: error instanceof Error ? error.message : String(error),
    });
    recordCriticalSignal(env.ANALYTICS, "outbound_delivery_dropped", { tenantId, detail: `cma webhook ${events.map((e) => e.type).join(",")}: emit failed` });
    return 0;
  }
}

/** `emitCmaWebhooks` after the response: in `waitUntil` when there is an execution context. */
export function emitCmaWebhooksLater(
  env: Env, exec: { waitUntil(p: Promise<unknown>): void } | undefined, tenantId: string, events: CmaWebhookEvent[],
): void {
  if (!events.length) return;
  const p = emitCmaWebhooks(env, tenantId, events);
  if (exec) exec.waitUntil(p);
}

// ---- Sessions: the AgentDO run lifecycle ----

/** The Managed Agents session behind a camelRun agent key (`cma_<session id>`), or null for any other agent. */
export function cmaSessionIdOfKey(key: string | null | undefined): string | null {
  const m = typeof key === "string" ? /^cma_(sesn_[A-Za-z0-9]{1,100})$/.exec(key) : null;
  return m ? m[1]! : null;
}

/** A child thread's id from its delegate handle, as `multiagent.ts` `childThreadId` (kept here to stay a leaf module). */
export function cmaThreadIdOfHandle(handleId: string): string {
  return `sthr_${handleId.replace(/^sub_/, "")}`;
}

/**
 * The session events one AgentDO run event raises, as the facade's own event stream reads the same run (`mapping.ts`):
 *
 * - `run_started`, `run_resumed`: `session.status_run_started` (every transition to running).
 * - `run_completed`, `run_cancelled` (an interrupt), `input_required` (a tool confirmation or custom tool result):
 *   `session.status_idled`.
 * - `run_failed`: `session.status_idled` (the stream's `retries_exhausted` idle); a run stopped by the session's
 *   budget also raises `session.budget_reached` (`budgetReached` says whether this budget value already did).
 * - `outcome_evaluation` with an end: `session.outcome_evaluation_ended`.
 *
 * camelRun does not retry a failed run, so `session.status_rescheduled` is never raised; `session.status_terminated` is
 * raised when the session is archived (the facade route).
 */
export function cmaSessionRunEvents(
  sessionId: string,
  type: string,
  data: Record<string, unknown>,
): { events: CmaWebhookEvent[]; budgetReached: boolean } {
  const ev = (t: CmaWebhookEventType): CmaWebhookEvent => ({ type: t, id: sessionId });
  switch (type) {
    case "run_started":
    case "run_resumed":
      return { events: [ev("session.status_run_started")], budgetReached: false };
    case "run_completed":
    case "run_cancelled":
    case "input_required":
      return { events: [ev("session.status_idled")], budgetReached: false };
    case "run_failed": {
      const error = data.error as { code?: unknown } | undefined;
      const code = typeof error?.code === "string" ? error.code : typeof data.code === "string" ? data.code : "";
      const budget = code.includes("spend_limit");
      return { events: budget ? [ev("session.budget_reached"), ev("session.status_idled")] : [ev("session.status_idled")], budgetReached: budget };
    }
    case "outcome_evaluation":
      return { events: typeof data.endedAt === "number" ? [ev("session.outcome_evaluation_ended")] : [], budgetReached: false };
    default:
      return { events: [], budgetReached: false };
  }
}

// ---- Deployments ----

/**
 * The hook scheduled deployments call (being built separately, in `deployment-events.ts`; nothing calls these yet:
 * the change that lands second registers `onDeploymentEvent` with them, passing the deployment event's stable `id` as
 * `key`). Each raises one
 * Managed Agents event for a deployment (`dep_…`) or a scheduled deployment run (the run's id, the same on its
 * `started` and its `succeeded`/`failed`). Manual runs raise no `deployment_run` events, as at Anthropic.
 */
export function cmaDeploymentWebhook(
  env: Env,
  tenantId: string,
  type: Extract<CmaWebhookEventType, `deployment.${string}`>,
  deploymentId: string,
  key?: string,
): Promise<number> {
  return emitCmaWebhooks(env, tenantId, [{ type, id: deploymentId, ...(key ? { key } : {}) }]);
}

export function cmaDeploymentRunWebhook(
  env: Env,
  tenantId: string,
  type: Extract<CmaWebhookEventType, `deployment_run.${string}`>,
  runId: string,
  key?: string,
): Promise<number> {
  return emitCmaWebhooks(env, tenantId, [{ type, id: runId, ...(key ? { key } : {}) }]);
}
