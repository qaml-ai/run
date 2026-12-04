/**
 * What happens to Managed Agents deployments (`deployments.ts`), for whatever wants to react to it: the vendor's
 * webhooks name the same events (`deployment.*` and `deployment_run.*` in Managed Agents' "Supported event types").
 *
 * A listener registers once at module load (`onDeploymentEvent`). `emitDeploymentEvent` calls every listener and never
 * throws: a listener's failure is logged and does not change the deployment or its run. Each event has a stable `id`,
 * the same however often the step that emits it is retried (`deployment_run.*` events of one run share its run id as
 * `data.id`, as at Anthropic), so a listener can drop repeats.
 *
 * Only scheduled runs emit `deployment_run.*` events; a manual run (`POST /v1/deployments/{id}/run`) does not, as at
 * Anthropic.
 */
import type { Env } from "../../types.ts";

export type DeploymentLifecycleType =
  | "deployment.created"
  | "deployment.updated"
  | "deployment.paused"
  | "deployment.unpaused"
  | "deployment.archived"
  | "deployment.deleted";

export type DeploymentRunEventType = "deployment_run.started" | "deployment_run.succeeded" | "deployment_run.failed";

export type DeploymentEvent =
  | {
      /** Stable per change: `<deployment id>:<type>:<updated_at>`. */
      id: string;
      type: DeploymentLifecycleType;
      tenantId: string;
      /** ISO 8601. */
      createdAt: string;
      data: { type: "deployment"; id: string };
    }
  | {
      /** Stable per run and type: `<run id>:<type>`. */
      id: string;
      type: DeploymentRunEventType;
      tenantId: string;
      createdAt: string;
      /** `id` is the run's id (`drun_…`). */
      data: { type: "deployment_run"; id: string; deployment_id: string; session_id: string | null; error_type: string | null };
    };

export type DeploymentEventListener = (env: Env, event: DeploymentEvent) => unknown;

const listeners = new Set<DeploymentEventListener>();

/** Registers a listener (at module load); returns a function that removes it. */
export function onDeploymentEvent(listener: DeploymentEventListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Calls every listener; never throws. */
export async function emitDeploymentEvent(env: Env, event: DeploymentEvent): Promise<void> {
  for (const listener of listeners) {
    try {
      await listener(env, event);
    } catch (error) {
      console.error(JSON.stringify({
        event: "deployment_event_listener_failed",
        type: event.type,
        id: event.id,
        error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
      }));
    }
  }
}
