import { defineSignal } from "@earendil-works/pi-durable";
import { bool, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";

/**
 * Signals camelRun tools park on, so a tool that waits for another agent, a connected client or a webhook holds no
 * invocation (and lets the Durable Object hibernate) while it waits. pi keeps a value that arrives before the tool
 * parks, so delivery never has to be ordered against the park.
 *
 * Nothing in pi checks who sends a signal: each delivery path authenticates in its host (see AgentDO).
 */

/**
 * A child agent's run reached a status the parent was waiting for. Keyed by the child run id. Only the status
 * travels; the parent reads the run record from the child it owns, so the signal stays small.
 */
export const ChildRunSettled = defineSignal({
  name: "camelrun.child_run_settled",
  version: 1,
  schema: obj({
    runId: str(),
    childAgentId: str(),
    status: str(),
    at: num(),
  }),
});

/**
 * A `delegate.maxParallel` concurrency slot opened for a waiting `delegate` call. Keyed by the call's memoized
 * `slotId` (`handleId`), so parked `delegate` tasks wake in FIFO order without polling or holding the DO open.
 */
export const DelegateSlotAvailable = defineSignal({
  name: "camelrun.delegate_slot_available",
  version: 1,
  schema: obj({
    slotId: str(),
    at: num(),
  }),
});

/** A WebSocket client answered a tool call. Keyed by the call id. */
export const ClientToolResult = defineSignal({
  name: "camelrun.client_tool_result",
  version: 1,
  schema: obj({
    ok: bool(),
    result: opt(unknown()),
    error: opt(str()),
    at: num(),
  }),
});

/** An async webhook tool's callback arrived. Keyed by the call id. */
export const WebhookToolCallback = defineSignal({
  name: "camelrun.webhook_tool_callback",
  version: 1,
  schema: obj({
    ok: bool(),
    result: opt(unknown()),
    error: opt(str()),
    at: num(),
  }),
});
